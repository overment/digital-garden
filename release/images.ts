import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

/**
 * Metadata removal copies pixel data byte for byte; only containers that can carry metadata are
 * dropped. Wide JPEG photos are first resized. Unknown formats and malformed files throw.
 */

export const MAX_PHOTO_WIDTH = 1600
const PHOTO_QUALITY = 82

const isJpeg = (path: string) => /\.jpe?g$/i.test(path)

/** Keep JFIF, ICC colour profiles, and the Adobe colour marker. Drop EXIF, XMP, IPTC, comments. */
function keepJpegSegment(marker: number, body: Buffer): boolean {
  if (marker === 0xfe) return false
  if (marker < 0xe0 || marker > 0xef) return true
  if (marker === 0xe0) return body.subarray(0, 5).toString('latin1') === 'JFIF\0'
  if (marker === 0xe2) return body.subarray(0, 12).toString('latin1') === 'ICC_PROFILE\0'
  return marker === 0xee && body.subarray(0, 5).toString('latin1') === 'Adobe'
}

/** EXIF orientation, or 1 when it is not set. */
function exifOrientation(body: Buffer): number {
  if (body.subarray(0, 6).toString('latin1') !== 'Exif\0\0') return 1
  const tiff = body.subarray(6)
  const little = tiff.subarray(0, 2).toString('latin1') === 'II'
  const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at))
  const u32 = (at: number) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at))
  const directory = u32(4)
  for (let index = 0; index < u16(directory); index += 1) {
    const entry = directory + 2 + index * 12
    if (u16(entry) === 0x0112) return u16(entry + 8)
  }
  return 1
}

function stripJpeg(input: Buffer): Buffer {
  if (input[0] !== 0xff || input[1] !== 0xd8) throw new Error('Not a JPEG file')
  const parts: Buffer[] = [input.subarray(0, 2)]
  let at = 2
  for (;;) {
    if (input[at] !== 0xff) throw new Error('Malformed JPEG segment')
    while (input[at + 1] === 0xff) at += 1
    const marker = input[at + 1]
    if (marker === undefined) throw new Error('Truncated JPEG')
    if (marker === 0xd9) {
      // Stop at the end of the first image. Trailing data can hold a second picture or a video.
      parts.push(Buffer.from([0xff, 0xd9]))
      return Buffer.concat(parts)
    }
    const length = input.readUInt16BE(at + 2)
    const end = at + 2 + length
    if (length < 2 || end > input.length) throw new Error('Truncated JPEG segment')
    const body = input.subarray(at + 4, end)
    if (marker === 0xe1 && exifOrientation(body) !== 1) {
      throw new Error('JPEG depends on EXIF orientation; rotate its pixels before export')
    }
    if (keepJpegSegment(marker, body)) parts.push(input.subarray(at, end))
    at = end
    if (marker !== 0xda) continue
    // Entropy-coded data runs to the next marker that is not a stuffed byte or a restart.
    const start = at
    while (at < input.length) {
      const next = input[at + 1] ?? 0
      if (input[at] === 0xff && next !== 0 && next !== 0xff && (next < 0xd0 || next > 0xd7)) break
      at += 1
    }
    if (at >= input.length) throw new Error('JPEG has no end marker')
    parts.push(input.subarray(start, at))
  }
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/** Chunks that change how pixels look. Text, time, EXIF, and private chunks are dropped. */
const PNG_CHUNKS = new Set(
  'IHDR PLTE IDAT IEND tRNS gAMA cHRM sRGB iCCP sBIT bKGD pHYs acTL fcTL fdAT'.split(' '),
)

function stripPng(input: Buffer): Buffer {
  if (!input.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('Not a PNG file')
  const parts: Buffer[] = [PNG_SIGNATURE]
  let at = 8
  while (at + 12 <= input.length) {
    const end = at + 12 + input.readUInt32BE(at)
    if (end > input.length) throw new Error('Truncated PNG chunk')
    const type = input.subarray(at + 4, at + 8).toString('latin1')
    if (PNG_CHUNKS.has(type)) parts.push(input.subarray(at, end))
    else if (/^[A-Z]/.test(type)) throw new Error(`Unknown critical PNG chunk: ${type}`)
    at = end
    if (type === 'IEND') return Buffer.concat(parts)
  }
  throw new Error('PNG has no end chunk')
}

export function stripImageMetadata(path: string, input: Buffer): Buffer {
  if (isJpeg(path)) return stripJpeg(input)
  if (/\.png$/i.test(path)) return stripPng(input)
  throw new Error(`No metadata stripper for this image type: ${path}`)
}

/** Pixel width from the frame header of a JPEG. */
function jpegWidth(input: Buffer): number {
  let at = 2
  while (at + 9 <= input.length && input[at] === 0xff) {
    const marker = input[at + 1]
    // Frame headers are C0 to CF, except the Huffman, reserved, and arithmetic-coding markers.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return input.readUInt16BE(at + 7)
    }
    at += 2 + input.readUInt16BE(at + 2)
  }
  throw new Error('JPEG has no frame header')
}

/** True for a JPEG wider than a published photo may be. */
export const isOversizedPhoto = (path: string, input: Buffer): boolean =>
  isJpeg(path) && jpegWidth(input) > MAX_PHOTO_WIDTH

/** Resize with macOS sips, which gives the same bytes for the same input and macOS version. */
async function resizeJpeg(input: Buffer): Promise<Buffer> {
  const directory = await mkdtemp(join(tmpdir(), 'garden-photo-'))
  try {
    const from = join(directory, 'in.jpg')
    const to = join(directory, 'out.jpg')
    await writeFile(from, input)
    const format = ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(PHOTO_QUALITY)]
    const size = ['--resampleWidth', String(MAX_PHOTO_WIDTH)]
    await promisify(execFile)('/usr/bin/sips', [...format, ...size, from, '--out', to])
    return await readFile(to)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

/** The bytes to publish: no metadata, and no photo wider than the limit. Never enlarges. */
export async function prepareImage(path: string, original: Buffer): Promise<Buffer> {
  // Strip first, so that metadata never reaches the resizer or its temporary files.
  const clean = stripImageMetadata(path, original)
  if (!isOversizedPhoto(path, clean)) return clean
  const resized = stripImageMetadata(path, await resizeJpeg(clean))
  if (jpegWidth(resized) !== MAX_PHOTO_WIDTH) throw new Error(`Photo was not resized: ${path}`)
  return resized
}

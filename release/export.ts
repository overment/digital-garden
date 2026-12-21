import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, posix, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { prepareImage } from './images.ts'
import {
  assetReferences,
  FRONTMATTER_ALLOWLIST,
  isExcludedPath,
  isProgressPath,
  listFiles,
  parseNote,
} from './rules.ts'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

export interface ExportReport {
  notes: number
  images: number
  /** Bytes saved by resizing photos and removing metadata. */
  imageBytesRemoved: number
  /** Notes that ask for publication but are blocked by another rule. */
  blocked: string[]
  /** Links to notes outside the export, reduced to their label. */
  unlinked: string[]
  /** Embedded images that do not exist in the source. The embed is omitted. */
  missingImages: string[]
}

function yamlValue(key: string, value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  if (typeof value === 'string') {
    return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : JSON.stringify(value)
  }
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
    return String(value)
  }
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return JSON.stringify(value)
  }
  throw new Error(`Unsupported value for frontmatter field "${key}"`)
}

function frontmatter(data: Record<string, unknown>): string {
  const lines = FRONTMATTER_ALLOWLIST.filter((key) => data[key] != null).map(
    (key) => `${key}: ${yamlValue(key, data[key])}`,
  )
  return `---\n${lines.join('\n')}\n---\n`
}

/** Reduce links to notes outside the export to their label, so no private path is published. */
function unlinkPrivate(body: string, note: string, exported: Set<string>, report: ExportReport) {
  const stems = new Set([...exported].map((path) => posix.basename(path, '.md').toLowerCase()))
  const lower = new Set([...exported].map((path) => path.toLowerCase()))
  const exists = (path: string) =>
    [path, `${path}.md`, `${path}/index.md`].some((item) => lower.has(item.toLowerCase()))
  let fence = ''
  return body
    .split('\n')
    .map((line) => {
      const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1]
      if (marker) {
        if (!fence) fence = marker
        else if (marker[0] === fence[0] && marker.length >= fence.length) fence = ''
        return line
      }
      if (fence) return line
      return (
        line
          // The renderer does not read the <...> form of a web address.
          .replace(/\]\(<(https?:\/\/[^\s<>()]+)>/g, ']($1')
          .replace(/(?<!!)\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (link, target: string, alias) => {
            const path = target.split('#')[0].trim().replace(/\.md$/i, '')
            if (!path || (path.includes('/') ? exists(path) : stems.has(path.toLowerCase())))
              return link
            report.unlinked.push(`${note}: ${target}`)
            return alias ?? posix.basename(path)
          })
          .replace(
            /(?<!!)\[([^\]]+)\]\(([^)\s]+)([^)]*)\)/g,
            (link, label: string, href: string) => {
              if (/^([a-z][a-z\d+.-]*:|#|\/\/|\/?public\/)/i.test(href)) return link
              const target = decodeURIComponent(href.split('#')[0])
              const path = target.startsWith('/')
                ? target.slice(1)
                : posix.join(posix.dirname(note), target)
              if (exists(path.replace(/\/$/, ''))) return link
              report.unlinked.push(`${note}: ${href}`)
              return label
            },
          )
      )
    })
    .join('\n')
}

/** Drop embeds of images that do not exist. The page would show a broken image. */
function omitMissing(body: string, missing: Set<string>): string {
  if (missing.size === 0) return body
  return body.replace(/!\[[^\]]*\]\([^)]*\)|!\[\[[^\]]*\]\]|<img\b[^>]*>/g, (embed) =>
    assetReferences(embed).some((path) => missing.has(path)) ? '' : embed,
  )
}

function siteConfig(raw: string, notes: readonly string[]): string {
  const { data } = parseNote(`---\n${raw.trimEnd()}\n---\n`)
  const present = (name: string) =>
    notes.some((note) => note === `${name}.md` || note.startsWith(`${name}/`))
  const text = (key: string) => (typeof data[key] === 'string' ? [[key, data[key]]] : [])
  const sections = Object.entries((data.sections ?? {}) as Record<string, unknown>).filter(
    ([name]) => present(name),
  )
  const navigation = ((data.navigation ?? []) as { path: string }[]).filter(({ path }) =>
    present(path.replace(/^\//, '')),
  )
  const config = Object.fromEntries([
    ['schema', 'garden/v1'],
    ...['title', 'description', 'image', 'twitter', 'home'].flatMap(text),
    ['noindex', data.noindex !== false],
    ['public', { roots: ['.'] }],
    ...(data.listing ? [['listing', data.listing]] : []),
    ['sections', Object.fromEntries(sections)],
    ['navigation', navigation],
  ])
  // JSON values are valid YAML. One key per line keeps the file readable in a diff.
  const lines = Object.entries(config).map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
  return `# Generated by release/export.ts. Do not edit.\n${lines.join('\n')}\n`
}

export async function exportGarden(source: string, target: string): Promise<ExportReport> {
  const sourceRoot = await realpath(source)
  const targetRoot = resolve(target)
  const overlap = relative(sourceRoot, targetRoot)
  if (!overlap.startsWith('..') || !relative(targetRoot, sourceRoot).startsWith('..')) {
    throw new Error('Source and target must not overlap')
  }
  const config = await readFile(join(sourceRoot, '_garden.yml'), 'utf8')
  const settings = parseNote(`---\n${config.trimEnd()}\n---\n`).data.public
  const exclude = (settings as { exclude?: unknown } | undefined)?.exclude
  if (!Array.isArray(exclude) || !exclude.every((rule) => typeof rule === 'string')) {
    throw new Error('_garden.yml must list public.exclude')
  }
  const excluded = (path: string) =>
    isExcludedPath(path) ||
    exclude.some((rule) => path === rule || path === `${rule}.md` || path.startsWith(`${rule}/`))

  const report: ExportReport = {
    notes: 0,
    images: 0,
    imageBytesRemoved: 0,
    blocked: [],
    unlinked: [],
    missingImages: [],
  }
  // Excluded folders are not opened at all.
  const candidates = await listFiles(
    sourceRoot,
    (path, entry) =>
      entry.name.startsWith('.') ||
      path === 'public' ||
      excluded(path) ||
      (entry.isFile() && !path.endsWith('.md')),
  )
  const notes = new Map<string, ReturnType<typeof parseNote>>()
  for (const path of candidates) {
    const note = parseNote(await readFile(join(sourceRoot, path), 'utf8'))
    if (note.data.publish !== true) continue
    const visibility = note.data.visibility ?? 'public'
    if (visibility !== 'public' || note.data.draft === true) {
      report.blocked.push(path)
      continue
    }
    notes.set(path, note)
  }
  if (notes.size === 0) throw new Error('No publishable notes found')

  const staging = `${targetRoot}.staging`
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })
  async function write(path: string, content: string | Buffer): Promise<void> {
    const file = join(staging, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content, { flag: 'wx' })
  }

  const exported = new Set(notes.keys())
  const images = new Set<string>()
  for (const [path, note] of notes) {
    const missing = new Set<string>()
    for (const reference of assetReferences(note.body)) {
      if (posix.normalize(reference) !== reference) throw new Error(`${path}: unsafe asset path`)
      if (isProgressPath(reference)) throw new Error(`${path}: progress photos are never exported`)
      try {
        const file = join(sourceRoot, reference)
        if ((await realpath(file)) !== file) throw new Error(`${path}: asset is not a plain file`)
        images.add(reference)
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
        missing.add(reference)
        report.missingImages.push(`${path}: ${reference}`)
      }
    }
    const body = unlinkPrivate(omitMissing(note.body, missing), path, exported, report)
    await write(path, frontmatter(note.data) + body)
    report.notes += 1
  }
  for (const path of [...images].sort()) {
    const original = await readFile(join(sourceRoot, path))
    const prepared = await prepareImage(path, original)
    await write(path, prepared)
    report.images += 1
    report.imageBytesRemoved += original.length - prepared.length
  }
  await write('_garden.yml', siteConfig(config, [...exported]))
  // The previous snapshot stays in place until the new one is complete.
  await rm(targetRoot, { recursive: true, force: true })
  await rename(staging, targetRoot)
  return report
}

async function defaultSource(): Promise<string> {
  if (process.env.GARDEN_SOURCE) return process.env.GARDEN_SOURCE
  try {
    return (await readFile(join(repoRoot, '.garden-source'), 'utf8')).trim()
  } catch {
    throw new Error('Pass --source, set GARDEN_SOURCE, or write the vault path to .garden-source')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      source: { type: 'string' },
      out: { type: 'string', default: join(repoRoot, 'content') },
    },
  })
  const report = await exportGarden(values.source ?? (await defaultSource()), values.out)
  console.log(JSON.stringify(report, null, 2))
}

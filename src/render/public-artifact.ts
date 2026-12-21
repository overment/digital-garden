// Adapted from Wonderlands artifact-response.ts (MIT), revision
// 8cce218579fd963f3c0b6008321071271c09c72f. See THIRD-PARTY-NOTICES.md.
import { lstat, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { PublicArtifact, ResolveArtifactInput } from '../render-api.ts'
import { GARDEN_PROTECTED_SEARCH_STATE_TOKEN } from './compiler/render-page.ts'
import type { GardenBuildManifest } from './manifest.ts'

const indexName = 'public-artifacts.json'
const artifactIndexSchema = z.strictObject({
  schema: z.literal('overment/public-artifacts/v1'),
  routes: z.record(z.string(), z.string()),
  files: z.array(z.string()),
})

export type PublicArtifactIndex = z.infer<typeof artifactIndexSchema>

/** Read the verified public artifact set written next to a build's public root. */
export async function readPublicArtifactIndex(publicRoot: string): Promise<PublicArtifactIndex> {
  return artifactIndexSchema.parse(
    JSON.parse(await readFile(resolve(dirname(publicRoot), indexName), 'utf8')),
  )
}

/** Reject nonportable paths before any output write or artifact read. */
export function artifactFile(root: string, artifactPath: string): string {
  if (
    !artifactPath ||
    artifactPath.includes('\\') ||
    [...artifactPath].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
    artifactPath.split('/').some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    throw new Error('Invalid artifact path')
  }
  const file = resolve(root, artifactPath)
  const child = relative(root, file)
  if (child === '..' || child.startsWith(`..${sep}`) || child === '') {
    throw new Error('Artifact path leaves output root')
  }
  return file
}

export async function writePublicArtifactIndex(
  publicRoot: string,
  manifest: GardenBuildManifest,
): Promise<void> {
  const routes: Record<string, string> = Object.create(null)
  const files = new Set(manifest.assets.map((asset) => asset.artifactPath))
  for (const page of manifest.pages) {
    if (page.visibility !== 'public') continue
    if (Object.hasOwn(routes, page.routePath)) throw new Error('Duplicate public route')
    routes[page.routePath] = page.artifactPath
    files.add(page.artifactPath)
  }
  // Enumerate the generated bundle, not a prefix that could admit arbitrary files.
  async function collectBundle(root: string): Promise<void> {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      const file = resolve(root, entry.name)
      if (entry.isDirectory()) await collectBundle(file)
      else if (entry.isFile()) files.add(relative(publicRoot, file).split(sep).join('/'))
      else throw new Error('Unexpected Pagefind artifact')
    }
  }
  if (manifest.search?.enabled) {
    await collectBundle(resolve(publicRoot, '_pagefind/public'))
  }
  for (const file of files) artifactFile(publicRoot, file)
  await writeFile(
    resolve(dirname(publicRoot), indexName),
    JSON.stringify({ schema: 'overment/public-artifacts/v1', routes, files: [...files].sort() }),
    { flag: 'wx', mode: 0o600 },
  )
}

const contentTypes: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml; charset=utf-8',
}

export async function resolveArtifact(input: ResolveArtifactInput): Promise<PublicArtifact | null> {
  if (!input.requestPath.startsWith('/')) return null
  let requestPath: string
  try {
    const segments = input.requestPath.split('/').filter(Boolean).map(decodeURIComponent)
    if (
      segments.some(
        (segment) =>
          segment === '.' ||
          segment === '..' ||
          /[/\\?#]/.test(segment) ||
          [...segment].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127),
      )
    )
      return null
    requestPath = `/${segments.join('/')}`
  } catch {
    return null
  }
  try {
    const root = await realpath(input.publicRoot)
    // A protected tree or source directory is not a public artifact release.
    if (basename(root) !== 'public') return null
    const indexPath = resolve(dirname(root), indexName)
    if (!(await lstat(indexPath)).isFile()) return null
    const index = artifactIndexSchema.parse(JSON.parse(await readFile(indexPath, 'utf8')))
    let artifactPath = Object.hasOwn(index.routes, requestPath)
      ? index.routes[requestPath]
      : undefined
    if (!artifactPath) {
      const canonical =
        requestPath === '/index.html'
          ? '/'
          : requestPath.endsWith('/index.html')
            ? requestPath.slice(0, -'/index.html'.length)
            : requestPath.endsWith('.html')
              ? requestPath.slice(0, -'.html'.length)
              : requestPath
      if (Object.hasOwn(index.routes, canonical)) artifactPath = index.routes[canonical]
    }
    if (!artifactPath && index.files.includes(requestPath.slice(1))) {
      artifactPath = requestPath.slice(1)
    }
    if (!artifactPath || !index.files.includes(artifactPath)) return null
    const candidate = artifactFile(root, artifactPath)
    const filePath = await realpath(candidate)
    // Reject symlink aliases too: only the file that was built is public.
    if (filePath !== candidate || !(await lstat(filePath)).isFile()) return null
    const contentType =
      contentTypes[extname(artifactPath).toLowerCase()] ?? 'application/octet-stream'
    if (contentType.startsWith('text/html')) {
      const body = (await readFile(filePath, 'utf8')).replaceAll(
        GARDEN_PROTECTED_SEARCH_STATE_TOKEN,
        'locked',
      )
      return { filePath, contentType, body }
    }
    return { filePath, contentType }
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) return null
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ELOOP')
    )
      return null
    throw error
  }
}

import type { Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import matter from 'gray-matter'

/** Frontmatter that may leave the vault. `order` is needed for page order; nothing else is. */
export const FRONTMATTER_ALLOWLIST = [
  'title',
  'description',
  'date',
  'updated',
  'tags',
  'id',
  'type',
  'publish',
  'order',
] as const

const EXCLUDED_ROOTS = new Set([
  'system',
  'private',
  'concepts',
  'lab',
  'inbox',
  'attachments',
  'node_modules',
])

/** Folders that never leave the vault, whatever a note's frontmatter says. */
export function isExcludedPath(path: string): boolean {
  const segments = path
    .toLowerCase()
    .split('/')
    .map((segment) => segment.replace(/\.(md|html)$/, ''))
  if (EXCLUDED_ROOTS.has(segments[0]) || segments[0].startsWith('_')) return true
  if (segments[0] === 'resources' && /^home[\s_-]*lab$/.test(segments[1] ?? '')) return true
  return segments.some((segment) => segment === 'private' || segment === '_meta')
}

export const isProgressPath = (path: string): boolean => /progress/i.test(path)

export interface Note {
  data: Record<string, unknown>
  body: string
}

export function parseNote(raw: string): Note {
  // gray-matter runs JavaScript frontmatter unless the engine is replaced.
  const refuse = () => {
    throw new Error('Only YAML frontmatter is allowed')
  }
  const parsed = matter(raw, { engines: { javascript: refuse, json: refuse } })
  return { data: parsed.data, body: parsed.content }
}

/** Every file below root as a relative POSIX path. Symlinks and special files throw. */
export async function listFiles(
  root: string,
  skip: (path: string, entry: Dirent) => boolean = () => false,
): Promise<string[]> {
  const files: string[] = []
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      const path = directory ? `${directory}/${entry.name}` : entry.name
      if (skip(path, entry)) continue
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile()) files.push(path)
      else throw new Error(`Not a regular file: ${path}`)
    }
  }
  await visit('')
  return files.sort()
}

/** Local asset paths (`public/...`) that a note body uses, in Markdown, wikilink, or HTML form. */
export function assetReferences(body: string): string[] {
  const found = new Set<string>()
  const add = (target: string) => {
    let path = target.trim().replace(/^<|>$/g, '').split(/[?#]/)[0]
    try {
      path = decodeURIComponent(path)
    } catch {}
    if (!path || /^([a-z][a-z\d+.-]*:|\/\/)/i.test(path)) return
    path = path.replace(/^(\.{0,2}\/)+/, '')
    found.add(path.startsWith('public/') ? path : `public/${path}`)
  }
  for (const match of body.matchAll(/!\[[^\]]*\]\(\s*(<[^>]+>|[^)\s]+)[^)]*\)/g)) add(match[1])
  for (const match of body.matchAll(/!\[\[([^\]|#]+)[^\]]*\]\]/g)) add(match[1])
  for (const match of body.matchAll(/\b(?:src|poster)\s*=\s*["']([^"']+)["']/gi)) add(match[1])
  // A plain link to an asset also makes it public.
  for (const match of body.matchAll(/(?:^|[\s("'<[])(\/?public\/[^\s"'<>)\]|]+)/g)) add(match[1])
  return [...found].sort()
}

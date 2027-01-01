import { readFile } from 'node:fs/promises'
import { extname, join, posix } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { CONFIRMED_PAGE, LINK_FAILED_PAGE } from '../src/newsletter.ts'
import { filePathToGardenSlug } from '../src/render/compiler/parse-page.ts'
import { isOversizedPhoto, stripImageMetadata } from './images.ts'
import {
  assetReferences,
  FRONTMATTER_ALLOWLIST,
  isExcludedPath,
  isProgressPath,
  listFiles,
  parseNote,
} from './rules.ts'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

export interface Finding {
  rule: string
  file: string
  line?: number
}

/**
 * The password manager may be named, for example in a list of apps, but nothing about how it is
 * used. Each mention is a finding unless it is the bare name or a link to the home page, with no
 * word about stored items, accounts, or developer tools near it.
 */
const STORE_DETAIL = String.raw`\b(?:vaults?|items?|secrets?|tokens?|credentials?|keys?|logins?|accounts?|entry|entries|stored?|cli|op|sdk|ssh|connect|env|environments?|references?|recovery|master|emergency)\b`
const STORE_NAME = [
  String.raw`(?<![\w.:/@\\~-])1password(?![\w/@\\-]|[.:]\w|\s*[:=]\s*[\w+/-]{16}|\s+(?:agent|service|plugin)s?\b)`,
  String.raw`(?<=https://)1password\.com(?!/?[\w.:?#@%&=\\-])`,
]
  .map((name) => `(?<!${STORE_DETAIL}[^]{0,60})${name}(?![^]{0,60}${STORE_DETAIL})`)
  .join('|')
const CREDENTIAL_STORE = new RegExp(
  [
    String.raw`(?!${STORE_NAME})\b1password`,
    String.raw`\bonepassword|\bop://|\bkeychain\b`,
    String.raw`\bop\s+(?:read|run|inject|signin|item|vault|document|account|service-account|connect)\b`,
    String.raw`\bOP_(?:SERVICE|SESSION|CONNECT|ACCOUNT)`,
  ].join('|'),
  'i',
)

/** Text that must not appear in any published file. Findings never print the matched text. */
const FORBIDDEN_TEXT: [rule: string, pattern: RegExp][] = [
  ['secret:sk-key', /(?<![A-Za-z0-9])sk-[A-Za-z0-9]/],
  ['secret:github-token', /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9]/],
  ['secret:slack-token', /\bxox[a-z]-/],
  ['secret:private-key', /-----BEGIN/],
  // Resend documents `re_`, 8 characters, `_`, and 24 characters. A cut-off key counts too.
  ['secret:resend-key', /(?<![A-Za-z0-9])re_[A-Za-z0-9]{8}_[A-Za-z0-9]{16}/],
  // Turnstile's public site key starts the same way, so only the length tells them apart: in
  // Cloudflare's examples a site key has 24 or 25 characters, and a secret key has 34 or 35.
  ['secret:turnstile-key', /(?<![A-Za-z0-9])0x4A[\w-]{26}/],
  ['secret:cloud-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[\w-]{30,}/],
  ['secret:service-token', /\b(?:glpat-|npm_|hf_|lin_api_|ops_ey|tskey-)[A-Za-z0-9]{8,}/],
  ['secret:jwt', /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}/],
  ['secret:bearer', /\bBearer\s+[\w.~+/-]{16,}/],
  ['secret:url-credentials', /\b[a-z][a-z\d+.-]*:\/\/[^\s/:@"'<>]+:[^\s/@"'<>]+@/i],
  [
    'secret:assignment',
    /\b(?:api[_-]?key|secret|password|passwd|access[_-]?token|auth[_-]?token)["']?\s*[:=]\s*["']?[\w+/-]{16,}/i,
  ],
  ['private:network-address', /(?<![\d.])100\.\d{1,3}\.\d{1,3}\.\d{1,3}(?![\d.])/],
  [
    'private:lan-address',
    /(?<![\d.])(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?![\d.])/,
  ],
  ['private:tailnet', /\.ts\.net\b|\btail(?:scale|net)\b/i],
  ['private:vault-path', /Alice\/profiles|documents\/garden|\/(?:Users|home)\/[a-z][\w.-]*/i],
  ['private:ssh', /\bssh\b|\bssh-(?:rsa|ed25519)|\bid_(?:rsa|ed25519)\b|\bauthorized_keys\b/i],
  ['private:credential-store', CREDENTIAL_STORE],
  ['private:tunnel', /\bcloudflared\b|cfargotunnel|trycloudflare|\bngrok\b|\bwireguard\b/i],
  ['private:folder', /home(?:[\s_-]|%20)*lab\b|(?<![\w-])_meta\//i],
  // Frontmatter, or the attributes the renderer writes. Its scripts also use the word.
  [
    'private:visibility',
    /^visibility:\s*["']?(?:private|protected)|visibility(?::|=")(?:private|protected)/m,
  ],
  ['progress-photo', /[^\s"'()<>]*progress[^\s"'()<>]*\.(?:jpe?g|png|webp|gif|heic|avif|tiff?)\b/i],
]

/**
 * Pagefind's WebAssembly names the Rust toolchain folders of the CI machine that compiled it:
 * a macOS path in the macOS package, and a Linux path in the Linux package.
 */
const PAGEFIND_BUILD_PATH = /\/(?:Users|home)\/runner\/(?=\.(?:cargo|rustup)\/)/g

function scanText(file: string, text: string): Finding[] {
  const findings: Finding[] = []
  for (const [rule, pattern] of FORBIDDEN_TEXT) {
    const at = text.search(pattern)
    if (at >= 0) findings.push({ rule, file, line: text.slice(0, at).split('\n').length })
  }
  return findings
}

function scanPath(file: string): Finding[] {
  const findings: Finding[] = []
  if (isExcludedPath(file)) findings.push({ rule: 'excluded-folder', file })
  if (isProgressPath(file)) findings.push({ rule: 'progress-photo', file })
  return findings
}

/** Images must be free of metadata: stripping them again changes nothing. */
function imageIsClean(file: string, bytes: Buffer): boolean {
  try {
    return stripImageMetadata(file, bytes).equals(bytes)
  } catch {
    return false
  }
}

const isImage = (file: string) => /\.(jpe?g|png)$/i.test(file)

export interface Snapshot {
  notes: string[]
  images: Set<string>
  home?: string
  findings: Finding[]
}

export async function scanSnapshot(root: string): Promise<Snapshot> {
  const findings: Finding[] = []
  const notes: string[] = []
  const images = new Set<string>()
  const referenced = new Set<string>()
  let home: string | undefined
  for (const file of await listFiles(root)) {
    const bytes = await readFile(join(root, file))
    if (file === '_garden.yml') {
      const text = bytes.toString('utf8')
      findings.push(...scanText(file, text))
      const config = parseNote(`---\n${text}\n---\n`).data
      if (typeof config.home === 'string') home = config.home
      const names = [
        ...Object.keys((config.sections ?? {}) as object),
        ...((config.navigation ?? []) as { path: string }[]).map((item) => item.path.slice(1)),
        ...((config.public as { exclude?: string[] }).exclude ?? []),
      ]
      if (names.some((name) => name && isExcludedPath(name))) {
        findings.push({ rule: 'excluded-folder', file })
      }
      continue
    }
    findings.push(...scanPath(file))
    if (file.startsWith('public/') && isImage(file)) {
      images.add(file)
      if (!imageIsClean(file, bytes)) findings.push({ rule: 'image-metadata', file })
      else if (isOversizedPhoto(file, bytes)) findings.push({ rule: 'oversized-photo', file })
      continue
    }
    if (!file.endsWith('.md') || file.startsWith('public/')) {
      findings.push({ rule: 'unexpected-file', file })
      continue
    }
    notes.push(file)
    const text = bytes.toString('utf8')
    findings.push(...scanText(file, text))
    const { data, body } = parseNote(text)
    if (data.publish !== true) findings.push({ rule: 'not-published', file })
    for (const key of Object.keys(data)) {
      if (!(FRONTMATTER_ALLOWLIST as readonly string[]).includes(key)) {
        findings.push({ rule: `frontmatter:${key}`, file })
      }
    }
    for (const reference of assetReferences(body)) referenced.add(reference)
    for (const match of body.matchAll(/\]\(([^)\s]+)|\[\[([^\]|#]+)/g)) {
      const target = match[1] ?? match[2]
      if (/^([a-z][a-z\d+.-]*:|#)/i.test(target)) continue
      const path = target.startsWith('/')
        ? target.slice(1)
        : posix.join(match[1] ? posix.dirname(file) : '', target)
      if (isExcludedPath(decodeURIComponent(path))) findings.push({ rule: 'private-link', file })
    }
  }
  if (notes.length === 0) findings.push({ rule: 'no-notes', file: root })
  for (const file of images) {
    if (!referenced.has(file)) findings.push({ rule: 'unreferenced-asset', file })
  }
  for (const file of referenced) {
    if (!images.has(file)) findings.push({ rule: 'missing-asset', file })
  }
  return { notes, images, home, findings }
}

/** The Markdown docs in the repository root. They are public too, so the same text rules apply. */
export async function scanDocs(root: string): Promise<{ docs: string[]; findings: Finding[] }> {
  const docs = await listFiles(root, (path, entry) => entry.isDirectory() || !/\.md$/i.test(path))
  const findings: Finding[] = []
  for (const file of docs)
    findings.push(...scanText(file, await readFile(join(root, file), 'utf8')))
  if (docs.length === 0) findings.push({ rule: 'no-root-docs', file: root })
  return { docs, findings }
}

const CODE_FOLDERS = ['functions', 'src', 'test']

/** The code is public too, so the same text rules apply. Only TypeScript is expected in it. */
export async function scanCode(root: string): Promise<{ code: string[]; findings: Finding[] }> {
  const code: string[] = []
  const findings: Finding[] = []
  for (const folder of CODE_FOLDERS) {
    const files = (await listFiles(join(root, folder))).map((file) => `${folder}/${file}`)
    if (files.length === 0) findings.push({ rule: 'no-code', file: folder })
    for (const file of files) {
      if (!file.endsWith('.ts')) findings.push({ rule: 'unexpected-file', file })
      findings.push(...scanText(file, await readFile(join(root, file), 'utf8')))
    }
    code.push(...files)
  }
  return { code, findings }
}

/** Pages the build can produce: notes, their parent listings, the home page, and fixed pages. */
function expectedPages(snapshot: Snapshot): Set<string> {
  const pages = new Set(['index', '404', CONFIRMED_PAGE, LINK_FAILED_PAGE])
  for (const note of snapshot.notes) {
    const segments = filePathToGardenSlug(note).split('/')
    for (let end = 1; end <= segments.length; end += 1) pages.add(segments.slice(0, end).join('/'))
  }
  return pages
}

export async function scanDist(
  root: string,
  contentRoot: string,
  faviconRoot: string,
  snapshot: Snapshot,
): Promise<{ files: number; pages: number; findings: Finding[] }> {
  const findings: Finding[] = []
  const files = await listFiles(root)
  const present = new Set(files)
  const pages = expectedPages(snapshot)
  const favicons = new Set((await listFiles(faviconRoot)).map((file) => `public/favicons/${file}`))
  const resolves = (path: string) =>
    path === ''
      ? present.has('index.html')
      : [path, `${path}.html`, `${path}/index.html`].some((file) => present.has(file))
  let htmlCount = 0
  let fragments = 0
  for (const file of files) {
    const bytes = await readFile(join(root, file))
    if (file.startsWith('_pagefind/public/')) {
      // Pagefind compresses its index and page text. Scan what a visitor can unpack.
      if (/\.(pf_fragment|pf_index|pf_meta|pf_filter|pagefind)$/.test(file)) {
        const text = gunzipSync(bytes).toString('utf8')
        const own = file.endsWith('.pagefind') ? text.replace(PAGEFIND_BUILD_PATH, '') : text
        findings.push(...scanText(file, own))
        if (file.endsWith('.pf_fragment')) {
          fragments += 1
          const { url } = JSON.parse(text.slice(text.indexOf('{'))) as { url: string }
          if (isExcludedPath(decodeURIComponent(url).replace(/^\//, ''))) {
            findings.push({ rule: 'excluded-folder', file })
          }
        }
      } else if (/\.(js|css|json)$/.test(file)) {
        findings.push(...scanText(file, bytes.toString('utf8')))
      } else findings.push({ rule: 'unexpected-file', file })
      continue
    }
    findings.push(...scanPath(file))
    if (file.startsWith('public/')) {
      const favicon = favicons.has(file)
      if (!favicon && !snapshot.images.has(file)) {
        findings.push({ rule: 'unreferenced-asset', file })
        continue
      }
      const origin = favicon ? join(faviconRoot, posix.basename(file)) : join(contentRoot, file)
      if (!(await readFile(origin)).equals(bytes)) findings.push({ rule: 'altered-asset', file })
      if (isImage(file)) {
        if (!imageIsClean(file, bytes)) findings.push({ rule: 'image-metadata', file })
      } else findings.push(...scanText(file, bytes.toString('utf8')))
      continue
    }
    if (extname(file) !== '.html') {
      findings.push({ rule: 'unexpected-file', file })
      continue
    }
    htmlCount += 1
    if (!pages.has(file.slice(0, -5).replace(/(^|\/)page\/\d+$/, '') || 'index')) {
      findings.push({ rule: 'unexpected-page', file })
    }
    const html = bytes.toString('utf8')
    findings.push(...scanText(file, html))
    for (const match of html.matchAll(/\s(?:href|src)="(\/[^"]*)"/g)) {
      const path = decodeURIComponent(match[1].split(/[?#]/)[0]).replace(/^\/|\/$/g, '')
      if (isExcludedPath(path)) findings.push({ rule: 'private-link', file })
      else if (!resolves(path)) findings.push({ rule: 'broken-link', file })
    }
  }
  if (!present.has('index.html')) findings.push({ rule: 'no-home-page', file: root })
  if (fragments === 0) findings.push({ rule: 'no-search-index', file: root })
  for (const note of snapshot.notes) {
    if (!present.has(`${filePathToGardenSlug(note)}.html`)) {
      findings.push({ rule: 'note-not-built', file: note })
    }
  }
  return { files: files.length, pages: htmlCount, findings }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({
      options: {
        content: { type: 'string', default: join(repoRoot, 'content') },
        dist: { type: 'string', default: join(repoRoot, 'dist') },
        stage: { type: 'string', default: 'all' },
      },
    })
    if (!['all', 'snapshot'].includes(values.stage)) throw new Error('Use --stage all or snapshot')
    const snapshot = await scanSnapshot(values.content)
    const findings = [...snapshot.findings]
    console.log(`snapshot: ${snapshot.notes.length} notes, ${snapshot.images.size} images`)
    const root = await scanDocs(repoRoot)
    findings.push(...root.findings)
    console.log(`root docs: ${root.docs.length} files`)
    const source = await scanCode(repoRoot)
    findings.push(...source.findings)
    console.log(`code: ${source.code.length} files`)
    if (values.stage === 'all') {
      const favicons = join(repoRoot, 'assets/favicons')
      const dist = await scanDist(values.dist, values.content, favicons, snapshot)
      findings.push(...dist.findings)
      console.log(`dist: ${dist.files} files, ${dist.pages} HTML pages`)
    } else console.log('dist: not scanned (--stage snapshot)')
    for (const { rule, file, line } of findings) {
      console.error(`${rule}  ${file}${line ? `:${line}` : ''}`)
    }
    console.log(`${findings.length} findings`)
    process.exitCode = findings.length ? 1 : 0
  } catch (error) {
    // A scan that cannot finish is a failed scan.
    console.error(`Scan failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}

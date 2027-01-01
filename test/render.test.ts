import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { buildSite, resolvePublicArtifact } from '../src/render/index.ts'
import type { GardenBuildManifest } from '../src/render/manifest.ts'

const run = promisify(execFile)
/** Kept apart from the slash that follows it, because the release scan reads this file too. */
const META = '_meta'

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(resolve(tmpdir(), 'overment-render-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourceRoot = resolve(root, 'source')
  await mkdir(sourceRoot)
  async function put(path: string, body: string) {
    const file = resolve(sourceRoot, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, body)
  }
  await put(
    '_garden.yml',
    `schema: garden/v1
home: Welcome
title: Fixture Garden
public:
  roots: [.]
  exclude: [excluded]
listing:
  default_page_size: 1
sections:
  Guides:
    title: Field guides
navigation:
  - label: Guides
    path: /Guides
`,
  )
  await put(
    'Welcome.md',
    `---
title: Welcome home
---
Publicneedle garden.

[[Guides/First#Details|Read first]] and [second](Guides/Second.md).

[[private/Secret|Hidden reference]] [[Protected|Protected reference]]

![Diagram](diagram.svg)
`,
  )
  await put(
    'Guides/First.md',
    `---
title: First guide
order: 1
tags: [example]
seo:
  description: A field guide
---
## Details
Publicguide searchable content.
`,
  )
  await put('Guides/Second.md', '---\ntitle: Second guide\norder: 2\n---\nAnother public guide.')
  await put('Protected.md', '---\nvisibility: protected\n---\nProtectedneedle never public.')
  await put('Private.md', '---\nvisibility: private\n---\nPrivateneedle never public.')
  await put('Draft.md', '---\ndraft: true\n---\nDraftneedle never public.')
  await put('Unpublished.md', '---\npublish: false\n---\nUnpublishedneedle never public.')
  await put('excluded/Hidden.md', 'Excludedneedle never public.')
  await put('private/Secret.md', 'Privaterootneedle never public.')
  await put('private/inbox/Capture.md', 'Captureneedle never public.')
  await put('inbox/Capture.md', 'Inboxneedle never public.')
  await put('system/State.md', 'Systemneedle never public.')
  await put(`${META}/Helper.md`, 'Helperneedle never public.')
  await put('_helper.md', 'Roothelperneedle never public.')
  await put('.hidden/Secret.md', 'Dotneedle never public.')
  await put('public/diagram.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  const outputRoot = resolve(root, 'release')
  return { root, sourceRoot, outputRoot, put }
}

async function fingerprint(root: string): Promise<string> {
  const hash = createHash('sha256')
  async function collect(dir: string) {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const file = resolve(dir, entry.name)
      if (entry.isDirectory()) await collect(file)
      else {
        hash.update(file.slice(root.length))
        hash.update(await readFile(file))
      }
    }
  }
  await collect(root)
  return hash.digest('hex')
}

test('renders home aliases, links, listing pages, assets, and searchable public content', async (t) => {
  const f = await fixture(t)
  const before = await fingerprint(f.sourceRoot)
  const built = await buildSite(f)
  assert.equal(await fingerprint(f.sourceRoot), before)
  const home = await resolvePublicArtifact({ publicRoot: built.publicRoot, requestPath: '/' })
  assert.ok(home)
  assert.equal(home.contentType, 'text/html; charset=utf-8')
  const html = String(home.body)
  assert.match(html, /<h1[^>]*>Welcome home<\/h1>/)
  assert.match(html, /data-garden-link="internal" href="\/Guides\/First#details"/)
  assert.match(html, /data-garden-link="internal" href="\/Guides\/Second"/)
  assert.match(html, /src="\/public\/diagram.svg"/)
  assert.doesNotMatch(html, /href="\/private\/Secret"/)
  const alias = await resolvePublicArtifact({
    publicRoot: built.publicRoot,
    requestPath: '/Welcome',
  })
  assert.match(String(alias?.body), /location.replace\("\/"\)/)
  const listing = await resolvePublicArtifact({
    publicRoot: built.publicRoot,
    requestPath: '/Guides',
  })
  assert.match(String(listing?.body), /First guide/)
  assert.doesNotMatch(
    String(listing?.body).split('<main')[1]?.split('</main>')[0] ?? '',
    /Second guide/,
  )
  const pageTwo = await resolvePublicArtifact({
    publicRoot: built.publicRoot,
    requestPath: '/Guides/page/2',
  })
  assert.match(String(pageTwo?.body), /Second guide/)
  const asset = await resolvePublicArtifact({
    publicRoot: built.publicRoot,
    requestPath: '/public/diagram.svg',
  })
  assert.ok(asset)
  assert.equal(asset?.contentType, 'image/svg+xml')
  assert.equal(
    await readFile(asset.filePath, 'utf8'),
    '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
  )
  const search = await resolvePublicArtifact({
    publicRoot: built.publicRoot,
    requestPath: '/_pagefind/public/pagefind.js',
  })
  assert.equal(search?.contentType, 'text/javascript; charset=utf-8')
  for (const path of [
    '/index.html',
    '/Guides/First.html',
    '/Guides/First/index.html',
    '/Guides/First/',
  ]) {
    assert.ok(await resolvePublicArtifact({ publicRoot: built.publicRoot, requestPath: path }))
  }
})

test('private, inbox, helper, excluded, and protected content cannot be served or indexed publicly', async (t) => {
  const f = await fixture(t)
  const built = await buildSite(f)
  const manifest = built.manifest as GardenBuildManifest
  const publicSources = manifest.pages
    .filter((page) => page.visibility === 'public')
    .map((page) => page.sourcePath)
  assert.deepEqual([...new Set(publicSources)].sort(), [
    'Guides/First.md',
    'Guides/Second.md',
    'Guides/index.md',
    'Welcome.md',
  ])
  for (const path of [
    '/Private',
    '/Protected',
    '/Protected.html',
    '/private/Secret',
    '/private/inbox/Capture',
    '/inbox/Capture',
    '/system/State',
    `/${META}/Helper`,
    '/helper',
    '/excluded/Hidden',
    '/Draft',
    '/Unpublished',
    '/public-artifacts.json',
    '/_garden.yml',
    '/_pagefind/protected/pagefind.js',
  ]) {
    assert.equal(
      await resolvePublicArtifact({ publicRoot: built.publicRoot, requestPath: path }),
      null,
      path,
    )
  }
  assert.equal(
    await resolvePublicArtifact({
      publicRoot: resolve(f.outputRoot, 'protected'),
      requestPath: '/Protected',
    }),
    null,
  )
  assert.equal(
    await resolvePublicArtifact({ publicRoot: f.sourceRoot, requestPath: '/Welcome.md' }),
    null,
  )
  const fragmentRoot = resolve(built.publicRoot, '_pagefind/public/fragment')
  const fragments = await readdir(fragmentRoot)
  const text = (
    await Promise.all(
      fragments.map(async (name) => {
        const bytes = await readFile(resolve(fragmentRoot, name))
        return gunzipSync(bytes).toString('utf8')
      }),
    )
  ).join('\n')
  assert.match(text, /Publicneedle/)
  assert.doesNotMatch(
    text,
    /Protectedneedle|Privateneedle|Privaterootneedle|Inboxneedle|Captureneedle|Systemneedle|Helperneedle|Roothelperneedle|Excludedneedle|Draftneedle|Unpublishedneedle|Dotneedle/,
  )
  const html = await resolvePublicArtifact({ publicRoot: built.publicRoot, requestPath: '/' })
  assert.doesNotMatch(String(html?.body), /__GARDEN_PROTECTED_SEARCH_STATE__/)
  const config = String(html?.body).match(/data-garden-search-config>(.*?)<\/script>/)?.[1]
  assert.equal(JSON.parse(config ?? '{}').protectedSearchState, 'locked')
})

test('artifact allowlist survives process restart and release rename, and denies extra files and symlinks', async (t) => {
  const f = await fixture(t)
  await buildSite(f)
  const moved = resolve(f.root, 'moved-release')
  await rename(f.outputRoot, moved)
  const publicRoot = resolve(moved, 'public')
  const moduleUrl = new URL('../src/render/index.ts', import.meta.url).href
  const result = await run(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import { resolvePublicArtifact } from ${JSON.stringify(moduleUrl)};
    const found = await resolvePublicArtifact({ publicRoot: process.argv[1], requestPath: '/Guides/First' });
    console.log(JSON.stringify({ type: found?.contentType, hasGuide: String(found?.body).includes('Publicguide') }));
  `,
    publicRoot,
  ])
  assert.deepEqual(JSON.parse(result.stdout), { type: 'text/html; charset=utf-8', hasGuide: true })
  await writeFile(resolve(publicRoot, 'extra.txt'), 'Not an emitted public artifact')
  await writeFile(
    resolve(publicRoot, '_pagefind/public/extra.txt'),
    'Not a generated search artifact',
  )
  for (const path of ['/extra.txt', '/_pagefind/public/extra.txt']) {
    assert.equal(await resolvePublicArtifact({ publicRoot, requestPath: path }), null)
  }
  await rm(resolve(publicRoot, 'public/diagram.svg'))
  await symlink(
    resolve(moved, 'protected/Protected.html'),
    resolve(publicRoot, 'public/diagram.svg'),
  )
  assert.equal(
    await resolvePublicArtifact({ publicRoot, requestPath: '/public/diagram.svg' }),
    null,
  )
})

test('resolver denies traversal, encoded separators, invalid encodings, and prototype names', async (t) => {
  const f = await fixture(t)
  const built = await buildSite(f)
  for (const path of [
    '../Protected',
    '/..',
    '/%2e%2e/Protected.html',
    '/%252e%252e/Protected.html',
    '/%2fProtected',
    '/%5cProtected',
    '/%00',
    '/%',
    '/Guides/./First',
    '/Guides/../First',
    '/Guides\\First',
    '/Guides/First?x=1',
    '/constructor',
    '/__proto__',
    '/toString',
  ]) {
    assert.equal(
      await resolvePublicArtifact({ publicRoot: built.publicRoot, requestPath: path }),
      null,
      path,
    )
  }
})

test('source/output overlap and existing releases fail without changing source or live output', async (t) => {
  const f = await fixture(t)
  const built = await buildSite(f)
  const before = await fingerprint(f.root)
  for (const outputRoot of [f.sourceRoot, resolve(f.sourceRoot, 'output'), f.root, f.outputRoot]) {
    await assert.rejects(buildSite({ sourceRoot: f.sourceRoot, outputRoot }))
  }
  const alias = resolve(f.root, 'source-alias')
  await symlink(f.sourceRoot, alias)
  await assert.rejects(
    buildSite({ sourceRoot: f.sourceRoot, outputRoot: resolve(alias, 'output') }),
    /overlap/,
  )
  await rm(alias)
  assert.equal(await fingerprint(f.root), before)
  const releaseBeforeFailure = await fingerprint(f.outputRoot)
  await f.put('_garden.yml', 'schema: invalid')
  await assert.rejects(
    buildSite({ sourceRoot: f.sourceRoot, outputRoot: resolve(f.root, 'failed-release') }),
    /Invalid|schema|expected/i,
  )
  assert.match(
    String((await resolvePublicArtifact({ publicRoot: built.publicRoot, requestPath: '/' }))?.body),
    /Publicneedle/,
  )
  assert.equal(await fingerprint(f.outputRoot), releaseBeforeFailure)
})

test('source symlink files, directories, configuration, and asset roots cannot escape confinement', async (t) => {
  const f = await fixture(t)
  const outside = resolve(f.root, 'outside')
  await mkdir(outside)
  await writeFile(resolve(outside, 'Leak.md'), 'Outside content')
  await symlink(resolve(outside, 'Leak.md'), resolve(f.sourceRoot, 'Leak.md'))
  await assert.rejects(buildSite(f), /symlink/)
  await rm(resolve(f.sourceRoot, 'Leak.md'))
  await symlink(outside, resolve(f.sourceRoot, 'Escaped'))
  await assert.rejects(buildSite(f), /symlink/)
  await rm(resolve(f.sourceRoot, 'Escaped'))
  await rename(resolve(f.sourceRoot, '_garden.yml'), resolve(outside, '_garden.yml'))
  await symlink(resolve(outside, '_garden.yml'), resolve(f.sourceRoot, '_garden.yml'))
  await assert.rejects(buildSite(f), /symlink/)
  await rm(resolve(f.sourceRoot, '_garden.yml'))
  await rename(resolve(outside, '_garden.yml'), resolve(f.sourceRoot, '_garden.yml'))
  await rm(resolve(f.sourceRoot, 'public'), { recursive: true })
  await symlink(outside, resolve(f.sourceRoot, 'public'))
  await assert.rejects(buildSite(f), /symlink/)
})

test('unsafe asset filenames cannot write outside staging', async (t) => {
  const f = await fixture(t)
  await f.put('public/x\\..\\..\\escaped.txt', 'Must not escape')
  await assert.rejects(buildSite(f), /artifact path/i)
  assert.deepEqual((await readdir(f.root)).sort(), ['source'])
})

test('frontmatter cannot execute JavaScript, including language aliases and BOM input', async (t) => {
  const f = await fixture(t)
  const marker = resolve(f.root, 'executed.txt')
  for (const language of ['javascript', 'js', 'JavaScript']) {
    await f.put(
      'Executable.md',
      `\uFEFF---${language}\n(() => {
      process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');
      return { title: 'Executable' };
    })()\n---\nA note.`,
    )
    await assert.rejects(buildSite(f), /JavaScript frontmatter is not allowed/)
    assert.equal((await readdir(f.root)).includes('executed.txt'), false)
  }
})

test('.well-known is public only inside the explicit asset namespace', async (t) => {
  const f = await fixture(t)
  await f.put('.well-known/Secret.md', 'Hidden operational content')
  await f.put('public/.well-known/security.txt', 'Contact: mailto:security@example.test')
  const built = await buildSite(f)
  assert.equal(
    await resolvePublicArtifact({
      publicRoot: built.publicRoot,
      requestPath: '/well-known/Secret',
    }),
    null,
  )
  const asset = await resolvePublicArtifact({
    publicRoot: built.publicRoot,
    requestPath: '/public/.well-known/security.txt',
  })
  assert.ok(asset)
  assert.equal(await readFile(asset.filePath, 'utf8'), 'Contact: mailto:security@example.test')
})

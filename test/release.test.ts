import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync, gzipSync } from 'node:zlib'
import { exportGarden } from '../release/export.ts'
import { MAX_PHOTO_WIDTH, prepareImage, stripImageMetadata } from '../release/images.ts'
import { scanCode, scanDist, scanDocs, scanSnapshot } from '../release/scan.ts'
import { buildStatic } from '../src/build.ts'
import { CONFIRMED_PAGE, LINK_FAILED_PAGE } from '../src/newsletter.ts'

// Assembled here so that this file does not contain the strings it tests: it is scanned too.
const LAB = ['Home', 'Lab'].join(' ')
const PROGRESS_PHOTO = ['2026-Progress', 'jpg'].join('.')
/** The public site key of Cloudflare's own docs. */
const SITE_KEY = ['0x4AAAAAAA', '645TGhxiBMQ7Gu'].join('')
const SECRET_KEY = ['0x4AAAAAAA', 'x'.repeat(25)].join('')
const RESEND_KEY = ['re', 'a1B2c3D4', 'x'.repeat(24)].join('_')

const favicons = fileURLToPath(new URL('../assets/favicons', import.meta.url))

const segment = (marker: number, body: string | Buffer) => {
  const bytes = Buffer.from(body as string, 'latin1')
  const head = Buffer.from([0xff, marker, 0, 0])
  head.writeUInt16BE(bytes.length + 2, 2)
  return Buffer.concat([head, bytes])
}
const orientation = (value: number) =>
  segment(
    0xe1,
    `Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0${String.fromCharCode(value)}\0\0`,
  )
/** Frame header: 8-bit precision, height, width, then one component. */
const frame = (width: number) =>
  segment(0xc0, Buffer.from([8, 0, 1, width >> 8, width & 0xff, 1, 1, 0x11, 0]))
const jpegOf = (width: number, ...metadata: Buffer[]) =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xe0, 'JFIF\0rest'),
    ...metadata,
    frame(width),
    segment(0xda, 'scan'),
    Buffer.from([1, 2, 0xff, 0, 3, 0xff, 0xd0, 4, 0xff, 0xd9]),
  ])
const jpeg = (...metadata: Buffer[]) => jpegOf(MAX_PHOTO_WIDTH, ...metadata)

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'garden-release-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  const content = join(root, 'content')
  const dist = join(root, 'dist')
  async function put(path: string, body: string | Buffer) {
    await mkdir(dirname(join(source, path)), { recursive: true })
    await writeFile(join(source, path), body)
  }
  await put(
    '_garden.yml',
    'schema: garden/v1\nhome: Home\npublic:\n  roots: [.]\n  exclude: [private, Extra]\nsections:\n  Lab:\n    title: Lab\nnavigation:\n  - label: Me\n    path: /Me\n',
  )
  await put(
    'Home.md',
    `---\npublish: true\nvisibility: public\nowner: hidden\nupdated: 2026-01-02\n---\nHello [[Hidden|a note]] and [log](Resources/${encodeURI(LAB)}/log.md), [me](Me/index.md), [web](<https://example.com/a>).\n\n<img src="/public/a.jpg" alt="a" />\n\n![gone](/public/gone.jpg)\n`,
  )
  await put('Me/index.md', '---\npublish: true\n---\nAbout me.\n')
  await put('newsletter.md', '---\npublish: true\n---\nSubscribe.\n')
  await put('Hidden.md', '---\npublish: false\n---\nHiddenneedle\n')
  await put('Unset.md', 'Unsetneedle\n')
  await put('Text.md', '---\npublish: "true"\n---\nTextneedle\n')
  await put('Secret.md', '---\npublish: true\nvisibility: private\n---\nPrivateneedle\n')
  await put('Protected.md', '---\npublish: true\nvisibility: protected\n---\nProtectedneedle\n')
  for (const folder of [
    'private',
    'System',
    'Concepts',
    'Lab',
    '_meta',
    `Resources/${LAB}`,
    'Extra',
  ]) {
    await put(`${folder}/note.md`, '---\npublish: true\n---\nFolderneedle\n')
  }
  await put('public/a.jpg', jpeg(orientation(1), segment(0xfe, 'comment')))
  await put('public/unused.jpg', jpeg())
  const run = async () => {
    const report = await exportGarden(source, content)
    await buildStatic({ source: content, out: dist, favicons })
    return report
  }
  const scan = async () => {
    const snapshot = await scanSnapshot(content)
    const built = await scanDist(dist, content, favicons, snapshot)
    return [...snapshot.findings, ...built.findings].map((finding) => finding.rule)
  }
  return { source, content, dist, put, run, scan }
}

test('exports only published notes and referenced images, and the result scans clean', async (t) => {
  const f = await fixture(t)
  const report = await f.run()
  assert.deepEqual((await readdir(f.content, { recursive: true })).sort(), [
    'Home.md',
    'Me',
    'Me/index.md',
    '_garden.yml',
    'newsletter.md',
    'public',
    'public/a.jpg',
  ])
  assert.equal(report.notes, 3)
  assert.deepEqual(report.blocked, ['Protected.md', 'Secret.md'])
  assert.equal(report.missingImages.length, 1)
  assert.equal(
    await readFile(join(f.content, 'Home.md'), 'utf8'),
    '---\nupdated: 2026-01-02\npublish: true\n---\nHello a note and log, [me](Me/index.md), [web](https://example.com/a).\n\n<img src="/public/a.jpg" alt="a" />\n\n\n',
  )
  assert.deepEqual(await readFile(join(f.content, 'public/a.jpg')), jpeg())
  for (const page of [CONFIRMED_PAGE, LINK_FAILED_PAGE]) {
    assert.match(
      await readFile(join(f.dist, `${page}.html`), 'utf8'),
      /name="robots" content="noindex"/,
    )
  }
  // The scan accepts the fixed pages by name, and still rejects any other page.
  assert.deepEqual(await f.scan(), [])
  await writeFile(join(f.dist, `${CONFIRMED_PAGE}-2.html`), '')
  assert.deepEqual(await f.scan(), ['unexpected-page'])
})

test('progress photos stop the export', async (t) => {
  const f = await fixture(t)
  await f.put(
    'Me/index.md',
    `---\npublish: true\n---\n![me](/public/me/${PROGRESS_PHOTO.toUpperCase()})\n`,
  )
  await assert.rejects(exportGarden(f.source, f.content), /progress photos/)
})

test('the scanner reports each forbidden item in the snapshot and the built site', async (t) => {
  const f = await fixture(t)
  await f.run()
  const clean = { content: `${f.content}-clean`, dist: `${f.dist}-clean` }
  await cp(f.content, clean.content, { recursive: true })
  await cp(f.dist, clean.dist, { recursive: true })
  const published = '---\npublish: true\n---\n'
  const cases: [rule: string, root: 'content' | 'dist', path: string, body: string | Buffer][] = [
    ['excluded-folder', 'content', 'Lab/x.md', published],
    ['excluded-folder', 'content', `Resources/${LAB}/x.md`, published],
    ['excluded-folder', 'dist', 'System/x.html', ''],
    ['not-published', 'content', 'x.md', 'No frontmatter'],
    ['frontmatter:visibility', 'content', 'x.md', '---\npublish: true\nvisibility: private\n---\n'],
    ['progress-photo', 'content', `public/${PROGRESS_PHOTO}`, jpeg()],
    ['progress-photo', 'dist', 'Me.html', `<img src="/public/${PROGRESS_PHOTO}">`],
    ['unreferenced-asset', 'content', 'public/x.jpg', jpeg()],
    ['unreferenced-asset', 'dist', 'public/x.jpg', jpeg()],
    ['image-metadata', 'content', 'public/a.jpg', jpeg(orientation(1))],
    ['oversized-photo', 'content', 'public/a.jpg', jpegOf(MAX_PHOTO_WIDTH + 1)],
    ['unexpected-page', 'dist', 'Hidden.html', ''],
    ['unexpected-file', 'dist', 'notes.md', ''],
    ['private-link', 'content', 'x.md', `${published}[x](Concepts/y.md)`],
    ['broken-link', 'dist', 'Me.html', '<a href="/Hidden">x</a>'],
    [
      'private:visibility',
      'dist',
      'Me.html',
      ['<body data-garden-visibility=', 'protected">'].join('"'),
    ],
  ]
  const texts: [string, string][] = [
    [['secret:sk', 'key'].join('-'), ['sk', 'abc'].join('-')],
    ['secret:github-token', ['ghp', 'abc'].join('_')],
    ['secret:github-token', ['gho', 'abc'].join('_')],
    ['secret:slack-token', ['xoxb', '1'].join('-')],
    ['secret:private-key', ['-----', 'BEGIN KEY'].join('')],
    ['secret:resend-key', RESEND_KEY],
    ['secret:turnstile-key', SECRET_KEY],
    ['private:network-address', ['100', '101', '2', '3'].join('.')],
    [['private:tail', 'net'].join(''), ['host.tail1234', 'ts', 'net'].join('.')],
    ['private:vault-path', ['', 'Users', 'someone', 'x'].join('/')],
    [['private:s', 'sh'].join(''), ['s', 'sh host'].join('')],
    ['private:credential-store', ['op:', '', 'vault'].join('/')],
    ['private:tunnel', ['cloud', 'flared'].join('')],
    ['private:folder', LAB],
  ]
  for (const [rule, text] of texts) {
    cases.push([rule, 'content', 'x.md', published + text], [rule, 'dist', 'Me.html', text])
  }
  for (const [rule, root, path, body] of cases) {
    const file = join(f[root], path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, body)
    assert.ok((await f.scan()).includes(rule), `${rule} in ${root}/${path}`)
    for (const key of ['content', 'dist'] as const) {
      await rm(f[key], { recursive: true })
      await cp(clean[key], f[key], { recursive: true })
    }
  }
  assert.deepEqual(await f.scan(), [])
  await rm(f.dist, { recursive: true })
  await assert.rejects(f.scan(), /ENOENT/)
})

test('root docs follow the same text rules as the notes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'garden-docs-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const rules = async () => (await scanDocs(root)).findings.map(({ rule, file }) => [rule, file])
  assert.deepEqual(await rules(), [['no-root-docs', root]])
  const path = ['', 'Users', 'someone', 'x'].join('/')
  await mkdir(join(root, 'content'))
  await writeFile(join(root, 'content/note.md'), path)
  await writeFile(join(root, 'README.md'), '# Public\n')
  assert.deepEqual(await rules(), [])
  await writeFile(join(root, 'AGENTS.md'), `# Guide\n\n${path}\n`)
  assert.deepEqual(await rules(), [['private:vault-path', 'AGENTS.md']])
  await rm(join(root, 'AGENTS.md'))
  await symlink(join(root, 'README.md'), join(root, 'VISION.md'))
  await assert.rejects(rules(), /Not a regular file/)
})

test('the code follows the same text rules, and findings never show the text', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'garden-code-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const scan = async () => (await scanCode(root)).findings
  await assert.rejects(scan(), /ENOENT/)
  for (const folder of ['functions/api', 'src', 'test']) {
    await mkdir(join(root, folder), { recursive: true })
  }
  assert.deepEqual(
    await scan(),
    ['functions', 'src', 'test'].map((file) => ({ rule: 'no-code', file })),
  )
  const files = ['functions/api/a.ts', 'src/a.ts', 'test/a.ts']
  for (const file of files) await writeFile(join(root, file), 'export {}\n')
  assert.deepEqual(await scan(), [])
  assert.deepEqual((await scanCode(root)).code, files)
  for (const file of files) {
    for (const [rule, text] of [
      ['secret:resend-key', RESEND_KEY],
      ['secret:turnstile-key', SECRET_KEY],
      ['private:vault-path', ['', 'Users', 'someone', 'x'].join('/')],
    ]) {
      await writeFile(join(root, file), `\nconst value = '${text}'\n`)
      assert.deepEqual(await scan(), [{ rule, file, line: 2 }])
    }
    await writeFile(join(root, file), 'export {}\n')
  }
  // Nothing is skipped: an unknown file is a finding, and its text is scanned too.
  await writeFile(join(root, 'functions/.env'), RESEND_KEY)
  assert.deepEqual(
    (await scan()).map(({ rule }) => rule),
    ['unexpected-file', 'secret:resend-key'],
  )
  await rm(join(root, 'functions/.env'))
  await symlink(join(root, 'src/a.ts'), join(root, 'src/b.ts'))
  await assert.rejects(scan(), /Not a regular file/)
})

test('provider keys are told apart from public keys and ordinary names', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'garden-keys-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const rules = async (text: string) => {
    await writeFile(join(root, 'README.md'), text)
    return (await scanDocs(root)).findings.map(({ rule }) => rule)
  }
  // The lengths in Cloudflare's examples: 24 and 25 for site keys, 34 and 35 for secret keys.
  const turnstile = (length: number) => ['0x4AAF00', 'x-_9'.repeat(9)].join('').slice(0, length)
  for (const text of [
    SITE_KEY,
    `data-sitekey="${SITE_KEY}"`,
    turnstile(24),
    turnstile(25),
    ['re', 'run', 'failed', 'tests', 'from', 'the', 'start'].join('_'),
    ['core', 'a1B2c3D4', 'x'.repeat(24)].join('_'),
  ]) {
    assert.deepEqual(await rules(text), [], text)
  }
  for (const length of [34, 35]) {
    assert.deepEqual(await rules(`KEY=${turnstile(length)}`), ['secret:turnstile-key'])
  }
  for (const text of [RESEND_KEY, `KEY=${RESEND_KEY}`, `"${RESEND_KEY.slice(0, -8)}"`]) {
    assert.deepEqual(await rules(text), ['secret:resend-key'])
  }
})

test('the scan command covers the code in the stage that CI runs before the build', () => {
  const scan = fileURLToPath(new URL('../release/scan.ts', import.meta.url))
  const output = execFileSync(process.execPath, [scan, '--stage', 'snapshot']).toString()
  assert.match(output, /^code: [1-9]\d* files$/m)
})

test('only the toolchain paths of the Pagefind build machine are allowed in its files', async (t) => {
  const f = await fixture(t)
  await f.run()
  const file = join(f.dist, '_pagefind/public/wasm.test.pagefind')
  const scan = async (path: string[]) => {
    await writeFile(file, gzipSync(['', ...path].join('/')))
    return f.scan()
  }
  for (const home of ['Users', 'home']) {
    assert.deepEqual(await scan([home, 'runner', '.cargo', 'registry']), [])
    assert.deepEqual(await scan([home, 'runner', '.rustup', 'toolchains']), [])
    assert.deepEqual(await scan([home, 'runner', 'work', 'x']), ['private:vault-path'])
    assert.deepEqual(await scan([home, 'someone', '.cargo', 'x']), ['private:vault-path'])
  }
})

test('the password manager may be named, but not how it is used', async (t) => {
  const f = await fixture(t)
  const name = ['1', 'Password'].join('')
  const site = `https://${name.toLowerCase()}.com`
  const scan = async (text: string) => {
    await f.put('Me/index.md', `---\npublish: true\n---\n${text}\n`)
    await f.run()
    return f.scan()
  }
  for (const text of [
    `- [Launcher](https://example.com): opens apps\n- [${name}](${site}/): keeps all my passwords safe`,
    `I use ${name}.`,
    `[${name}](${site})`,
  ]) {
    assert.deepEqual(await scan(text), [], text)
  }
  for (const text of [
    `${name} CLI`,
    `${name.toLowerCase()}-cli`,
    `${name} vault`,
    `## ${name}\n\n- Vault: Work`,
    `The API key is in ${name}`,
    `${name} service account`,
    `${name} agent`,
    `${name}: ${'a1'.repeat(10)}`,
    `~/.${name.toLowerCase()}/agent.sock`,
    `https://team.${name.toLowerCase()}.com/`,
    `${site}/open/i?v=abc`,
    `${name.toLowerCase()}://open`,
    ['op', 'read x'].join(' '),
    ['OP', 'SERVICE_ACCOUNT_TOKEN'].join('_'),
    ['op:', '', 'Work', 'x'].join('/'),
    ['key', 'chain'].join(''),
    // One harmless mention must not hide a later one.
    `I use ${name}.\n\n${'Filler text. '.repeat(20)}\n\n${name} vault`,
  ]) {
    assert.ok((await scan(text)).includes('private:credential-store'), text)
  }
})

test('image cleaning drops metadata and trailing data, and refuses what it cannot clean', () => {
  const dirty = Buffer.concat([
    jpeg(
      orientation(1),
      segment(0xe1, 'http://ns.adobe.com/xap/1.0/\0<x/>'),
      segment(0xed, 'IPTC'),
    ),
    Buffer.from('second picture'),
  ])
  assert.deepEqual(stripImageMetadata('a.jpg', dirty), jpeg())
  assert.throws(() => stripImageMetadata('a.jpg', jpeg(orientation(6))), /orientation/)
  assert.throws(() => stripImageMetadata('a.jpg', dirty.subarray(0, 40)))
  assert.throws(() => stripImageMetadata('a.webp', dirty), /No metadata stripper/)
})

test('photos at or below the width limit keep their pixels', async () => {
  for (const width of [800, MAX_PHOTO_WIDTH]) {
    const photo = jpegOf(width, orientation(1))
    assert.deepEqual(await prepareImage('a.jpg', photo), jpegOf(width))
  }
})

const darwin = process.platform === 'darwin'
test('wide photos are resized once, the same way each time, without metadata', {
  skip: darwin ? false : 'the export resizes with macOS sips',
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'garden-photo-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const bytes = Buffer.alloc(body.length + 8)
    bytes.writeUInt32BE(data.length, 0)
    body.copy(bytes, 4)
    bytes.writeUInt32BE(crc32(body), body.length + 4)
    return bytes
  }
  // A 2000 x 1000 grey PNG, which sips turns into a real JPEG.
  const header = Buffer.from([0, 0, 0x07, 0xd0, 0, 0, 0x03, 0xe8, 8, 0, 0, 0, 0])
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(2001 * 1000))),
    chunk('IEND', Buffer.alloc(0)),
  ])
  await writeFile(join(root, 'a.png'), png)
  execFileSync('/usr/bin/sips', [
    ...['-s', 'format', 'jpeg', join(root, 'a.png'), '--out', join(root, 'a.jpg')],
  ])
  const photo = await readFile(join(root, 'a.jpg'))
  const resized = await prepareImage('a.jpg', photo)
  assert.deepEqual(stripImageMetadata('a.jpg', resized), resized)
  assert.deepEqual(await prepareImage('a.jpg', photo), resized)
  assert.deepEqual(await prepareImage('a.jpg', resized), resized)
  await writeFile(join(root, 'b.jpg'), resized)
  const size = execFileSync('/usr/bin/sips', [
    ...['-g', 'pixelWidth', '-g', 'pixelHeight', join(root, 'b.jpg')],
  ]).toString()
  assert.match(size, /pixelWidth: 1600\s+pixelHeight: 800/)
})

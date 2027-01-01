import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import { type Context, createToken, type Env } from '../functions/_newsletter.ts'
import { onRequest as confirm } from '../functions/api/confirm.ts'
import { onRequest as subscribe } from '../functions/api/subscribe.ts'
import { CONFIRMED_PAGE, LINK_FAILED_PAGE, TURNSTILE_ACTION } from '../src/newsletter.ts'
import { renderShortcodes } from '../src/render/compiler/render/markdown.ts'
import { GARDEN_ENHANCEMENTS_SCRIPT } from '../src/render/compiler/render/scripts.ts'

const EMAIL = 'reader@example.com'
const SEGMENT = 'segment-1'
const SIGNING = 'test signing value'
const ENV: Required<Env> = {
  RESEND_API_KEY: 'test',
  TURNSTILE_SECRET_KEY: 'test',
  RESEND_AUDIENCE_ID: SEGMENT,
  NEWSLETTER_SIGNING_SECRET: SIGNING,
  NEWSLETTER_FROM: 'News <news@example.com>',
}
const HOUR = 60 * 60 * 1000

interface Call {
  method: string
  url: string
  body: Record<string, unknown>
  headers: Headers
}
interface Contact {
  unsubscribed: boolean
  segments: string[]
}

/** Replace fetch with Turnstile and Resend doubles, and record each call and each log line. */
function providers(
  t: TestContext,
  options: { turnstile?: object | Error; contact?: Contact; resend?: number | Error } = {},
) {
  const calls: Call[] = []
  const logs: string[] = []
  let contact = options.contact
  t.mock.method(console, 'warn', (...line: unknown[]) => logs.push(line.join(' ')))
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = decodeURIComponent(input)
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(String(init.body)) : {}
    calls.push({ method, url, body, headers: new Headers(init.headers) })
    if (url.startsWith('https://challenges.cloudflare.com/')) {
      if (options.turnstile instanceof Error) throw options.turnstile
      const passed = { success: true, hostname: 'overment.ai', action: TURNSTILE_ACTION }
      return Response.json({ ...passed, ...options.turnstile })
    }
    assert.ok(url.startsWith('https://api.resend.com/'), url)
    if (options.resend instanceof Error) throw options.resend
    if (options.resend) return Response.json({ message: EMAIL }, { status: options.resend })
    if (method === 'GET' && url.includes('/segments')) {
      return Response.json({ data: contact?.segments.map((id) => ({ id })) })
    }
    if (method === 'GET') {
      return contact
        ? Response.json({ email: EMAIL, unsubscribed: contact.unsubscribed })
        : Response.json({ message: EMAIL }, { status: 404 })
    }
    if (url.endsWith('/contacts'))
      contact = { unsubscribed: body.unsubscribed, segments: [SEGMENT] }
    else if (url.includes('/segments/')) contact?.segments.push(SEGMENT)
    else if (method === 'PATCH' && contact) contact.unsubscribed = body.unsubscribed
    return Response.json({ id: 'x' })
  })
  return {
    calls,
    logs,
    contact: () => contact,
    writes: () => calls.filter((call) => call.method !== 'GET' && call.url.includes('/contacts')),
    emails: () => calls.filter((call) => call.url.endsWith('/emails')),
  }
}

/** Call an endpoint and wait for the work it leaves running after the response. */
async function run(
  endpoint: (context: Context) => Promise<Response>,
  request: Request,
  env: Env = ENV,
) {
  const work: Promise<unknown>[] = []
  const response = await endpoint({ request, env, waitUntil: (promise) => work.push(promise) })
  await Promise.all(work)
  return response
}

function signup(body: unknown = {}, headers: Record<string, string> = {}, method = 'POST') {
  const fields = { email: EMAIL, turnstileToken: 'token', ...(body as object) }
  return new Request('https://overment.ai/api/subscribe', {
    method,
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://overment.ai',
      'CF-Connecting-IP': '203.0.113.7',
      ...headers,
    },
    body:
      method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(fields)) : undefined,
  })
}

const open = (token: string, method = 'GET') =>
  new Request(`https://overment.ai/api/confirm?token=${token}`, { method })

const PENDING = { status: 'pending', message: 'Check your inbox to confirm.' }

test('subscribe answers other methods with 405', async (t) => {
  const p = providers(t)
  for (const method of ['GET', 'PUT', 'OPTIONS']) {
    const response = await run(subscribe, signup({}, {}, method))
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('Content-Type'), 'application/json')
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
  }
  assert.equal(p.calls.length, 0)
})

test('subscribe rejects invalid input before it calls a provider', async (t) => {
  const p = providers(t)
  const streamed = new Request('https://overment.ai/api/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://overment.ai' },
    // No Content-Length: only the bytes that arrive show that the body is too large.
    body: new Blob([JSON.stringify({ email: EMAIL, turnstileToken: 'x'.repeat(2048) })]).stream(),
    duplex: 'half',
  } as RequestInit)
  const cases: [name: string, request: Request][] = [
    ['no address', signup({ email: undefined })],
    ['not a string', signup({ email: [EMAIL] })],
    ['no domain', signup({ email: 'reader' })],
    ['no top-level domain', signup({ email: 'reader@example' })],
    ['two addresses', signup({ email: `${EMAIL},other@example.com` })],
    ['display name', signup({ email: `Reader <${EMAIL}>` })],
    ['header injection', signup({ email: `${EMAIL}\nbcc: other@example.com` })],
    ['long address', signup({ email: `reader@${'a.'.repeat(130)}example.com` })],
    ['not JSON', signup('email=reader@example.com')],
    ['JSON null', signup('null')],
    ['empty body', signup('')],
    ['declared size', signup({}, { 'Content-Length': '2049' })],
    ['actual size', streamed],
    ['form content type', signup({}, { 'Content-Type': 'application/x-www-form-urlencoded' })],
    ['text content type', signup({}, { 'Content-Type': 'text/plain' })],
  ]
  for (const [name, request] of cases) {
    const response = await run(subscribe, request)
    assert.equal(response.status, 400, name)
    assert.equal((await response.json()).status, 'invalid', name)
  }
  assert.equal(p.calls.length, 0)
})

test('subscribe rejects missing and foreign origins', async (t) => {
  const p = providers(t)
  for (const origin of ['', 'null', 'http://overment.ai', 'https://overment.ai.example.com']) {
    const response = await run(subscribe, signup({}, { Origin: origin }))
    assert.equal(response.status, 403, origin)
  }
  assert.equal(p.calls.length, 0)
  const response = await run(subscribe, signup({}, { Origin: 'https://www.overment.ai' }))
  assert.equal(response.status, 200)
})

test('subscribe stops when the bot check does not pass', async (t) => {
  const cases: [name: string, turnstile: object | Error][] = [
    ['failed', { success: false, 'error-codes': ['invalid-input-response'] }],
    ['truthy success', { success: 'true' }],
    ['other action', { action: 'login' }],
    ['no action', { action: undefined }],
    ['other hostname', { hostname: 'example.com' }],
    ['no hostname', { hostname: undefined }],
    ['unavailable', new Error('offline')],
  ]
  const answers = new Set<string>()
  for (const [name, turnstile] of cases) {
    const p = providers(t, { turnstile })
    const response = await run(subscribe, signup())
    assert.equal(response.status, 403, name)
    answers.add(await response.text())
    assert.equal(p.calls.length, 1, name)
    t.mock.restoreAll()
  }
  const p = providers(t)
  for (const turnstileToken of [undefined, '', 7]) {
    const response = await run(subscribe, signup({ turnstileToken }))
    assert.equal(response.status, 403)
    answers.add(await response.text())
  }
  assert.equal(p.calls.length, 0)
  assert.equal(answers.size, 1)
})

test('subscribe gives every address the same answer and never changes a contact', async (t) => {
  const cases: [name: string, options: Parameters<typeof providers>[1], emails: number][] = [
    ['new', {}, 1],
    ['subscribed', { contact: { unsubscribed: false, segments: [SEGMENT] } }, 0],
    ['unsubscribed', { contact: { unsubscribed: true, segments: [SEGMENT] } }, 1],
    ['only in another segment', { contact: { unsubscribed: false, segments: ['other'] } }, 1],
    ['provider error', { resend: 500 }, 0],
    ['provider limit', { resend: 429 }, 0],
    ['provider offline', { resend: new Error(`offline ${EMAIL}`) }, 0],
  ]
  for (const [name, options, emails] of cases) {
    const p = providers(t, options)
    const response = await run(subscribe, signup({ email: ` ${EMAIL.toUpperCase()} ` }))
    assert.equal(response.status, 200, name)
    assert.deepEqual(await response.json(), PENDING, name)
    assert.deepEqual(
      [...response.headers],
      [
        ['cache-control', 'no-store'],
        ['content-type', 'application/json'],
      ],
    )
    assert.equal(p.emails().length, emails, name)
    assert.equal(p.writes().length, 0, name)
    assert.doesNotMatch(p.logs.join('\n'), /reader|example\.com/i, name)
    t.mock.restoreAll()
  }
})

test('subscribe answers before the provider does', async (t) => {
  providers(t)
  const work: Promise<unknown>[] = []
  let done = false
  const response = await subscribe({
    request: signup(),
    env: ENV,
    waitUntil: (promise) => work.push(promise.then(() => (done = true))),
  })
  assert.equal(response.status, 200)
  assert.equal(done, false)
  await Promise.all(work)
})

test('subscribe sends the visitor data and one email per hour', async (t) => {
  const p = providers(t)
  await run(subscribe, signup())
  await run(subscribe, signup())
  assert.deepEqual(p.calls[0].body, { secret: 'test', response: 'token', remoteip: '203.0.113.7' })
  const [first, second] = p.emails()
  assert.deepEqual(first.body.to, [EMAIL])
  assert.equal(first.body.from, ENV.NEWSLETTER_FROM)
  assert.match(
    String(first.body.text),
    /https:\/\/overment\.ai\/api\/confirm\?token=[\w-]+\.[\w-]+\n/,
  )
  assert.ok(first.headers.get('User-Agent'))
  const key = first.headers.get('Idempotency-Key')
  assert.ok(key)
  assert.equal(second.headers.get('Idempotency-Key'), key)
})

test('endpoints call no provider when a setting is missing', async (t) => {
  const p = providers(t)
  for (const name of Object.keys(ENV)) {
    const response = await run(subscribe, signup(), { ...ENV, [name]: '' })
    assert.equal(response.status, 503, name)
    assert.equal((await response.json()).status, 'error', name)
  }
  const token = await createToken(SIGNING, EMAIL, false)
  for (const name of ['RESEND_API_KEY', 'RESEND_AUDIENCE_ID', 'NEWSLETTER_SIGNING_SECRET']) {
    const response = await run(confirm, open(token), { ...ENV, [name]: undefined })
    assert.equal(response.headers.get('Location'), `/${LINK_FAILED_PAGE}`, name)
  }
  assert.equal(p.calls.length, 0)
})

test('the emailed link subscribes the contact, and opening it twice is harmless', async (t) => {
  const cases: [name: string, contact: Contact | undefined, writes: string[]][] = [
    ['new', undefined, ['POST /contacts']],
    ['unsubscribed', { unsubscribed: true, segments: [SEGMENT] }, [`PATCH /contacts/${EMAIL}`]],
    [
      'unsubscribed in another segment',
      { unsubscribed: true, segments: ['other'] },
      [`POST /contacts/${EMAIL}/segments/${SEGMENT}`, `PATCH /contacts/${EMAIL}`],
    ],
    [
      'only in another segment',
      { unsubscribed: false, segments: ['other'] },
      [`POST /contacts/${EMAIL}/segments/${SEGMENT}`],
    ],
  ]
  for (const [name, contact, writes] of cases) {
    const p = providers(t, { contact })
    await run(subscribe, signup())
    const link = String(p.emails()[0].body.text).match(/https:\S+/)?.[0] ?? ''
    for (let times = 0; times < 2; times += 1) {
      const response = await run(confirm, new Request(link))
      assert.equal(response.status, 302, name)
      assert.equal(response.headers.get('Location'), `/${CONFIRMED_PAGE}`, name)
      assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer')
      assert.equal(response.headers.get('Cache-Control'), 'no-store')
    }
    assert.deepEqual(
      p.writes().map((call) => `${call.method} ${call.url.slice('https://api.resend.com'.length)}`),
      writes,
      name,
    )
    assert.equal(p.contact()?.unsubscribed, false, name)
    assert.ok(p.contact()?.segments.includes(SEGMENT), name)
    t.mock.restoreAll()
  }
})

test('confirm refuses altered, foreign, and expired tokens without a provider call', async (t) => {
  const p = providers(t)
  const token = await createToken(SIGNING, EMAIL, false)
  const [payload, signature] = token.split('.')
  const forged = btoa(JSON.stringify({ email: 'x@example.com', expires: Date.now() + HOUR }))
  const cases: [name: string, token: string][] = [
    ['empty', ''],
    ['no signature', payload],
    ['empty signature', `${payload}.`],
    ['other content', `${forged.replaceAll('=', '')}.${signature}`],
    ['altered signature', `${payload}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`],
    ['short signature', `${payload}.${signature.slice(0, -4)}`],
    ['extra part', `${token}.x`],
    ['not base64', '%25%25.%25%25'],
    ['oversized', `${'a'.repeat(5000)}.${signature}`],
    ['other secret', await createToken('another value', EMAIL, false)],
    ['expired', await createToken(SIGNING, EMAIL, false, Date.now() - 48 * HOUR - 1)],
  ]
  for (const [name, value] of cases) {
    const response = await run(confirm, open(value))
    assert.equal(response.status, 302, name)
    assert.equal(response.headers.get('Location'), `/${LINK_FAILED_PAGE}`, name)
  }
  assert.equal(p.calls.length, 0)
  const late = await createToken(SIGNING, EMAIL, false, Date.now() - 47 * HOUR)
  const response = await run(confirm, open(late))
  assert.equal(response.headers.get('Location'), `/${CONFIRMED_PAGE}`)
})

test('confirm does not use an older link to undo a later unsubscribe', async (t) => {
  const p = providers(t, { contact: { unsubscribed: true, segments: [SEGMENT] } })
  const response = await run(confirm, open(await createToken(SIGNING, EMAIL, false)))
  assert.equal(response.headers.get('Location'), `/${LINK_FAILED_PAGE}`)
  assert.equal(p.writes().length, 0)
})

test('confirm reports a provider failure, and only GET has an effect', async (t) => {
  const p = providers(t, { resend: 500 })
  const token = await createToken(SIGNING, EMAIL, false)
  const head = await run(confirm, open(token, 'HEAD'))
  assert.equal(head.status, 405)
  assert.equal(p.calls.length, 0)
  const response = await run(confirm, open(token))
  assert.equal(response.headers.get('Location'), `/${LINK_FAILED_PAGE}`)
  assert.doesNotMatch(p.logs.join('\n'), /reader|example\.com/i)
})

test('the page script parses, and posts to this site only', () => {
  assert.doesNotThrow(() => new Function(GARDEN_ENHANCEMENTS_SCRIPT))
  assert.match(GARDEN_ENHANCEMENTS_SCRIPT, /DEFAULT_ENDPOINT = '\/api\/subscribe'/)
  const hosts = GARDEN_ENHANCEMENTS_SCRIPT.match(/https?:\/\/[^/'"]+/g)
  assert.deepEqual([...new Set(hosts)], ['https://challenges.cloudflare.com'])
  assert.match(renderShortcodes('<NewsletterForm />'), /data-newsletter-turnstile/)
})

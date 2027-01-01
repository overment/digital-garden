import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import {
  type Context,
  createToken,
  type Env,
  PROVIDER_TIMEOUT_MS,
} from '../functions/_newsletter.ts'
import { onRequest as confirm } from '../functions/api/confirm.ts'
import { onRequest as subscribe } from '../functions/api/subscribe.ts'
import { CONFIRMED_PAGE, LINK_FAILED_PAGE, TURNSTILE_ACTION } from '../src/newsletter.ts'
import { renderShortcodes } from '../src/render/compiler/render/markdown.ts'
import { GARDEN_ENHANCEMENTS_SCRIPT } from '../src/render/compiler/render/scripts.ts'

const EMAIL = 'reader@example.com'
const SEGMENT = 'segment-1'
const SIGNING = 'test signing value'.padEnd(32, '.')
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
  options: {
    turnstile?: object | Error
    turnstileStatus?: number
    contact?: Contact
    resend?: number | Error
  } = {},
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
      return Response.json(
        { ...passed, ...options.turnstile },
        { status: options.turnstileStatus ?? 200 },
      )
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

/** Send the form of the confirmation page. */
const press = (
  token: string,
  headers: Record<string, string> = {},
  body: BodyInit = new URLSearchParams({ token }).toString(),
  query = '',
) =>
  new Request(`https://overment.ai/api/confirm${query}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: 'https://overment.ai',
      ...headers,
    },
    body,
    duplex: 'half',
  } as RequestInit)

const PENDING = { status: 'pending', message: 'Check your inbox to confirm.' }

test('endpoints answer nothing but 404 outside the two site hostnames', async (t) => {
  const p = providers(t)
  const token = await createToken(SIGNING, EMAIL, false)
  const hosts = [
    'digital-garden-cab.pages.dev',
    'preview.digital-garden-cab.pages.dev',
    'overment.ai.pages.dev',
    'overment.ai.example.com',
    'xoverment.ai',
    'x.overment.ai',
    'www.www.overment.ai',
    'overment.ai.',
    'overment.com',
    'localhost:8788',
  ]
  const forwarded = { 'X-Forwarded-Host': 'overment.ai', Forwarded: 'host=overment.ai' }
  for (const host of hosts) {
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const url = (path: string) => `https://${host}/api/${path}`
      const requests: [typeof confirm, Request][] = [
        [subscribe, new Request(url('subscribe'), signup({}, forwarded, method))],
        [
          confirm,
          method === 'POST'
            ? new Request(url('confirm'), press(token, forwarded))
            : new Request(url(`confirm?token=${token}`), { method, headers: forwarded }),
        ],
      ]
      for (const [endpoint, request] of requests) {
        const response = await run(endpoint, request)
        assert.equal(response.status, 404, `${method} ${request.url}`)
        assert.deepEqual(await response.json(), { status: 'error', message: 'Not found.' })
      }
    }
  }
  assert.equal(p.calls.length, 0)
  assert.equal(p.logs.length, 0)
  const www = 'https://www.overment.ai/api'
  assert.equal((await run(confirm, new Request(`${www}/confirm?token=${token}`))).status, 200)
  assert.equal((await run(confirm, new Request(`${www}/confirm`, press(token)))).status, 303)
  assert.equal((await run(subscribe, new Request(`${www}/subscribe`, signup()))).status, 200)
})

test('the slowest signup and confirmation stay far below the 30 second limit', async (t) => {
  const contact = { unsubscribed: true, segments: ['other'] }
  const p = providers(t, { contact })
  const timeouts: number[] = []
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    timeouts.push(ms)
    return new AbortController().signal
  })
  const token = await createToken(SIGNING, EMAIL, true)
  for (const [endpoint, request] of [
    [subscribe, signup()],
    [confirm, press(token)],
  ] as const) {
    timeouts.length = p.calls.length = 0
    await run(endpoint, request)
    assert.equal(p.calls.length, 4)
    assert.deepEqual(timeouts, Array(4).fill(PROVIDER_TIMEOUT_MS))
    assert.ok(4 * PROVIDER_TIMEOUT_MS <= 16_000)
  }
})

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
    body: new Blob([JSON.stringify({ email: EMAIL, turnstileToken: 'x'.repeat(4096) })]).stream(),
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
    ['declared size', signup({}, { 'Content-Length': '4097' })],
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

test('subscribe accepts the longest bot-check token with a long address, up to 4 KB', async (t) => {
  const p = providers(t)
  const email = `${'r'.repeat(64)}@${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(57)}.com`
  assert.equal(email.length, 254)
  const turnstileToken = 'x'.repeat(2048)
  const body = JSON.stringify({ email, turnstileToken })
  const response = await run(subscribe, signup(body))
  assert.equal(response.status, 200)
  assert.equal(p.calls[0].body.response, turnstileToken)
  assert.deepEqual(p.emails()[0].body.to, [email])
  // Trailing spaces are valid JSON, so only the size decides.
  assert.equal((await run(subscribe, signup(body.padEnd(4096)))).status, 200)
  assert.equal((await run(subscribe, signup(body.padEnd(4097)))).status, 400)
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
  // A body that claims success does not count when the request itself failed.
  for (const turnstileStatus of [400, 429, 500, 503]) {
    const p = providers(t, { turnstileStatus })
    const response = await run(subscribe, signup())
    assert.equal(response.status, 403, String(turnstileStatus))
    answers.add(await response.text())
    assert.equal(p.calls.length, 1)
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
    const response = await run(confirm, press(token), { ...ENV, [name]: undefined })
    assert.equal(response.status, 303, name)
    assert.equal(response.headers.get('Location'), `/${LINK_FAILED_PAGE}`, name)
  }
  assert.equal(p.calls.length, 0)
})

test('endpoints need a signing secret of at least 32 bytes', async (t) => {
  const p = providers(t)
  // The limit counts bytes: 'é' has two.
  const cases: [secret: string, accepted: boolean][] = [
    ['x'.repeat(31), false],
    [`${'é'.repeat(15)}x`, false],
    ['x'.repeat(32), true],
    ['é'.repeat(16), true],
  ]
  for (const [secret, accepted] of cases) {
    const env = { ...ENV, NEWSLETTER_SIGNING_SECRET: secret }
    const token = await createToken(secret, EMAIL, false)
    p.calls.length = 0
    assert.equal((await run(subscribe, signup(), env)).status, accepted ? 200 : 503)
    const response = await run(confirm, press(token), env)
    const page = accepted ? CONFIRMED_PAGE : LINK_FAILED_PAGE
    assert.equal(response.headers.get('Location'), `/${page}`)
    assert.equal(p.calls.length > 0, accepted)
  }
})

/** Every answer of the confirmation endpoint to a page of this site. */
function assertSecurityHeaders(response: Response) {
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  assert.equal(response.headers.get('Referrer-Policy'), 'strict-origin')
  const policy = response.headers.get('Content-Security-Policy') ?? ''
  for (const rule of ["default-src 'none'", "form-action 'self'", "frame-ancestors 'none'"]) {
    assert.ok(policy.includes(rule), rule)
  }
}

test('opening the link shows the button and subscribes nobody', async (t) => {
  const p = providers(t)
  const token = await createToken(SIGNING, EMAIL, false)
  // The page reads no setting, so it is the same without them.
  for (const env of [ENV, {}]) {
    const response = await run(confirm, open(token), env)
    assert.equal(response.status, 200)
    const html = await response.text()
    assert.match(html, /<form method="post" action="\/api\/confirm">/)
    assert.match(html, /<button type="submit"[^>]*>Confirm subscription<\/button>/)
    assert.ok(html.includes(`<input type="hidden" name="token" value="${token}">`))
    assert.doesNotMatch(html, /reader|example\.com|<script|https?:|src=|<link/i)
    assert.equal(response.headers.get('Content-Type'), 'text/html; charset=utf-8')
    assertSecurityHeaders(response)
    assert.equal(response.headers.get('X-Robots-Tag'), 'noindex')
    assert.equal(response.headers.get('X-Frame-Options'), 'DENY')
    const head = await run(confirm, open(token, 'HEAD'), env)
    assert.equal(head.status, 200)
    assert.equal(await head.text(), '')
    assert.deepEqual([...head.headers], [...response.headers])
  }
  for (const value of ['', 'x', 'a.b.c', `${'a'.repeat(1024)}.b`, '%22%3E%3Cscript%3E.x']) {
    for (const method of ['GET', 'HEAD']) {
      const response = await run(confirm, open(value, method))
      assert.equal(response.headers.get('Location'), `/${LINK_FAILED_PAGE}`, value)
      assertSecurityHeaders(response)
      assert.equal(await response.text(), '')
    }
  }
  assert.equal(p.calls.length, 0)
})

test('confirm rejects forms from other sites, and other methods', async (t) => {
  const p = providers(t)
  const token = await createToken(SIGNING, EMAIL, false)
  const missing = press(token)
  missing.headers.delete('Origin')
  const foreign = ['null', 'https://example.com', 'http://overment.ai', 'https://x.overment.ai']
  for (const request of [missing, ...foreign.map((Origin) => press(token, { Origin }))]) {
    const response = await run(confirm, request)
    assert.equal(response.status, 403, request.headers.get('Origin') ?? 'missing')
    assertSecurityHeaders(response)
  }
  for (const method of ['PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const response = await run(confirm, open(token, method))
    assert.equal(response.status, 405, method)
    assert.equal(response.headers.get('Allow'), 'GET, HEAD, POST')
  }
  assert.equal(p.calls.length, 0)
  const www = await run(confirm, press(token, { Origin: 'https://www.overment.ai' }))
  assert.equal(www.headers.get('Location'), `/${CONFIRMED_PAGE}`)
})

test('confirm takes the token only from a small form body', async (t) => {
  const p = providers(t)
  const token = await createToken(SIGNING, EMAIL, false)
  const query = `?token=${token}`
  const large = `token=${token}&x=${'x'.repeat(2048)}`
  const multipart = new FormData()
  multipart.set('token', token)
  const cases: [name: string, request: Request][] = [
    ['only in the URL', press(token, {}, '', query)],
    ['URL and invalid body', press(token, {}, 'token=a.b', query)],
    ['JSON', press(token, { 'Content-Type': 'application/json' }, JSON.stringify({ token }))],
    ['text', press(token, { 'Content-Type': 'text/plain' })],
    ['multipart', press(token, { 'Content-Type': 'multipart/form-data' }, multipart)],
    ['declared size', press(token, { 'Content-Length': '2049' })],
    ['actual size', press(token, {}, new Blob([large]).stream())],
  ]
  for (const [name, request] of cases) {
    const response = await run(confirm, request)
    assert.equal(response.status, 303, name)
    assert.equal(response.headers.get('Location'), `/${LINK_FAILED_PAGE}`, name)
  }
  assert.equal(p.calls.length, 0)
})

test('the button subscribes the contact, and pressing it twice is harmless', async (t) => {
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
    const html = await (await run(confirm, new Request(link))).text()
    assert.equal(p.writes().length, 0, name)
    for (const format of ['text', 'html']) {
      assert.match(String(p.emails()[0].body[format]), /The link works for 24 hours\./)
    }
    const token = html.match(/name="token" value="([^"]+)"/)?.[1] ?? ''
    for (let times = 0; times < 2; times += 1) {
      const response = await run(confirm, press(token))
      assert.equal(response.status, 303, name)
      assert.equal(response.headers.get('Location'), `/${CONFIRMED_PAGE}`, name)
      assertSecurityHeaders(response)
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
    ['not base64', '%%.%%'],
    ['impossible base64', 'a.a'],
    ['oversized', `${'a'.repeat(5000)}.${signature}`],
    ['other secret', await createToken('another value'.padEnd(32, '.'), EMAIL, false)],
    ['expired', await createToken(SIGNING, EMAIL, false, Date.now() - 24 * HOUR - 1)],
  ]
  for (const [name, value] of cases) {
    const response = await run(confirm, press(value))
    assert.equal(response.status, 303, name)
    assert.equal(response.headers.get('Location'), `/${LINK_FAILED_PAGE}`, name)
  }
  assert.equal(p.calls.length, 0)
  const late = await createToken(SIGNING, EMAIL, false, Date.now() - 23 * HOUR)
  const response = await run(confirm, press(late))
  assert.equal(response.headers.get('Location'), `/${CONFIRMED_PAGE}`)
})

test('confirm does not use an older link to undo a later unsubscribe', async (t) => {
  const p = providers(t, { contact: { unsubscribed: true, segments: [SEGMENT] } })
  const response = await run(confirm, press(await createToken(SIGNING, EMAIL, false)))
  assert.equal(response.headers.get('Location'), `/${LINK_FAILED_PAGE}`)
  assert.equal(p.writes().length, 0)
})

test('confirm reports a provider failure without naming the address', async (t) => {
  const p = providers(t, { resend: 500 })
  const token = await createToken(SIGNING, EMAIL, false)
  const response = await run(confirm, press(token))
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

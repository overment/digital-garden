// Shared by the newsletter endpoints. This file exports no request handler, so it is not a route.

export interface Env {
  RESEND_API_KEY?: string
  TURNSTILE_SECRET_KEY?: string
  /** The ID of the Resend segment that receives the newsletter (segments were called audiences). */
  RESEND_AUDIENCE_ID?: string
  NEWSLETTER_SIGNING_SECRET?: string
  NEWSLETTER_FROM?: string
}

export interface Context {
  request: Request
  env: Env
  waitUntil(promise: Promise<unknown>): void
}

/** HMAC-SHA256 needs a key of at least its output size. */
const MIN_SIGNING_SECRET_BYTES = 32

/** The named settings, or null when any of them is missing or the signing secret is too short. */
export function requireEnv<K extends keyof Env>(env: Env, names: K[]): Record<K, string> | null {
  const secret = new TextEncoder().encode(env.NEWSLETTER_SIGNING_SECRET)
  if (secret.length < MIN_SIGNING_SECRET_BYTES) return null
  return names.every((name) => env[name]) ? (env as Record<K, string>) : null
}

/** Log a category and an HTTP status only, never an address or a provider's response. */
export function log(category: string, status?: number): void {
  console.warn(`newsletter: ${category}${status ? ` ${status}` : ''}`)
}

export function json(status: number, body: { status: string; message: string }, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  })
}

export const methodNotAllowed = (allow: string) =>
  json(405, { status: 'error', message: 'Method not allowed.' }, { Allow: allow })

export const notFound = () => json(404, { status: 'error', message: 'Not found.' })

// --- Requests ---

export const HOSTNAMES = ['overment.ai', 'www.overment.ai']

/**
 * Whether the request came in through the site's own domain. The pages.dev addresses run the same
 * code outside the firewall rules, and a script can send any Origin there, so every endpoint
 * checks this first. It uses the request URL, never a forwarded header.
 */
export const isOnSite = (request: Request) => HOSTNAMES.includes(new URL(request.url).hostname)

/** Whether a page of this site sent the request. A missing or `null` origin does not count. */
export function hasSiteOrigin(request: Request): boolean {
  const origin = request.headers.get('Origin')
  return HOSTNAMES.some((hostname) => origin === `https://${hostname}`)
}

/**
 * The body text, or null when it is missing, too large, or has another content type.
 * It never buffers more than the limit.
 */
export async function readBody(
  request: Request,
  contentType: string,
  maxBytes: number,
): Promise<string | null> {
  const type = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()
  if (type !== contentType || !request.body) return null
  if (Number(request.headers.get('Content-Length')) > maxBytes) return null
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  for await (const chunk of request.body) {
    size += chunk.byteLength
    if (size > maxBytes) return null
    chunks.push(chunk)
  }
  return new Blob(chunks).text()
}

// --- Signed confirmation tokens: base64url(payload).base64url(HMAC-SHA256) ---

const TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000
const MAX_TOKEN_LENGTH = 1024

export interface Confirmation {
  email: string
  expires: number
  /** The contact was already unsubscribed when this link was requested, so it may subscribe again. */
  resubscribe: boolean
}

const toBase64Url = (binary: string) =>
  btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
const fromBase64Url = (text: string) => atob(text.replaceAll('-', '+').replaceAll('_', '/'))

const signingKey = (secret: string) =>
  crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )

/** The purpose is part of the signed text, so a signature for one use is invalid for another. */
const signedText = (purpose: string, text: string) =>
  new TextEncoder().encode(`newsletter-${purpose}:${text}`)

export async function sign(secret: string, purpose: string, text: string): Promise<string> {
  const key = await signingKey(secret)
  const signature = await crypto.subtle.sign('HMAC', key, signedText(purpose, text))
  return toBase64Url(String.fromCharCode(...new Uint8Array(signature)))
}

export async function createToken(
  secret: string,
  email: string,
  resubscribe: boolean,
  now = Date.now(),
): Promise<string> {
  const confirmation: Confirmation = { email, expires: now + TOKEN_LIFETIME_MS, resubscribe }
  const payload = toBase64Url(JSON.stringify(confirmation))
  return `${payload}.${await sign(secret, 'confirm', payload)}`
}

/** Whether the text has the shape of a token. This says nothing about its signature or expiry. */
export const looksLikeToken = (text: string) =>
  text.length <= MAX_TOKEN_LENGTH && /^[\w-]+\.[\w-]+$/.test(text)

/** The signed content, or null when the token is malformed, altered, or expired. */
export async function readToken(secret: string, token: string): Promise<Confirmation | null> {
  if (!looksLikeToken(token)) return null
  const [payload, signature] = token.split('.')
  try {
    const bytes = Uint8Array.from(fromBase64Url(signature), (char) => char.charCodeAt(0))
    const key = await signingKey(secret)
    // Web Crypto compares the signatures in constant time.
    if (!(await crypto.subtle.verify('HMAC', key, bytes, signedText('confirm', payload)))) {
      return null
    }
    const confirmation = JSON.parse(fromBase64Url(payload)) as Confirmation
    return confirmation.expires > Date.now() ? confirmation : null
  } catch {
    return null
  }
}

// --- Providers ---

/**
 * For each provider call, including its body. The calls run one after another: at most four in a
 * confirmation, and one bot check plus three in a signup. That is 16 seconds, and background work
 * may take 30.
 */
export const PROVIDER_TIMEOUT_MS = 4000

/** Call the Resend API. A network failure or a timeout is reported as status 504. */
export async function resend(
  apiKey: string,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  body?: object,
  headers = {},
): Promise<Response> {
  try {
    return await fetch(`https://api.resend.com${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        // Resend rejects requests without a User-Agent, and Workers do not add one.
        'User-Agent': 'newsletter-signup/1.0',
        ...headers,
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    })
  } catch {
    return new Response(null, { status: 504 })
  }
}

export const contactPath = (email: string) => `/contacts/${encodeURIComponent(email)}`

export interface Contact {
  unsubscribed: boolean
  inSegment: boolean
}

/** The contact's state, null when there is no such contact, or 'failed' when it is unknown. */
export async function findContact(
  apiKey: string,
  segmentId: string,
  email: string,
): Promise<Contact | null | 'failed'> {
  const found = await resend(apiKey, 'GET', contactPath(email))
  if (found.status === 404) return null
  const segments = found.ok
    ? await resend(apiKey, 'GET', `${contactPath(email)}/segments?limit=100`)
    : found
  if (!segments.ok) {
    log('contact lookup failed', segments.status)
    return 'failed'
  }
  const { unsubscribed } = (await found.json()) as { unsubscribed: boolean }
  const { data } = (await segments.json()) as { data: { id: string }[] }
  return { unsubscribed, inSegment: data.some((segment) => segment.id === segmentId) }
}

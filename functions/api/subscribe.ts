import { TURNSTILE_ACTION } from '../../src/newsletter.ts'
import {
  type Context,
  createToken,
  type Env,
  findContact,
  json,
  log,
  methodNotAllowed,
  requireEnv,
  resend,
  sign,
} from '../_newsletter.ts'

const SITE = 'https://overment.ai'
const HOSTNAMES = ['overment.ai', 'www.overment.ai']
const MAX_BODY_BYTES = 2048
const MAX_EMAIL_LENGTH = 254
const EMAIL =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/

const invalid = () =>
  json(400, {
    status: 'invalid',
    message: "That email doesn't look right. Check it and try again.",
  })
const rejected = () =>
  json(403, { status: 'rejected', message: "The bot check didn't pass. Mind trying again?" })
const unavailable = () =>
  json(503, { status: 'error', message: "Signup isn't available right now. Try again later." })
/** The same answer for every address, so it does not reveal who is subscribed. */
const pending = () => json(200, { status: 'pending', message: 'Check your inbox to confirm.' })

export async function onRequest({ request, env, waitUntil }: Context): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST')
  // This stops other sites in a browser. Turnstile is the control for everything else.
  const origin = request.headers.get('Origin')
  if (!HOSTNAMES.some((hostname) => origin === `https://${hostname}`)) return rejected()

  const input = await readInput(request)
  if (!input) return invalid()
  const settings = requireEnv(env, [
    'RESEND_API_KEY',
    'TURNSTILE_SECRET_KEY',
    'RESEND_AUDIENCE_ID',
    'NEWSLETTER_SIGNING_SECRET',
    'NEWSLETTER_FROM',
  ])
  if (!settings) {
    log('a required setting is missing')
    return unavailable()
  }
  const ip = request.headers.get('CF-Connecting-IP')
  if (!(await passesTurnstile(settings.TURNSTILE_SECRET_KEY, input.turnstileToken, ip))) {
    return rejected()
  }
  // The work runs after the response, so neither its result nor its duration is visible outside.
  waitUntil(sendConfirmation(settings, input.email).catch(() => log('signup failed')))
  return pending()
}

async function readInput(request: Request) {
  const type = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()
  if (type !== 'application/json') return null
  try {
    const body = JSON.parse((await readBody(request)) ?? 'null')
    if (typeof body?.email !== 'string') return null
    const email = body.email.trim().toLowerCase()
    if (email.length > MAX_EMAIL_LENGTH || !EMAIL.test(email)) return null
    return { email, turnstileToken: body.turnstileToken as unknown }
  } catch {
    return null
  }
}

/** The body text, or null when it is missing or too large. It never buffers more than the limit. */
async function readBody(request: Request): Promise<string | null> {
  if (Number(request.headers.get('Content-Length')) > MAX_BODY_BYTES || !request.body) return null
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  for await (const chunk of request.body) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) return null
    chunks.push(chunk)
  }
  return new Blob(chunks).text()
}

async function passesTurnstile(secret: string, token: unknown, ip: string | null) {
  if (typeof token !== 'string' || !token) return false
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret, response: token, remoteip: ip ?? undefined }),
      signal: AbortSignal.timeout(8000),
    })
    const result = (await response.json()) as {
      success?: boolean
      hostname?: string
      action?: string
    }
    const passed =
      result.success === true &&
      HOSTNAMES.includes(result.hostname ?? '') &&
      result.action === TURNSTILE_ACTION
    if (!passed) log('bot check rejected', response.status)
    return passed
  } catch {
    log('bot check unavailable')
    return false
  }
}

/** Email a confirmation link. This never changes a contact: only the link does. */
async function sendConfirmation(env: Required<Env>, email: string): Promise<void> {
  const contact = await findContact(env.RESEND_API_KEY, env.RESEND_AUDIENCE_ID, email)
  if (contact === 'failed') return
  if (contact?.inSegment && !contact.unsubscribed) return

  const secret = env.NEWSLETTER_SIGNING_SECRET
  const token = await createToken(secret, email, contact?.unsubscribed === true)
  const link = `${SITE}/api/confirm?token=${token}`
  // One email per address and hour, so the form cannot be used to flood somebody's inbox.
  const hour = Math.floor(Date.now() / 3_600_000)
  const sent = await resend(
    env.RESEND_API_KEY,
    'POST',
    '/emails',
    {
      from: env.NEWSLETTER_FROM,
      to: [email],
      subject: 'Confirm your subscription to The Daily Rabbit Hole',
      text: `Hi,\n\nopen this link to confirm your subscription to The Daily Rabbit Hole:\n\n${link}\n\nThe link works for 48 hours. If you didn't sign up, ignore this email and nothing will happen.\n`,
      html: `<p>Hi,</p><p><a href="${link}">Confirm your subscription to The Daily Rabbit Hole</a></p><p>The link works for 48 hours. If you didn't sign up, ignore this email and nothing will happen.</p>`,
    },
    { 'Idempotency-Key': await sign(secret, 'send', `${hour}:${email}`) },
  )
  // 409 means that this address already got its email in this hour.
  if (!sent.ok && sent.status !== 409) log('confirmation email failed', sent.status)
}

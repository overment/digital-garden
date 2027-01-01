import { TURNSTILE_ACTION } from '../../src/newsletter.ts'
import {
  type Context,
  createToken,
  type Env,
  findContact,
  HOSTNAMES,
  hasSiteOrigin,
  isOnSite,
  json,
  log,
  methodNotAllowed,
  notFound,
  PROVIDER_TIMEOUT_MS,
  readBody,
  requireEnv,
  resend,
  sign,
} from '../_newsletter.ts'

const SITE = 'https://overment.ai'
/** A Turnstile token alone can have 2,048 characters. */
const MAX_BODY_BYTES = 4096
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
  if (!isOnSite(request)) return notFound()
  if (request.method !== 'POST') return methodNotAllowed('POST')
  // This stops other sites in a browser. Turnstile is the control for everything else.
  if (!hasSiteOrigin(request)) return rejected()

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
    log('a required setting is missing or too short')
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
  try {
    const body = JSON.parse((await readBody(request, 'application/json', MAX_BODY_BYTES)) ?? 'null')
    if (typeof body?.email !== 'string') return null
    const email = body.email.trim().toLowerCase()
    if (email.length > MAX_EMAIL_LENGTH || !EMAIL.test(email)) return null
    return { email, turnstileToken: body.turnstileToken as unknown }
  } catch {
    return null
  }
}

async function passesTurnstile(secret: string, token: unknown, ip: string | null) {
  if (typeof token !== 'string' || !token) return false
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret, response: token, remoteip: ip ?? undefined }),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    })
    if (!response.ok) {
      log('bot check unavailable', response.status)
      return false
    }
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
      text: `Hi,\n\nopen this link and press the button to confirm your subscription to The Daily Rabbit Hole:\n\n${link}\n\nThe link works for 24 hours. If you didn't sign up, ignore this email and nothing will happen.\n`,
      html: `<p>Hi,</p><p><a href="${link}">Confirm your subscription to The Daily Rabbit Hole</a></p><p>Press the button on the page that opens. The link works for 24 hours. If you didn't sign up, ignore this email and nothing will happen.</p>`,
    },
    { 'Idempotency-Key': await sign(secret, 'send', `${hour}:${email}`) },
  )
  // 409 means that this address already got its email in this hour.
  if (!sent.ok && sent.status !== 409) log('confirmation email failed', sent.status)
}

import { CONFIRMED_PAGE, LINK_FAILED_PAGE } from '../../src/newsletter.ts'
import { plainPage } from '../../src/plain-page.ts'
import {
  type Confirmation,
  type Context,
  contactPath,
  type Env,
  findContact,
  hasSiteOrigin,
  isOnSite,
  json,
  log,
  looksLikeToken,
  methodNotAllowed,
  notFound,
  readBody,
  readToken,
  requireEnv,
  resend,
} from '../_newsletter.ts'

/** The form sends only the token, which has at most 1,024 characters. */
const MAX_BODY_BYTES = 2048

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  // No referrer contains the token, not even on this site. With `no-referrer`, browsers would
  // send the form with `Origin: null`, and it would be rejected.
  'Referrer-Policy': 'strict-origin',
}

/** The result pages are fixed, and say nothing about the address. */
const redirect = (page: string) =>
  new Response(null, { status: 303, headers: { Location: `/${page}`, ...SECURITY_HEADERS } })

/**
 * Mail scanners open links, so opening one only shows a button. It reads no setting and calls
 * no provider: the token is checked when the form is sent.
 */
function confirmationPage(token: string): Response {
  // This changes nothing in a token, and no other text could break out of the attribute.
  const value = encodeURIComponent(token)
  const html = plainPage(
    'Confirm your subscription',
    'Press the button to get The Daily Rabbit Hole by email.',
    `
<form method="post" action="/api/confirm">
<input type="hidden" name="token" value="${value}">
<button type="submit" style="font:inherit;padding:.5rem 1rem;cursor:pointer">Confirm subscription</button>
</form>`,
  )
  return new Response(html, {
    headers: {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'X-Robots-Tag': 'noindex',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    },
  })
}

export async function onRequest({ request, env }: Context): Promise<Response> {
  if (!isOnSite(request)) return notFound()
  if (request.method === 'GET' || request.method === 'HEAD') {
    const token = new URL(request.url).searchParams.get('token') ?? ''
    const page = looksLikeToken(token) ? confirmationPage(token) : redirect(LINK_FAILED_PAGE)
    return request.method === 'HEAD' ? new Response(null, page) : page
  }
  if (request.method !== 'POST') return methodNotAllowed('GET, HEAD, POST')
  if (!hasSiteOrigin(request)) {
    const message = 'Open the link from the email again.'
    return json(403, { status: 'rejected', message }, SECURITY_HEADERS)
  }
  return redirect((await confirm(request, env)) ? CONFIRMED_PAGE : LINK_FAILED_PAGE)
}

async function confirm(request: Request, env: Env): Promise<boolean> {
  const settings = requireEnv(env, [
    'RESEND_API_KEY',
    'RESEND_AUDIENCE_ID',
    'NEWSLETTER_SIGNING_SECRET',
  ])
  if (!settings) {
    log('a required setting is missing or too short')
    return false
  }
  try {
    // Only the body counts: a token in the URL of a POST is ignored.
    const form = await readBody(request, 'application/x-www-form-urlencoded', MAX_BODY_BYTES)
    const token = new URLSearchParams(form ?? '').get('token') ?? ''
    const confirmation = await readToken(settings.NEWSLETTER_SIGNING_SECRET, token)
    return confirmation !== null && (await subscribe(settings, confirmation))
  } catch {
    log('confirmation failed')
    return false
  }
}

async function subscribe(
  env: Required<Pick<Env, 'RESEND_API_KEY' | 'RESEND_AUDIENCE_ID'>>,
  { email, resubscribe }: Confirmation,
): Promise<boolean> {
  const { RESEND_API_KEY: apiKey, RESEND_AUDIENCE_ID: segmentId } = env
  const contact = await findContact(apiKey, segmentId, email)
  if (contact === 'failed') return false
  // They unsubscribed after asking for this link, so it is no longer consent.
  if (contact?.unsubscribed && !resubscribe) return false

  const write = async (method: 'POST' | 'PATCH', path: string, body?: object) => {
    const response = await resend(apiKey, method, path, body)
    if (!response.ok) log('contact update failed', response.status)
    return response.ok
  }
  if (!contact) {
    return write('POST', '/contacts', {
      email,
      unsubscribed: false,
      segments: [{ id: segmentId }],
    })
  }
  // The segment comes first: if the second call fails, the contact still receives nothing.
  if (!contact.inSegment && !(await write('POST', `${contactPath(email)}/segments/${segmentId}`))) {
    return false
  }
  return !contact.unsubscribed || write('PATCH', contactPath(email), { unsubscribed: false })
}

import { CONFIRMED_PAGE, LINK_FAILED_PAGE } from '../../src/newsletter.ts'
import {
  type Confirmation,
  type Context,
  contactPath,
  type Env,
  findContact,
  log,
  methodNotAllowed,
  readToken,
  requireEnv,
  resend,
} from '../_newsletter.ts'

/** The pages say nothing about the address. The token in this URL must not leak as a referrer. */
const redirect = (page: string) =>
  new Response(null, {
    status: 302,
    headers: {
      Location: `/${page}`,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  })

export async function onRequest({ request, env }: Context): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET')
  const settings = requireEnv(env, [
    'RESEND_API_KEY',
    'RESEND_AUDIENCE_ID',
    'NEWSLETTER_SIGNING_SECRET',
  ])
  if (!settings) {
    log('a required setting is missing')
    return redirect(LINK_FAILED_PAGE)
  }
  const token = new URL(request.url).searchParams.get('token') ?? ''
  const confirmation = await readToken(settings.NEWSLETTER_SIGNING_SECRET, token)
  const confirmed =
    confirmation !== null &&
    (await subscribe(settings, confirmation).catch(() => {
      log('confirmation failed')
      return false
    }))
  return redirect(confirmed ? CONFIRMED_PAGE : LINK_FAILED_PAGE)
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

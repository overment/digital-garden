// Public newsletter settings, shared by the page script, the site build, and the Pages Functions.

/** The public site key of the Turnstile widget. The form stays disabled until it is filled in. */
export const PUBLIC_TURNSTILE_SITE_KEY = 'REPLACE_WITH_TURNSTILE_SITE_KEY'

/** The widget sends this action, and the server accepts no other. */
export const TURNSTILE_ACTION = 'newsletter-subscribe'

/** Static pages that the confirmation link redirects to. */
export const CONFIRMED_PAGE = 'newsletter-confirmed'
export const LINK_FAILED_PAGE = 'newsletter-link-failed'

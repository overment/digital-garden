# Digital garden

The public part of Adam's digital garden at [overment.ai](https://overment.ai): selected notes, and the static site generator that renders them.

`content/` is generated. The notes are written in a private vault, and `release/export.ts` copies only the notes marked `publish: true`. Do not edit `content/` by hand.

[VISION.md](VISION.md) says what the garden is for. [AGENTS.md](AGENTS.md) has the working rules for contributors and coding agents.

## Use

Node 24 or newer is required.

```sh
npm ci
npm run build     # render content/ into dist/, with the Pagefind search index
npm run scan      # check content/, dist/, the code, and the root docs for anything that must stay private
npm run preview   # serve dist/ locally
npm run check     # tests, types, and lint
```

## Release from the vault

```sh
npm run release   # export, scan the snapshot, build, scan again
```

Only the author can run the export. It needs the vault path, given with `--source` or `GARDEN_SOURCE`, or saved in a local file that Git ignores. It also needs macOS, because `sips` resizes the photos.

- **Notes:** `publish` must be the boolean `true`, and `visibility` must be `public` or absent. Private folders are never opened.
- **Frontmatter:** only the fields in `release/rules.ts` are copied.
- **Links:** a link to a note that is not exported becomes plain text.
- **Images:** only images that an exported note uses are copied. JPEG photos wider than 1600 px are resized to 1600 px at quality 82; smaller photos are never enlarged. EXIF, GPS, XMP, and IPTC data are removed. A progress photo stops the export.
- **Scan:** it covers the snapshot, the built site, every Markdown file in the repository root, and all files in `functions/`, `src/`, and `test/`. It also finds Resend keys and Turnstile secret keys. Turnstile's public site key starts like the secret key but is about 10 characters shorter, so it is allowed. Any finding, or a scan that cannot finish, exits with a non-zero status.

The scan checks names, text, and structure. It does not look at what a picture shows.

## Continuous integration

Every pull request and every push to `main` runs the types, lint, tests, scan of the snapshot, root docs, and code, build, and a scan of the built site on Linux. CI uses the committed `content/`, so it needs no vault access and no secrets.

## Hosting

Cloudflare Pages serves [overment.ai](https://overment.ai) from the `main` branch of this repository. `overment.com` redirects there.

- **Build command:** `npm run build && npm run scan`
- **Output directory:** `dist`
- **Node version:** 24

A push to `main` deploys the site, so every release needs the owner's explicit approval. A scan finding fails the build, and a failed build is not deployed.

The pages are static. Only `/api/subscribe` and `/api/confirm`, in `functions/`, run code.

`dist/` is plain static files. A route such as `/Me/Training` is the file `Me/Training.html`, so the host must support URLs without extensions. `404.html` is the page for unknown routes.

## Newsletter signup

The signup is double opt-in. The form sends the address and a Turnstile token to `/api/subscribe`, which emails a signed link that works for 24 hours. The link opens a page with a "Confirm subscription" button, and only pressing it adds or changes a contact in Resend. Opening the link changes nothing, because mail scanners open links too. Every valid signup gets the same answer, so the form does not reveal who is subscribed.

Both endpoints work only on `overment.ai` and `www.overment.ai`, and answer `404` on every other host. The production `pages.dev` address has the same secrets but is outside the firewall rules.

Setup, by the owner:

1. **Site key:** create a Turnstile widget for `overment.ai` and `www.overment.ai`, and put its public site key in `PUBLIC_TURNSTILE_SITE_KEY` in `src/newsletter.ts`. Until then the form shows an error and sends nothing.
2. **Secrets:** set each one with `npx wrangler pages secret put <NAME> --project-name digital-garden`. They apply from the next deployment. If one is missing, or the signing secret is too short, signup stops.

   | Name | Value |
   | --- | --- |
   | `RESEND_API_KEY` | Already set. It needs full access, because a sending-only key cannot read contacts. |
   | `TURNSTILE_SECRET_KEY` | The secret key of the widget |
   | `RESEND_AUDIENCE_ID` | The ID of the Resend segment (formerly audience) |
   | `NEWSLETTER_SIGNING_SECRET` | Random, and at least 32 bytes long as text; a shorter one is refused. Changing it cancels the links already sent. |
   | `NEWSLETTER_FROM` | A sender on a domain verified in Resend, with click and open tracking off |

3. **Rate limit:** add a Cloudflare WAF rate limiting rule for URI paths starting with `/api/` (covers `/api/subscribe` and `/api/confirm`): 5 requests per IP in 10 seconds, then block.
4. **After the cutover:** turn off the legacy signup endpoint and rotate its key.

`npm run preview` and preview deployments show the static pages only. The first runs no functions, and on the second the newsletter endpoints answer `404`, so the signup and the confirmation page can be tried only on the live site.

Licenses for included code are in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

# Agent guide

This repository is the public static site for [overment.ai](https://overment.ai): selected notes in `content/`, and the generator that turns them into HTML. Everything here is public, including these docs, commit messages, and pull requests. [VISION.md](VISION.md) explains what the site is for.

## Layout

- `content/`: generated notes and images. **Never edit it by hand.**
- `release/`: the export from the author's notes, the publishing rules, and the scanner.
- `src/`: the static site generator. It writes `dist/`, which is not committed.
- `functions/`: the newsletter endpoints, which run as Cloudflare Pages Functions. `src/newsletter.ts` has their public settings. See [README.md](README.md#newsletter-signup).
- `test/`: tests for the release rules, the renderer, and the newsletter.

## Publishing is fail closed

- `release/export.ts` generates `content/` and copies only notes explicitly marked for publication. To change a note, the author changes the original and exports again.
- `release/scan.ts` checks the notes, the built site, the Markdown docs in the repository root, and the code in `functions/`, `src/`, and `test/`. Any finding, or a scan that cannot finish, blocks the release.
- When the scan reports something, fix the cause. Do not weaken a rule or add an exception to make it pass.
- The scanner cannot recognize everything private. Do not write down personal details, local paths, machine names, or how private systems work, even when the scan would pass.

## Newsletter signup

- Every endpoint first checks that the request URL is on `overment.ai` or `www.overment.ai`, and answers `404` otherwise, for every method. The `pages.dev` addresses are outside the firewall rules, and `Origin` can be faked there. Do not use a forwarded header for this check.
- The emailed link works for 24 hours. Keep it short, because it can undo an unsubscribe.
- A signing secret shorter than 32 bytes counts as missing.
- Only the button on the confirmation page may subscribe somebody. `/api/subscribe` never changes a contact, and neither does opening the emailed link, because mail scanners do that too.
- The confirmation page needs `Referrer-Policy: strict-origin`, which keeps the token out of every referrer. With `no-referrer`, browsers send its form with `Origin: null`, and it is rejected.
- Give every valid signup the same answer, and never log an address, a token, or a provider's response.
- Secrets are set by the owner in Cloudflare. Only their names belong in this repository. Tests replace `fetch` and never call a real provider.

## Checks

Run all of these before you open a pull request. CI runs the same checks.

```sh
npm ci
npm run check   # tests, types, and lint
npm run build
npm run scan
```

## Releasing

A push to `main` deploys the site. Merge or push to `main` only with the owner's explicit approval for that release. Passing checks are not approval.

## Engineering style

- Keep changes small and about one thing.
- Use Node 24, which runs the TypeScript files directly. Do not add a compile step.
- Do not add a dependency without a clear need.
- Keep the scanner fail closed: an unknown file, an unreadable input, or an error is a failure.
- Add a test for every rule change. Build forbidden sample strings from parts, because the scan reads the test files too.
- `biome.json` defines the formatting.

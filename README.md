# Digital garden

The public part of Adam's digital garden at [overment.com](https://overment.com): selected notes, and the static site generator that renders them.

`content/` is generated. The notes are written in a private vault, and `release/export.ts` copies only the notes marked `publish: true`. Do not edit `content/` by hand.

## Use

Node 24 or newer is required.

```sh
npm ci
npm run build     # render content/ into dist/, with the Pagefind search index
npm run scan      # check content/ and dist/ for anything that must stay private
npm run preview   # serve dist/ on 127.0.0.1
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
- **Scan:** any finding, or a scan that cannot finish, exits with a non-zero status.

The scan checks names, text, and structure. It does not look at what a picture shows.

## Continuous integration

Every pull request and every push to `main` runs the types, lint, tests, snapshot scan, build, and a scan of the built site on Linux. CI uses the committed `content/`, so it needs no vault access and no secrets.

## Hosting

`dist/` is plain static files. A route such as `/Me/Training` is the file `Me/Training.html`, so the host must support URLs without extensions. `404.html` is the page for unknown routes.

The renderer comes from Wonderlands; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { GARDEN_PROTECTED_SEARCH_STATE_TOKEN } from './render/compiler/render-page.ts'
import { buildSite } from './render/index.ts'
import type { GardenBuildManifest } from './render/manifest.ts'
import { artifactFile, readPublicArtifactIndex } from './render/public-artifact.ts'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

const NOT_FOUND = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Page not found</title>
<style>:root{color-scheme:light dark}body{font:1rem/1.6 system-ui,sans-serif;max-width:36rem;margin:20vh auto;padding:0 1rem}</style>
</head>
<body>
<h1>Page not found</h1>
<p>This page does not exist or is not public. <a href="/">Go to the home page</a>.</p>
</body>
</html>
`

/** Render the content snapshot, then copy only verified public files into a static directory. */
export async function buildStatic(input: { source: string; out: string; favicons: string }) {
  const out = resolve(input.out)
  const work = `${out}.work`
  await rm(work, { recursive: true, force: true })
  await mkdir(work, { recursive: true })
  try {
    const built = await buildSite({ sourceRoot: input.source, outputRoot: join(work, 'release') })
    const manifest = built.manifest as GardenBuildManifest
    if (manifest.protectedPageCount !== 0) throw new Error('A public site has no protected pages')
    const index = await readPublicArtifactIndex(built.publicRoot)
    const files = new Set(index.files)
    // A static host has no route table: each route must reach its page by file lookup.
    for (const [route, artifact] of Object.entries(index.routes)) {
      const path = route.slice(1)
      const lookup = route === '/' ? ['index.html'] : [path, `${path}.html`, `${path}/index.html`]
      if (lookup.find((file) => files.has(file)) !== artifact) {
        throw new Error(`Route ${route} cannot be served by static file lookup`)
      }
    }
    const site = join(work, 'site')
    for (const file of files) {
      const from = artifactFile(built.publicRoot, file)
      const to = artifactFile(site, file)
      await mkdir(dirname(to), { recursive: true })
      if (file.endsWith('.html')) {
        const html = await readFile(from, 'utf8')
        await writeFile(to, html.replaceAll(GARDEN_PROTECTED_SEARCH_STATE_TOKEN, 'locked'))
      } else await copyFile(from, to)
    }
    const favicons = join(site, 'public/favicons')
    await mkdir(favicons, { recursive: true })
    for (const file of await readdir(input.favicons)) {
      await copyFile(join(input.favicons, file), join(favicons, file))
    }
    await writeFile(join(site, '404.html'), NOT_FOUND)
    await rm(out, { recursive: true, force: true })
    await rename(site, out)
    return {
      sourcePages: new Set(manifest.pages.map((page) => page.sourcePath)).size,
      routes: Object.keys(index.routes).length,
      search: manifest.search?.publicBundle,
      warnings: manifest.warnings,
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      source: { type: 'string', default: join(repoRoot, 'content') },
      out: { type: 'string', default: join(repoRoot, 'dist') },
    },
  })
  const favicons = join(repoRoot, 'assets/favicons')
  console.log(JSON.stringify(await buildStatic({ ...values, favicons }), null, 2))
}

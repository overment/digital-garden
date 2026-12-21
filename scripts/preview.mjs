#!/usr/bin/env node
// Local preview of the built site. It resolves URLs as a static host does:
// the exact file, then <path>.html, then <path>/index.html.
import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const HOST = '127.0.0.1'
const DEFAULT_PORTS = [4321, 4173, 8787]
const TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
}

const { values } = parseArgs({
  options: {
    port: { type: 'string' },
    dir: { type: 'string', default: fileURLToPath(new URL('../dist', import.meta.url)) },
  },
})
const root = await realpath(resolve(values.dir))
if (!(await stat(join(root, 'index.html'))).isFile()) throw new Error(`No built site in ${root}`)

/** A regular file inside root, or null. Symlinks that leave root do not resolve. */
async function regularFile(path) {
  try {
    const file = await realpath(join(root, path))
    if (!file.startsWith(root + sep)) return null
    const info = await stat(file)
    return info.isFile() ? { file, size: info.size } : null
  } catch {
    return null
  }
}

async function find(pathname) {
  let path
  try {
    path = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (path.includes('\0') || path.split(/[\\/]/).some((part) => part.startsWith('.'))) return null
  path = path.replace(/^\/+|\/+$/g, '')
  if (!path) return regularFile('index.html')
  return (
    (await regularFile(path)) ??
    (await regularFile(`${path}.html`)) ??
    (await regularFile(`${path}/index.html`))
  )
}

const server = createServer(async (request, response) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { allow: 'GET, HEAD' }).end()
    return
  }
  const pathname = (request.url ?? '/').split(/[?#]/)[0]
  const found = await find(pathname)
  const target = found ?? (await regularFile('404.html'))
  if (!target) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found')
    return
  }
  response.writeHead(found ? 200 : 404, {
    'cache-control': 'no-store',
    'content-length': target.size,
    'content-type': TYPES[extname(target.file).toLowerCase()] ?? 'application/octet-stream',
    'x-content-type-options': 'nosniff',
  })
  if (request.method === 'HEAD') {
    response.end()
    return
  }
  createReadStream(target.file)
    .on('error', () => response.destroy())
    .pipe(response)
})

const ports = values.port ? [Number(values.port)] : DEFAULT_PORTS
server.on('error', (error) => {
  if (error.code === 'EADDRINUSE' && ports.length > 0) {
    server.listen(ports.shift(), HOST)
    return
  }
  console.error(`Preview failed: ${error.message}`)
  process.exit(1)
})
server.on('listening', () => {
  console.log(`Preview: http://${HOST}:${server.address().port}/ (${root})`)
})
server.listen(ports.shift(), HOST)

/**
 * Plain static server for the production build, mounted at /ide/ the way the main
 * app will serve it. Hashed assets are immutable for a year; index.html is
 * revalidated on every visit. Responses are compressed (brotli, else gzip) when the
 * client accepts it, as a production server or CDN would.
 *
 *   node scripts/serve.mjs [--port 4180] [--no-compress] [--test]   (--test serves dist-test/)
 *
 * Also importable: `startServer({ port, compress })` resolves to { url, close }.
 */
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { extname, join, normalize, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, gzipSync, constants } from 'node:zlib'

const DIST = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist')
const BASE = '/ide/'
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
}
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.wasm', '.svg', '.tmLanguage', '.code-snippets', '.ttf', ''])

export async function startServer({ port = 0, compress = true, host = '127.0.0.1', dist = DIST } = {}) {
  const DIST_DIR = dist
  const cache = new Map()
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://local')
      if (url.pathname === '/ide') { res.writeHead(301, { Location: BASE }); res.end(); return }
      if (!url.pathname.startsWith(BASE)) { res.writeHead(404); res.end('not found'); return }
      let rel = decodeURIComponent(url.pathname.slice(BASE.length)) || 'index.html'
      const file = normalize(join(DIST_DIR, rel))
      if (!file.startsWith(DIST_DIR)) { res.writeHead(403); res.end(); return }
      let info = await stat(file).catch(() => null)
      if (!info?.isFile()) { res.writeHead(404); res.end('not found'); return }
      const ext = extname(file)
      const isIndex = rel === 'index.html'
      const accept = String(req.headers['accept-encoding'] ?? '')
      const encoding = compress && COMPRESSIBLE.has(ext) ? (/\bbr\b/.test(accept) ? 'br' : /\bgzip\b/.test(accept) ? 'gzip' : null) : null
      const key = `${file}|${encoding}`
      let entry = cache.get(key)
      if (!entry || entry.mtime !== info.mtimeMs) {
        const raw = await readFile(file)
        const body = encoding === 'br' ? brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }) : encoding === 'gzip' ? gzipSync(raw, { level: 9 }) : raw
        entry = { body, etag: `"${createHash('sha1').update(raw).digest('base64url')}"`, mtime: info.mtimeMs }
        cache.set(key, entry)
      }
      const headers = {
        'Content-Type': TYPES[ext] ?? 'application/octet-stream',
        'Cache-Control': isIndex ? 'no-cache' : 'public, max-age=31536000, immutable',
        ETag: entry.etag,
        Vary: 'Accept-Encoding',
        ...(encoding ? { 'Content-Encoding': encoding } : {}),
      }
      if (req.headers['if-none-match'] === entry.etag) { res.writeHead(304, headers); res.end(); return }
      res.writeHead(200, { ...headers, 'Content-Length': entry.body.length })
      res.end(req.method === 'HEAD' ? undefined : entry.body)
    } catch (error) {
      res.writeHead(500); res.end(String(error))
    }
  })
  await new Promise(resolve => server.listen(port, host, resolve))
  const address = server.address()
  return {
    url: `http://${host}:${address.port}${BASE}`,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2)
  const port = Number(args[args.indexOf('--port') + 1]) || 4180
  const dist = args.includes('--test') ? join(DIST, '..', 'dist-test') : DIST
  const { url } = await startServer({ port, compress: !args.includes('--no-compress'), dist })
  console.log(`Serving ${dist} at ${url}`)
}

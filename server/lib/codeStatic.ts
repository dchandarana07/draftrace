/**
 * Serves the two static bundles coding assignments need:
 *
 *   /ide/          the workspace page (ide/dist)
 *   /code-runner/  the sandboxed runner frame and its runtime files (runner/dist)
 *
 * Both are mounted before the SPA catch-all with fallthrough off, so a
 * missing file is a 404 and never the SPA shell with status 200.
 *
 * The runner page's Content-Security-Policy is what keeps student programs
 * away from the app: `sandbox allow-scripts` gives the frame an opaque
 * origin, and `connect-src 'none'` takes away the network. Without that
 * header a request from the frame would carry the LTI SameSite=None cookie.
 * `runnerHeaders` mirrors runner/headers.mjs; test/codeStatic.test.ts keeps
 * the two identical.
 */
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express'
import { existsSync } from 'node:fs'
import { access } from 'node:fs/promises'
import path from 'node:path'
import { log } from './log'

export function runnerHeaders(relPath: string, frameAncestors: string): Record<string, string> {
  // Compared without case: on a case-insensitive file system (macOS, Windows)
  // /code-runner/RUNNER.HTML serves the same page, and it must not arrive
  // without its sandbox. Any other HTML page under the runner gets it too.
  const lower = relPath.toLowerCase()
  if (lower === 'runner.html' || /\.html?$/.test(lower)) {
    return {
      'Content-Security-Policy': [
        'sandbox allow-scripts',
        "default-src 'none'",
        "script-src 'unsafe-inline' blob: 'unsafe-eval' 'wasm-unsafe-eval'",
        'worker-src data:',
        "connect-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        `frame-ancestors ${frameAncestors}`,
      ].join('; '),
      'Cache-Control': 'no-cache',
      'Referrer-Policy': 'no-referrer',
    }
  }
  if (lower === 'manifest.json') return { 'Cache-Control': 'no-cache' }
  return { 'Cache-Control': 'public, max-age=31536000, immutable' }
}

const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.py': 'text/x-python; charset=utf-8',
  '.ttf': 'font/ttf',
  '.tmLanguage': 'application/xml; charset=utf-8',
  '.code-snippets': 'application/json; charset=utf-8',
}

/**
 * Serves `<file>.br` in place of `<file>` when the build wrote one and the
 * browser accepts brotli. The runtime is about 13 MB raw and under half that
 * compressed, which matters when a class opens it at once.
 */
function precompressed(root: string): RequestHandler {
  // Checked on every request and never remembered: a cache keyed by requested
  // path grows without limit when someone asks for made-up names, and goes
  // stale when a bundle is rebuilt under a running dev server.
  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    res.vary('Accept-Encoding')
    if (!/\bbr\b/.test(String(req.headers['accept-encoding'] ?? ''))) return next()
    let rel: string
    try {
      rel = decodeURIComponent(req.path)
    } catch {
      return next()
    }
    const type = TYPES[path.extname(rel)]
    const file = path.join(root, rel)
    if (!type || rel.includes('\0') || !file.startsWith(root + path.sep)) return next()
    access(file + '.br').then(() => {
      const query = req.url.slice(req.path.length)
      req.url = req.path + '.br' + query
      res.setHeader('Content-Encoding', 'br')
      res.setHeader('Content-Type', type)
      next()
    }, () => next())
  }
}

/**
 * Nothing under /ide/ may be framed by another site. The editor ships two host
 * pages (the extension host and the webview host) that take a `parentOrigin`
 * from their own URL and then run whatever script that parent posts to them;
 * framed by a page on an allowed LMS origin they would run it as this app, with
 * the signed-in person's cookie. The workspace only ever frames them itself, so
 * every /ide/ response overrides the app-wide frame-ancestors (which admits the
 * LMS) with 'self', and a host page asked for from another site is not served.
 */
const sameOriginFramesOnly: RequestHandler = (req, res, next) => {
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self'")
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
  const site = req.headers['sec-fetch-site']
  if (site !== undefined && site !== 'same-origin' && editorHostPage(req.path)) {
    res.status(404).type('text').send('Not found')
    return
  }
  next()
}

/**
 * Whether the static handler would answer `reqPath` (relative to /ide) with
 * an HTML page other than the workspace page itself. Judged on the path as
 * that handler resolves it, not as it was spelled: percent-decoded (`%2ehtml`,
 * `assets%2f`), with empty and dot segments collapsed (`//assets`,
 * `/./assets`), and without case (a case-insensitive disk serves `.HTML`). A
 * directory is answered with its index page, so it counts too, and so does a
 * path that does not decode (the handler refuses it anyway).
 */
export function editorHostPage(reqPath: string): boolean {
  let rel: string
  try {
    rel = decodeURIComponent(reqPath)
  } catch {
    return true
  }
  const resolved = path.posix.normalize('/' + rel.replace(/\\/g, '/')).toLowerCase()
  if (resolved === '/' || resolved === '/index.html') return false
  return resolved.endsWith('/') || /\.html?$/.test(resolved) || resolved.includes('\0')
}

/** A file that is not in the bundle is a plain 404, whatever the app's own error handler does. */
const notFound: ErrorRequestHandler = (err, _req, res, next) => {
  const status = (err as { status?: number } | null)?.status
  if (res.headersSent || (status !== 404 && status !== 400 && status !== 403)) return next(err)
  res.status(404).type('text').send('Not found')
}

/** Whether the coding bundles were there when the server mounted them (null before then), for
 *  /api/readiness's detail: their absence breaks coding assignments only, so it is reported there
 *  and logged at boot, and readiness itself does not fail on it. */
let bundles: { ide: boolean; runner: boolean } | null = null
export const codeBundleStatus = () => bundles

export function mountCodeStatic(app: Express, opts: { frameAncestors: string; root?: string }): void {
  const root = opts.root ?? process.cwd()
  const runnerDir = path.join(root, 'runner', 'dist')
  const ideDir = path.join(root, 'ide', 'dist')
  // A deployed image without the bundles would otherwise fail only as 404s on a student's screen.
  bundles = { runner: existsSync(path.join(runnerDir, 'runner.html')), ide: existsSync(path.join(ideDir, 'index.html')) }
  for (const [dir, built] of [[runnerDir, bundles.runner], [ideDir, bundles.ide]] as const) {
    if (!built) log.warn('code_bundle_missing', { dir: path.relative(root, dir), effect: 'coding assignments will not load', fix: 'npm run build:code' })
  }
  const rel = (dir: string, file: string) => path.relative(dir, file).split(path.sep).join('/').replace(/\.br$/, '')

  app.use('/code-runner', precompressed(runnerDir), express.static(runnerDir, {
    index: false,
    fallthrough: false,
    setHeaders: (res, file) => {
      for (const [k, v] of Object.entries(runnerHeaders(rel(runnerDir, file), opts.frameAncestors))) res.setHeader(k, v)
    },
  }), notFound)
  app.use('/ide', sameOriginFramesOnly, precompressed(ideDir), express.static(ideDir, {
    index: 'index.html',
    fallthrough: false,
    setHeaders: (res, file) => {
      // Vite content-hashes everything under assets/; the page itself names those hashes.
      res.setHeader('Cache-Control', rel(ideDir, file).startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache')
    },
  }), notFound)
}

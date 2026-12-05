/** Stand-in for the DraftTrace app, for the runner's browser test.
 *
 * It mirrors the response headers the real Express app sends (server/index.ts):
 * helmet 8 defaults minus frameguard/CSP, plus a `frame-ancestors` CSP on every
 * response, and the CSRF rule of server/middleware/sameOrigin.ts on /api. On top
 * of that it serves the built runner under /code-runner/ with exactly the
 * extra headers README.md says the real app must add (runner/headers.mjs:
 * only runner.html needs a special CSP; no CORS anywhere).
 *
 * A second server (the "LMS") on another site embeds the app page in an iframe,
 * like Canvas does for an LTI launch.
 */
import http from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import helmet from 'helmet'
import { runnerResponseHeaders } from '../headers.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const distDir = join(here, '..', 'dist')
const hostBuildDir = join(here, '.build')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.zip': 'application/zip',
  '.whl': 'application/zip',
  '.map': 'application/json; charset=utf-8',
}

const applyHelmet = helmet({ frameguard: false, contentSecurityPolicy: false })

/** Serve a file below `root`, refusing path traversal. Returns false if missing. */
async function sendFile(res, root, rel, extraHeaders = {}) {
  const full = normalize(join(root, rel))
  if (!full.startsWith(root + sep)) return false
  let info
  try { info = await stat(full) } catch { return false }
  if (!info.isFile()) return false
  const body = await readFile(full)
  res.writeHead(200, {
    'Content-Type': MIME[extname(full)] ?? 'application/octet-stream',
    'Content-Length': body.length,
    ...extraHeaders,
  })
  res.end(body)
  return true
}

/**
 * @param {object} opts
 * @param {boolean} [opts.assetCors] probe only: send CORS headers on runner assets so the frame can fetch them itself
 * @param {string} [opts.runnerCsp] 'strict' (default: headers.mjs as shipped) or 'sandbox-only' (only the sandbox + frame-ancestors CSP, no meta CSP)
 */
export async function startServers(opts = {}) {
  const log = { requests: [], forge: [] }
  let appOrigin = ''
  let lmsOrigin = ''
  let runnerCspMode = opts.runnerCsp ?? 'strict'
  let assetCors = !!opts.assetCors
  let delayRunnerHtml = { ms: 0, until: 0 }

  const app = http.createServer((req, res) => {
    applyHelmet(req, res, async () => {
      try {
        const url = new URL(req.url, appOrigin)
        // Same as server/index.ts: frame-ancestors on every response. In the real app
        // CANVAS_BASE_URL is the LMS origin; here the stand-in LMS plays that role.
        res.setHeader('Content-Security-Policy', `frame-ancestors 'self' ${lmsOrigin} https://*.instructure.com`)
        const entry = {
          path: url.pathname, method: req.method, t: Date.now(),
          origin: req.headers.origin ?? null, secFetchSite: req.headers['sec-fetch-site'] ?? null,
          secFetchMode: req.headers['sec-fetch-mode'] ?? null, secFetchDest: req.headers['sec-fetch-dest'] ?? null,
          bytes: 0,
        }
        log.requests.push(entry)
        res.on('finish', () => { entry.status = res.statusCode; entry.bytes = Number(res.getHeader('content-length') ?? 0) })

        if (url.pathname.startsWith('/api/')) return handleApi(req, res, url)
        if (url.pathname === '/login') {
          // The real app's demo/quiz cookies are SameSite=Lax; its LTI cookies are SameSite=None; Secure.
          res.setHeader('Set-Cookie', [
            'dt_lax=lax-secret; Path=/; HttpOnly; SameSite=Lax',
            'dt_none=none-secret; Path=/; HttpOnly; SameSite=None; Secure',
            'dt_js=readable-by-js; Path=/; SameSite=Lax',
          ])
          res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok')
          return
        }
        if (url.pathname.startsWith('/code-runner/')) {
          const rel = url.pathname.slice('/code-runner/'.length) || 'runner.html'
          const sandboxOnly = runnerCspMode === 'sandbox-only'
          if (rel === 'runner.html' && Date.now() < delayRunnerHtml.until) {
            await new Promise((r) => setTimeout(r, delayRunnerHtml.ms))
          }
          const headers = runnerResponseHeaders(rel, { frameAncestors: `'self' ${lmsOrigin} https://*.instructure.com`, sandboxOnly })
          for (const [k, v] of Object.entries(headers)) res.setHeader(k, v)
          if (assetCors && rel !== 'runner.html') {
            // Probe-only (README.md, HTTP cache): lets the opaque frame fetch assets itself.
            res.setHeader('Access-Control-Allow-Origin', '*')
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
          }
          if (rel === 'runner.html' && runnerCspMode === 'meta-only') {
            // Test-only: as if the app forgot the header CSP; the meta CSP in runner.html still applies.
            res.setHeader('Content-Security-Policy', `frame-ancestors 'self' ${lmsOrigin}`)
          }
          if (rel === 'runner.html' && sandboxOnly) {
            // Test-only: drop the meta CSP too, to measure what the opaque origin alone gives.
            const html = (await readFile(join(distDir, 'runner.html'), 'utf8')).replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
            res.writeHead(200, { 'Content-Type': MIME['.html'], 'Content-Length': Buffer.byteLength(html) }).end(html)
            return
          }
          if (await sendFile(res, distDir, rel)) return
          res.writeHead(404).end('not found')
          return
        }
        if (url.pathname === '/host.html' || url.pathname === '/host.js' || url.pathname === '/sibling.html') {
          res.setHeader('Cache-Control', 'no-cache')
          if (await sendFile(res, hostBuildDir, url.pathname.slice(1))) return
        }
        res.writeHead(404).end('not found')
      } catch (err) {
        res.writeHead(500).end(String(err))
      }
    })
  })

  function handleApi(req, res, url) {
    const record = {
      path: url.pathname, method: req.method, cookie: req.headers.cookie ?? null,
      origin: req.headers.origin ?? null, secFetchSite: req.headers['sec-fetch-site'] ?? null,
      secFetchMode: req.headers['sec-fetch-mode'] ?? null,
    }
    // server/middleware/sameOrigin.ts, verbatim logic.
    let allowed = true
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const site = req.headers['sec-fetch-site']
      const origin = req.headers.origin
      allowed = site ? site === 'same-origin' || site === 'none' : !origin || origin === `http://${req.headers.host}`
    }
    record.outcome = allowed ? 'accepted' : 'refused-403'
    log.forge.push(record)
    req.resume()
    if (!allowed) {
      res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'cross-site request refused', code: 'cross_site' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, sawCookie: record.cookie }))
  }

  const lms = http.createServer((req, res) => {
    const url = new URL(req.url, lmsOrigin)
    if (url.pathname === '/course.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><meta charset="utf-8"><title>LMS</title><h1>Course</h1>
<iframe id="tool" src="${appOrigin}/host.html${url.search}" width="900" height="500" allow=""></iframe>`)
      return
    }
    res.writeHead(404).end('not found')
  })

  // WebSocket upgrade attempts are logged like API calls, then refused.
  app.on('upgrade', (req, socket) => {
    log.forge.push({ path: req.url, method: 'GET', upgrade: true, cookie: req.headers.cookie ?? null, origin: req.headers.origin ?? null, secFetchSite: req.headers['sec-fetch-site'] ?? null, secFetchMode: req.headers['sec-fetch-mode'] ?? null, outcome: 'upgrade-refused' })
    socket.destroy()
  })
  await new Promise((r) => app.listen(0, 'localhost', r))
  await new Promise((r) => lms.listen(0, '127.0.0.1', r))
  appOrigin = `http://localhost:${app.address().port}`
  lmsOrigin = `http://127.0.0.1:${lms.address().port}`
  return {
    appOrigin, lmsOrigin, log,
    setRunnerCsp(mode) { runnerCspMode = mode },
    setAssetCors(on) { assetCors = !!on },
    /** Test only: runner.html requests arriving in the next `windowMs` are answered `ms` late. */
    delayRunnerHtml(ms, windowMs) { delayRunnerHtml = { ms, until: Date.now() + windowMs } },
    async close() {
      await Promise.all([new Promise((r) => app.close(r)), new Promise((r) => lms.close(r))])
    },
  }
}

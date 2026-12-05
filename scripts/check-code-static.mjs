// Smoke check of a RUNNING server's coding-assignment static bundles: the
// workspace at /ide/ and the sandboxed runner at /code-runner/ (see
// server/lib/codeStatic.ts). Used by CI against the built Docker image.
//
//   node scripts/check-code-static.mjs http://127.0.0.1:8080
//
// Raw node:http, so compressed bodies and headers are seen exactly as sent.
// Exits non-zero if any check fails.
import http from 'node:http'
import https from 'node:https'
import { existsSync, readdirSync } from 'node:fs'

const base = new URL(process.argv[2] ?? process.env.CODE_STATIC_BASE ?? 'http://127.0.0.1:8080')
let failed = 0

function get(pathname, headers = {}) {
  const url = new URL(pathname, base)
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).get(url, { headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.setTimeout(30_000, () => req.destroy(new Error(`timeout: ${url}`)))
    req.on('error', reject)
  })
}

function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`)
  if (!ok) failed++
}

const BR = { 'accept-encoding': 'gzip, deflate, br' }
const IMMUTABLE = 'public, max-age=31536000, immutable'

// ---- workspace
const ide = await get('/ide/', BR)
const ideHtml = ide.body.toString('utf8')
check('/ide/ answers 200 with the workspace page', ide.status === 200 && /^text\/html/.test(ide.headers['content-type'] ?? ''), `${ide.status} ${ide.headers['content-type']}`)
check('/ide/ is revalidated on every visit', ide.headers['cache-control'] === 'no-cache', ide.headers['cache-control'])
const entry = ideHtml.match(/src="\/ide\/(assets\/[^"]+\.js)"/)?.[1]
check('/ide/ names a hashed entry script', Boolean(entry), entry)
if (entry) {
  const packed = await get(`/ide/${entry}`, BR)
  const plain = await get(`/ide/${entry}`)
  check(`/ide/${entry} is sent brotli-compressed when accepted`, packed.status === 200 && packed.headers['content-encoding'] === 'br', `${packed.status} ${packed.headers['content-encoding']} ${packed.body.length} B vs ${plain.body.length} B`)
  check(`/ide/${entry} keeps its JavaScript type`, /^text\/javascript/.test(packed.headers['content-type'] ?? ''), packed.headers['content-type'])
  check(`/ide/${entry} is cached as immutable`, packed.headers['cache-control'] === IMMUTABLE, packed.headers['cache-control'])
  check(`/ide/${entry} varies on Accept-Encoding`, /accept-encoding/i.test(String(packed.headers.vary ?? '')), packed.headers.vary)
  check(`/ide/${entry} is plain for a client without brotli`, plain.status === 200 && !plain.headers['content-encoding'] && plain.body.length > packed.body.length)
}
check("/ide/ may only be framed by this site", ide.headers['content-security-policy'] === "frame-ancestors 'self'" && ide.headers['x-frame-options'] === 'SAMEORIGIN', `${ide.headers['content-security-policy']} | ${ide.headers['x-frame-options']}`)
// The page names are content-hashed, so they are read from a local build when there is one (not when only the image has it).
const assetsDir = new URL('../ide/dist/assets/', import.meta.url)
const hostPages = existsSync(assetsDir) ? readdirSync(assetsDir).filter((f) => f.endsWith('.html')) : []
for (const f of hostPages) {
  const own = await get(`/ide/assets/${f}`, { 'sec-fetch-site': 'same-origin' })
  const other = await get(`/ide/assets/${f}`, { 'sec-fetch-site': 'cross-site' })
  check(`/ide/assets/${f} may only be framed by this site`, own.status === 200 && own.headers['content-security-policy'] === "frame-ancestors 'self'", `${own.status} ${own.headers['content-security-policy']}`)
  check(`/ide/assets/${f} is not served to another site`, other.status === 404, String(other.status))
  // The same file asked for under other spellings the static handler resolves to it.
  const stem = f.slice(0, -'.html'.length)
  for (const p of [`/ide/assets/${stem}%2ehtml`, `/ide/assets/${stem}.htm%6c`, `/ide/assets%2f${f}`, `/ide//assets/${f}`, `/ide/./assets/${f}`, `/ide/%61ssets/${f}`, `/ide/x/../assets/${f}`]) {
    const r = await get(p, { 'sec-fetch-site': 'cross-site' })
    check(`${p} is not served to another site`, r.status === 404, String(r.status))
  }
}
const ideMissing = await get('/ide/assets/does-not-exist.js')
check('a missing workspace file is a 404, not the app shell', ideMissing.status === 404 && !/<html|<!doctype/i.test(ideMissing.body.toString('utf8')), String(ideMissing.status))

// ---- runner
const runner = await get('/code-runner/runner.html', BR)
const csp = String(runner.headers['content-security-policy'] ?? '')
check('/code-runner/runner.html answers 200', runner.status === 200 && /^text\/html/.test(runner.headers['content-type'] ?? ''), `${runner.status} ${runner.headers['content-type']} ${runner.headers['content-encoding'] ?? 'identity'}`)
check('runner page CSP sandboxes it to an opaque origin', csp.includes('sandbox allow-scripts'))
check("runner page CSP takes away the network (connect-src 'none')", csp.includes("connect-src 'none'"))
check('runner page has exactly one frame-ancestors (app policy replaced, not doubled)', (csp.match(/frame-ancestors/g) ?? []).length === 1)
check('runner page is no-cache and no-referrer', runner.headers['cache-control'] === 'no-cache' && runner.headers['referrer-policy'] === 'no-referrer', `${runner.headers['cache-control']} / ${runner.headers['referrer-policy']}`)
check('runner page grants no CORS', runner.headers['access-control-allow-origin'] === undefined)

const manifest = await get('/code-runner/manifest.json')
let build = ''
try { build = JSON.parse(manifest.body.toString('utf8')).build } catch { /* reported below */ }
check('/code-runner/manifest.json is the runner manifest, revalidated', manifest.status === 200 && Boolean(build) && manifest.headers['cache-control'] === 'no-cache', `build ${build}`)

const wasm = await get('/code-runner/pyodide/pyodide.asm.wasm', BR)
check('Pyodide wasm is sent brotli-compressed as application/wasm', wasm.status === 200 && wasm.headers['content-encoding'] === 'br' && wasm.headers['content-type'] === 'application/wasm', `${wasm.status} ${wasm.headers['content-encoding']} ${wasm.headers['content-type']} ${(wasm.body.length / 1048576).toFixed(1)} MB`)
check('Pyodide wasm is cached as immutable', wasm.headers['cache-control'] === IMMUTABLE, wasm.headers['cache-control'])

const runnerMissing = await get('/code-runner/does-not-exist.js')
check('a missing runner file is a 404, not the app shell', runnerMissing.status === 404 && !/<html|<!doctype/i.test(runnerMissing.body.toString('utf8')), String(runnerMissing.status))

if (failed) {
  console.error(`${failed} check(s) failed against ${base.origin}`)
  process.exit(1)
}
console.log(`all code static checks passed against ${base.origin}`)

import express from 'express'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { brotliCompressSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
// @ts-expect-error plain JS module shared with the runner's own test server
import { runnerResponseHeaders } from '../runner/headers.mjs'
import { codeBundleStatus, editorHostPage, mountCodeStatic, runnerHeaders } from '../server/lib/codeStatic'

const ANCESTORS = "'self' https://canvas.example.edu https://*.instructure.com"

describe('static bundles for coding assignments', () => {
  let base = ''
  let close: () => void = () => undefined

  beforeAll(async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'dt-code-static-'))
    mkdirSync(path.join(root, 'runner/dist/pyodide'), { recursive: true })
    mkdirSync(path.join(root, 'ide/dist/assets'), { recursive: true })
    writeFileSync(path.join(root, 'runner/dist/runner.html'), '<!doctype html>runner')
    writeFileSync(path.join(root, 'runner/dist/manifest.json'), '{}')
    const big = 'x'.repeat(5000)
    writeFileSync(path.join(root, 'runner/dist/pyodide/pyodide.mjs'), big)
    writeFileSync(path.join(root, 'runner/dist/pyodide/pyodide.mjs.br'), brotliCompressSync(Buffer.from(big)))
    writeFileSync(path.join(root, 'ide/dist/index.html'), '<!doctype html>ide')
    writeFileSync(path.join(root, 'ide/dist/assets/app-abc.js'), 'console.log(1)')
    writeFileSync(path.join(root, 'ide/dist/assets/webWorkerExtensionHostIframe-abc.html'), '<!doctype html>host')
    const app = express()
    // The app-wide policy the runner page must replace, not sit beside.
    app.use((_req, res, next) => { res.setHeader('Content-Security-Policy', `frame-ancestors ${ANCESTORS}`); next() })
    mountCodeStatic(app, { frameAncestors: ANCESTORS, root })
    app.get(/.*/, (_req, res) => { res.type('html').send('SPA SHELL') })
    // The real app's last-resort handler answers every error with 500.
    app.use((_err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(500).send('boom') })
    const server = app.listen(0)
    await new Promise((r) => server.once('listening', r))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    close = () => server.close()
  })
  afterAll(() => close())

  it('sends the same headers the runner was tested with', () => {
    for (const file of ['runner.html', 'manifest.json', 'pyodide/pyodide.asm.wasm', 'worker-python.js']) {
      expect(runnerHeaders(file, ANCESTORS)).toEqual(runnerResponseHeaders(file, { frameAncestors: ANCESTORS }))
    }
  })

  it('sandboxes the runner page however its name is cased', () => {
    // On a case-insensitive file system /code-runner/RUNNER.HTML is the same page.
    const sandboxed = runnerHeaders('runner.html', ANCESTORS)
    for (const file of ['RUNNER.HTML', 'Runner.html', 'runner.HTML', 'pyodide/other.html']) {
      expect(runnerHeaders(file, ANCESTORS), file).toEqual(sandboxed)
    }
  })

  it('locks the runner page down with one policy and never answers a missing file with the app shell', async () => {
    const page = await fetch(`${base}/code-runner/runner.html`)
    const csp = page.headers.get('content-security-policy') ?? ''
    expect(csp).toContain('sandbox allow-scripts')
    expect(csp).toContain("connect-src 'none'")
    expect(csp).toContain(`frame-ancestors ${ANCESTORS}`)
    expect(csp.match(/frame-ancestors/g)).toHaveLength(1)
    expect(page.headers.get('cache-control')).toBe('no-cache')
    expect(page.headers.get('access-control-allow-origin')).toBeNull()

    // Case-insensitive file systems serve the same file under another casing: it must carry the same policy.
    const shouted = await fetch(`${base}/code-runner/RUNNER.HTML`)
    if (shouted.status === 200) expect(shouted.headers.get('content-security-policy') ?? '').toContain('sandbox allow-scripts')
    else expect(shouted.status).toBe(404)

    const missing = await fetch(`${base}/code-runner/nope.js`)
    expect(missing.status).toBe(404)
    expect(await missing.text()).not.toContain('SPA SHELL')
    expect((await fetch(`${base}/ide/assets/nope.js`)).status).toBe(404)
    expect((await fetch(`${base}/code-runner/..%2f..%2fide/dist/index.html`)).status).not.toBe(200)
  })

  it('serves the brotli copy when the browser accepts it, with the right type and long caching', async () => {
    const br = await fetch(`${base}/code-runner/pyodide/pyodide.mjs?v=1`, { headers: { 'accept-encoding': 'br' } })
    expect(br.headers.get('content-encoding')).toBe('br')
    expect(br.headers.get('content-type')).toContain('text/javascript')
    expect(br.headers.get('cache-control')).toContain('immutable')
    expect(await br.text()).toHaveLength(5000)
    const plain = await fetch(`${base}/code-runner/pyodide/pyodide.mjs?v=1`, { headers: { 'accept-encoding': 'identity' } })
    expect(plain.headers.get('content-encoding')).toBeNull()
    expect(await plain.text()).toHaveLength(5000)
  })

  it('serves the workspace page uncached and its hashed assets cached', async () => {
    const page = await fetch(`${base}/ide/?attempt=x`)
    expect(await page.text()).toContain('ide')
    expect(page.headers.get('cache-control')).toBe('no-cache')
    expect((await fetch(`${base}/ide/assets/app-abc.js`)).headers.get('cache-control')).toContain('immutable')
  })
  it('lets only this site frame anything under /ide/, and never hands an editor host page to another site', async () => {
    const SELF = "frame-ancestors 'self'"
    for (const p of ['/ide/', '/ide/assets/app-abc.js', '/ide/assets/webWorkerExtensionHostIframe-abc.html', '/ide/assets/missing.html']) {
      const r = await fetch(base + p)
      expect(r.headers.get('content-security-policy'), p).toBe(SELF)
      expect(r.headers.get('x-frame-options'), p).toBe('SAMEORIGIN')
    }
    const host = '/ide/assets/webWorkerExtensionHostIframe-abc.html?parentOrigin=https%3A%2F%2Fevil.instructure.com'
    expect((await fetch(base + host, { headers: { 'sec-fetch-site': 'same-origin' } })).status).toBe(200)
    for (const site of ['cross-site', 'same-site', 'none']) {
      const r = await fetch(base + host, { headers: { 'sec-fetch-site': site } })
      expect(r.status, site).toBe(404)
      expect(await r.text()).not.toContain('host')
    }
  })

  it('judges a host page by the file it resolves to, however the path is spelled', async () => {
    const q = '?parentOrigin=https%3A%2F%2Fevil.instructure.com'
    const spellings = [
      '/ide/assets/webWorkerExtensionHostIframe-abc%2ehtml',
      '/ide/assets/webWorkerExtensionHostIframe-abc.htm%6c',
      '/ide/assets/webWorkerExtensionHostIframe-abc%2EHTML',
      '/ide/assets%2fwebWorkerExtensionHostIframe-abc.html',
      '/ide//assets/webWorkerExtensionHostIframe-abc.html',
      '/ide/./assets/webWorkerExtensionHostIframe-abc.html',
      '/ide/%61ssets/webWorkerExtensionHostIframe-abc.html',
      '/ide/assets/webWorkerExtensionHostIframe-abc.HTML',
      '/ide/x/../assets/webWorkerExtensionHostIframe-abc.html',
    ]
    for (const p of spellings) {
      // Same origin, the page is served (where the disk resolves the spelling); from another site, never.
      const own = await fetch(base + p + q, { headers: { 'sec-fetch-site': 'same-origin' } })
      const other = await fetch(base + p + q, { headers: { 'sec-fetch-site': 'cross-site' } })
      expect(other.status, p).toBe(404)
      expect(await other.text(), p).not.toContain('host')
      expect([200, 404], p).toContain(own.status)
    }
    // At least the plain encodings reach the file, so the check above is not passing for want of a file.
    expect((await fetch(base + spellings[0], { headers: { 'sec-fetch-site': 'same-origin' } })).status).toBe(200)
    // The workspace page and its scripts are still served to a top-level visit.
    expect((await fetch(`${base}/ide/`, { headers: { 'sec-fetch-site': 'none' } })).status).toBe(200)
    expect((await fetch(`${base}/ide/assets/app-abc.js`, { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(200)
    expect(editorHostPage('/assets/%E0%A4%A')).toBe(true)
    expect(editorHostPage('/index.html')).toBe(false)
    expect(editorHostPage('/assets/app.js')).toBe(false)
  })
})

describe('coding bundles that were not built', () => {
  it('are logged as one structured warning each (not a bare console line) and reported for /api/readiness', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'dt-code-static-missing-'))
    mkdirSync(path.join(root, 'runner/dist'), { recursive: true })
    writeFileSync(path.join(root, 'runner/dist/runner.html'), '<!doctype html>runner')
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const warn = vi.spyOn(console, 'warn')
    try {
      mountCodeStatic(express(), { frameAncestors: ANCESTORS, root })
      expect(codeBundleStatus()).toEqual({ runner: true, ide: false })
      const lines = err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('code_bundle_missing'))
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0])).toMatchObject({ level: 'warn', event: 'code_bundle_missing', dir: 'ide/dist', fix: 'npm run build:code' })
      expect(warn).not.toHaveBeenCalled()
    } finally {
      err.mockRestore()
      warn.mockRestore()
    }
    expect(readFileSync('server/index.ts', 'utf8')).toMatch(/codeBundles: codeBundleStatus\(\)/)
  })
})

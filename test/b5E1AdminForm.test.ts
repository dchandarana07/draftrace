/**
 * The instructor sign-in page (/api/auth/admin-login): usable on a phone, a
 * labelled field, and a refused or rate-limited form post leads back to the
 * form with a message instead of a raw JSON page. Scripts keep JSON.
 * Driven through a real Express app on a local port.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import cookieParser from 'cookie-parser'
import type { Server } from 'node:http'

vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  // Every lookup finds nothing (no such instructor code).
  const chain: Record<string, unknown> = new Proxy({}, {
    get: (_t, key) => key === 'then'
      ? (ok: (v: unknown) => unknown) => Promise.resolve([]).then(ok)
      : () => chain,
  })
  return { schema, pool: {}, db: { select: () => chain, insert: () => chain, update: () => chain } }
})

let PORT = 0
const TOKEN = 'k'.repeat(40)
let server: Server

beforeAll(async () => {
  vi.stubEnv('ADMIN_LOGIN_TOKEN', TOKEN)
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const auth = (await import('../server/routes/auth')).default
  const app = express()
  app.use(express.json())
  app.use(cookieParser('test-secret'))
  app.use('/api/auth', auth)
  await new Promise<void>((ok) => { server = app.listen(0, '127.0.0.1', () => ok()) })
  PORT = (server.address() as import('node:net').AddressInfo).port
})
afterAll(async () => {
  vi.unstubAllEnvs()
  await new Promise((ok) => server.close(ok))
})

const url = () => `http://127.0.0.1:${PORT}/api/auth/admin-login`
const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
const formPost = (token: string) => fetch(url(), {
  method: 'POST',
  redirect: 'manual',
  headers: { 'content-type': 'application/x-www-form-urlencoded', accept: BROWSER_ACCEPT },
  body: new URLSearchParams({ token }).toString(),
})

describe('the sign-in page', { timeout: 30_000 }, () => {
  it('is a real page: lang, viewport, a visible label tied to the field, password autocomplete', async () => {
    const res = await fetch(url(), { headers: { accept: BROWSER_ACCEPT } })
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('<html lang="en">')
    expect(html).toContain('<meta name="viewport" content="width=device-width,initial-scale=1">')
    expect(html).toMatch(/<label for="token"[^>]*>Sign-in code<\/label>/)
    expect(html).toMatch(/<input id="token" name="token" type="password" autocomplete="current-password"/)
    expect(html).not.toContain('placeholder=')
    expect(html).not.toContain('role="alert"')
  })

  it('a mistyped code from the form re-renders the form with a calm message (403, HTML)', async () => {
    const res = await formPost('typo-code')
    expect(res.status).toBe(403)
    expect(res.headers.get('content-type')).toMatch(/text\/html/)
    const html = await res.text()
    expect(html).toContain('role="alert"')
    expect(html).toContain('That sign-in code was not accepted. Check it and try again.')
    expect(html).toContain('<form method="post" action="/api/auth/admin-login">')
    expect(html).not.toContain('typo-code')
  })

  it('a script or fetch caller still gets JSON', async () => {
    const json = await fetch(url(), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'nope' }) })
    expect(json.status).toBe(403)
    expect(await json.json()).toEqual({ error: 'forbidden' })
    const scriptGet = await fetch(`${url()}?token=nope`)
    expect(scriptGet.status).toBe(403)
    expect(await scriptGet.json()).toEqual({ error: 'forbidden' })
  })

  it('the rate limit answers a form post with the form and a wait message (429), a script with JSON', async () => {
    let last: Response | undefined
    for (let i = 0; i < 31; i++) {
      last = await formPost(`wrong-${i}`)
      if (last.status === 429) break
    }
    expect(last!.status).toBe(429)
    const html = await last!.text()
    expect(html).toContain('role="alert"')
    expect(html).toContain('Too many sign-in attempts. Wait 15 minutes, then try again.')
    expect(html).toContain('<form method="post"')
    const script = await fetch(url(), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"token":"x"}' })
    expect(script.status).toBe(429)
    expect(await script.json()).toEqual({ error: 'too many attempts' })
  })
})

describe('wantsSignInPage', () => {
  it('reads headers only, and treats a request without headers as a script', async () => {
    const { wantsSignInPage } = await import('../server/routes/auth')
    expect(wantsSignInPage({})).toBe(false)
    expect(wantsSignInPage({ headers: { accept: '*/*' } })).toBe(false)
    expect(wantsSignInPage({ headers: { 'content-type': 'application/json' } })).toBe(false)
    expect(wantsSignInPage({ headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' } })).toBe(true)
    expect(wantsSignInPage({ headers: { accept: BROWSER_ACCEPT } })).toBe(true)
  })
})

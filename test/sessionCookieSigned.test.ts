/** The versioned identity cookie through the real stack: express's
 *  res.cookie signing, cookie-parser's verification, and attachUser. The
 *  other cookie suites inject req.signedCookies directly; this one proves the
 *  dotted v1 value survives signing and a tampered one does not. */
import type { AddressInfo } from 'node:net'
import express from 'express'
import cookieParser from 'cookie-parser'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const UID = '3c1e0b9f-6a43-4c1d-9a51-6f1f7f5e2a10'
vi.mock('../server/db/client', async () => ({
  schema: await import('../server/db/schema'),
  db: { select: () => {
    const q = { from: () => q, where: () => q, limit: async () => [{ id: UID, handle: 'quiz-abc', role: 'student', name: 'Ana', sessionEpoch: 0, cookiesVersionedAt: new Date(), ltiUserId: null }] }
    return q
  } },
}))
import { attachUser, issueUserCookie, USER_COOKIE } from '../server/middleware/currentUser'
import { parseUserCookie } from '../server/lib/sessionCookie'

let base = ''
let server: import('node:http').Server
beforeAll(async () => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  const app = express()
  app.use(cookieParser('test-cookie-secret'))
  app.use(attachUser)
  app.get('/issue', (_req, res) => { issueUserCookie(res, { id: UID, sessionEpoch: 0 }, { sameSite: 'lax', secure: false, maxAge: 60 * 60 * 1000 }); res.json({}) })
  // What every issuer set before versioning: the bare id, signed.
  app.get('/legacy', (_req, res) => { res.cookie(USER_COOKIE, UID, { signed: true, httpOnly: true }); res.json({}) })
  app.get('/who', (req, res) => { res.json({ uid: req.user?.id ?? null }) })
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

/** The Cookie header a browser would send back for a response's Set-Cookies. */
const pair = (r: Response) => r.headers.getSetCookie().map((l) => l.split(';')[0]).join('; ')
async function who(cookie: string) {
  const r = await fetch(`${base}/who`, { headers: { cookie } })
  return { uid: (await r.json() as { uid: string | null }).uid, res: r, setCookie: r.headers.getSetCookie() }
}

describe('identity cookie through cookie-parser', { timeout: 60_000 }, () => {
  it('an issued cookie comes back and signs the browser in, without a re-issue', async () => {
    const cookie = pair(await fetch(`${base}/issue`))
    expect(decodeURIComponent(cookie)).toMatch(new RegExp(`^asu_uid=s:\\{${UID}\\}\\.[^;]+; asu_uid_claims=s:v1\\.`))
    const r = await who(cookie)
    expect(r.uid).toBe(UID)
    expect(r.setCookie).toEqual([])
  })

  it('one changed character makes it anonymous', async () => {
    const cookie = decodeURIComponent(pair(await fetch(`${base}/issue`)))
    // Change the expiry digits inside the signed claims: the signature no longer matches.
    const tampered = cookie.replace(/(asu_uid_claims=s:v1\.[^.]+\.\d+\.)(\d)(\d+)\./, (_m, head: string, a: string, rest: string) => `${head}${a === '9' ? '8' : '9'}${rest}.`)
    expect(tampered).not.toBe(cookie)
    // Control: the same re-encoding of the untouched value still signs in.
    const encode = (c: string) => c.split('; ').map(encodeURI).join('; ')
    expect((await who(encode(cookie))).uid).toBe(UID)
    expect((await who(encode(tampered))).uid).toBeNull()
  })

  it('a pre-versioning signed bare id still signs in, and is replaced with a v1 cookie', async () => {
    const cookie = pair(await fetch(`${base}/legacy`))
    const r = await who(cookie)
    expect(r.uid).toBe(UID)
    const upgraded = decodeURIComponent(pair(r.res))
    expect(upgraded).toMatch(new RegExp(`^asu_uid=s:\\{${UID}\\}\\.`))
    const claims = /asu_uid_claims=s:([^;]+)/.exec(upgraded)![1].replace(/\.[^.]+$/, '') // drop the signature
    expect(parseUserCookie(claims)).toMatchObject({ kind: 'v1', uid: UID, epoch: 0 })
    expect((await who(pair(r.res))).uid).toBe(UID)
  })
})

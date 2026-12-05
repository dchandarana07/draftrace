/** The identity cookie expires on the server, can be revoked per account, and
 *  pre-versioning cookies are upgraded without signing anyone out (see
 *  server/lib/sessionCookie.ts). */
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import {
  LEGACY_GRACE_MS, cookieShapeVerdict, cookieUserVerdict, encodeUserCookie, issueUserCookie,
  legacyReissueOptions, parseUserCookie, readUserCookie,
} from '../server/lib/sessionCookie'

const fake = vi.hoisted(() => ({ batches: [] as unknown[][], queries: 0 }))
vi.mock('../server/db/client', async () => ({
  schema: await import('../server/db/schema'),
  db: { select: () => {
    const q = { from: () => q, where: () => q, limit: async () => { fake.queries += 1; return fake.batches.shift() ?? [] } }
    return q
  } },
}))
import { attachUser } from '../server/middleware/currentUser'

const UID = '0b9f3c1e-6a43-4c1d-9a51-6f1f7f5e2a10'
const HOUR = 60 * 60 * 1000
const NOW = Date.UTC(2026, 10, 17, 12)

function response() {
  return {
    cookie: vi.fn(), clearCookie: vi.fn(), setHeader: vi.fn(),
    status: vi.fn().mockReturnThis(), json: vi.fn(),
  }
}
/** A v1 claims value is sent the way this release issues it: the braced id
 *  in asu_uid plus the claims cookie. Anything else goes in asu_uid alone. */
async function hydrate(raw: unknown, row: Record<string, unknown> | null, req: Partial<Request> = {}) {
  fake.batches = row ? [[row]] : [[]]
  fake.queries = 0
  const v1 = typeof raw === 'string' ? parseUserCookie(raw) : null
  const signedCookies = v1?.kind === 'v1' ? { asu_uid: `{${v1.uid}}`, asu_uid_claims: raw } : { asu_uid: raw }
  const r = { signedCookies, ...req } as unknown as Request
  const res = response()
  const next = vi.fn()
  await attachUser(r, res as unknown as Response, next)
  expect(next).toHaveBeenCalledOnce()
  return { user: r.user, res, queries: fake.queries }
}
const v1 = (o: { epoch?: number; iat?: number; life?: number } = {}) =>
  encodeUserCookie({ uid: UID, epoch: o.epoch ?? 0, iatMs: o.iat ?? NOW - HOUR, expMs: (o.iat ?? NOW - HOUR) + (o.life ?? 24 * HOUR) })

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
})

describe('cookie format', () => {
  it('round-trips a versioned value and keeps legacy ids recognisable', () => {
    const raw = v1({ epoch: 3 })
    expect(parseUserCookie(raw)).toEqual({ kind: 'v1', uid: UID, epoch: 3, iat: Math.floor((NOW - HOUR) / 1000) * 1000, exp: Math.floor((NOW + 23 * HOUR) / 1000) * 1000 })
    expect(parseUserCookie(UID)).toEqual({ kind: 'legacy', uid: UID })
  })
  it.each([[false], [''], [undefined], ['v1.not-a-uuid.0.1.2'], ['v1.' + UID + '.0.1'], ['a.b'], ['x'.repeat(65)], [`{${UID}}`]])('refuses %s', (raw) => {
    expect(parseUserCookie(raw)).toBeNull()
  })
  it('a braced id is honoured only beside a claims cookie for the same id', () => {
    const claims = v1({ epoch: 3 })
    expect(readUserCookie({ asu_uid: `{${UID}}`, asu_uid_claims: claims })).toMatchObject({ kind: 'v1', uid: UID, epoch: 3 })
    expect(readUserCookie({ asu_uid: `{${UID.toUpperCase()}}`, asu_uid_claims: claims })).toMatchObject({ kind: 'v1', uid: UID })
    expect(readUserCookie({ asu_uid: `{${UID}}` })).toBeNull()
    expect(readUserCookie({ asu_uid: `{${UID}}`, asu_uid_claims: false })).toBeNull()
    expect(readUserCookie({ asu_uid: `{${UID}}`, asu_uid_claims: UID })).toBeNull()
    const other = '1b9f3c1e-6a43-4c1d-9a51-6f1f7f5e2a10'
    expect(readUserCookie({ asu_uid: `{${other}}`, asu_uid_claims: claims })).toBeNull()
    // A bare id is a legacy cookie whatever claims cookie sits beside it.
    expect(readUserCookie({ asu_uid: UID, asu_uid_claims: claims })).toEqual({ kind: 'legacy', uid: UID })
  })
  it('expires a cookie when the browser would have dropped it, not before', () => {
    const issued = parseUserCookie(v1({ iat: NOW - 24 * HOUR + 2 * 60_000, life: 24 * HOUR }))!
    expect(cookieShapeVerdict(issued, NOW)).toBe('ok')
    expect(cookieShapeVerdict(issued, NOW + 4 * 60_000)).toBe('expired')
  })
  it('refuses lifetimes no issuer grants and issue times in the future', () => {
    expect(cookieShapeVerdict(parseUserCookie(v1({ life: 31 * 24 * HOUR }))!, NOW)).toBe('malformed')
    expect(cookieShapeVerdict(parseUserCookie(v1({ iat: NOW + HOUR }))!, NOW)).toBe('malformed')
  })
})

describe('account checks', () => {
  it('a raised epoch revokes every earlier cookie', () => {
    expect(cookieUserVerdict(parseUserCookie(v1({ epoch: 0 }))!, { id: UID, sessionEpoch: 1 }, NOW)).toBe('revoked')
    expect(cookieUserVerdict(parseUserCookie(v1({ epoch: 1 }))!, { id: UID, sessionEpoch: 1 }, NOW)).toBe('ok')
  })
  it('legacy cookies upgrade inside the grace, and never after it or after a sign-out', () => {
    const legacy = parseUserCookie(UID)!
    const since = new Date(NOW - LEGACY_GRACE_MS + HOUR)
    expect(cookieUserVerdict(legacy, { id: UID, sessionEpoch: 0, cookiesVersionedAt: since }, NOW)).toBe('upgrade')
    expect(cookieUserVerdict(legacy, { id: UID, sessionEpoch: 0, cookiesVersionedAt: since }, NOW + 2 * HOUR)).toBe('legacy_expired')
    expect(cookieUserVerdict(legacy, { id: UID, sessionEpoch: 1, cookiesVersionedAt: new Date(NOW) }, NOW)).toBe('revoked')
  })
})

describe('issuing', () => {
  it('stamps the lifetime the browser is given and forces httpOnly + signed', () => {
    const res = response()
    issueUserCookie(res as unknown as Response, { id: UID, sessionEpoch: 2 }, { sameSite: 'none', secure: true, maxAge: 12 * HOUR }, NOW)
    const [[name, value, opts], [claimsName, claims, claimsOpts]] = res.cookie.mock.calls
    expect(name).toBe('asu_uid')
    expect(value).toBe(`{${UID}}`)
    expect(claimsName).toBe('asu_uid_claims')
    expect(parseUserCookie(claims)).toMatchObject({ uid: UID, epoch: 2, exp: NOW + 12 * HOUR })
    expect(readUserCookie({ asu_uid: value, asu_uid_claims: claims })).toMatchObject({ kind: 'v1', uid: UID, epoch: 2 })
    expect(opts).toMatchObject({ sameSite: 'none', secure: true, httpOnly: true, signed: true, maxAge: 12 * HOUR })
    expect(claimsOpts).toEqual(opts)
  })
  it('re-issues legacy LMS cookies as in-iframe cookies, so Canvas students stay signed in', () => {
    expect(legacyReissueOptions({ secure: true }, { handle: 'lti_x', ltiUserId: 'x' })).toEqual({ sameSite: 'none', secure: true, maxAge: 12 * HOUR })
    expect(legacyReissueOptions({ secure: true }, { handle: 'quiz-ab', ltiUserId: null })).toMatchObject({ sameSite: 'lax', maxAge: 24 * HOUR })
    expect(legacyReissueOptions({ secure: false }, { handle: 'instr_a', ltiUserId: null })).toMatchObject({ sameSite: 'lax', secure: false, maxAge: 30 * 24 * HOUR })
  })
})

describe('attachUser', () => {
  const row = { id: UID, handle: 'quiz-abc', role: 'student', name: 'Ana', sessionEpoch: 0, cookiesVersionedAt: new Date(NOW - HOUR), ltiUserId: null }

  it('admits a current cookie without re-issuing it', async () => {
    const { user, res } = await hydrate(v1(), row)
    expect(user).toEqual(row)
    expect(res.cookie).not.toHaveBeenCalled()
    expect(res.clearCookie).not.toHaveBeenCalled()
  })
  it('refuses an expired cookie before touching the database', async () => {
    const { user, res, queries } = await hydrate(v1({ iat: NOW - 25 * HOUR }), row)
    expect(user).toBeUndefined()
    expect(queries).toBe(0)
    expect(res.clearCookie).toHaveBeenCalledWith('asu_uid')
  })
  it('refuses a cookie issued before the account signed out everywhere', async () => {
    const { user, res } = await hydrate(v1({ epoch: 0 }), { ...row, sessionEpoch: 1 })
    expect(user).toBeUndefined()
    expect(res.clearCookie).toHaveBeenCalledWith('asu_uid')
  })
  it('upgrades a legacy cookie in place, keeping the LMS iframe attributes', async () => {
    const lti = { ...row, handle: 'lti_s_1234567', ltiUserId: 's' }
    const { user, res } = await hydrate(UID, lti, { secure: true })
    expect(user).toEqual(lti)
    const issued = Object.fromEntries(res.cookie.mock.calls.map(([n, v]) => [n, v]))
    expect(readUserCookie(issued)).toMatchObject({ kind: 'v1', uid: UID, epoch: 0 })
    for (const [, , opts] of res.cookie.mock.calls) expect(opts).toMatchObject({ sameSite: 'none', secure: true })
  })
  it('refuses a legacy cookie once its grace has passed', async () => {
    const { user } = await hydrate(UID, { ...row, cookiesVersionedAt: new Date(NOW - LEGACY_GRACE_MS - HOUR) })
    expect(user).toBeUndefined()
  })
})

describe('every issuer goes through issueUserCookie', () => {
  it('no route sets the identity cookie by hand', () => {
    const dir = path.resolve(__dirname, '../server')
    const files: string[] = []
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(d, e.name))
        else if (e.name.endsWith('.ts')) files.push(path.join(d, e.name))
      }
    }
    walk(dir)
    const offenders = files
      .filter((f) => !f.endsWith(path.join('lib', 'sessionCookie.ts')))
      .filter((f) => /\.cookie\(\s*(USER_COOKIE|['"]asu_uid['"])/.test(readFileSync(f, 'utf8')))
    expect(offenders).toEqual([])
  })
})

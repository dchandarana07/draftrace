/** Rolling back to the image before the versioned identity cookie must not
 *  lock anyone out (review finding: the old attachUser sent the dotted v1
 *  value to `users.id = $1`, Postgres refused it as a uuid, and every request
 *  answered 503 until the cookie expired).
 *
 *  `oldAttachUser` below is the previous image's middleware, copied from
 *  server/middleware/currentUser.ts as it was before the versioned cookie.
 *  Its control flow is unchanged; the differences are local stand-ins for
 *  its imports (db, log, adminBinding), comments dropped, type casts for the
 *  stub rows, and a bare select() for the instructor-code lookup (none of
 *  these accounts is an instructor, so it never runs). The users lookup, the
 *  part that matters, is verbatim. Its database is a stub that applies
 *  Postgres's own uuid input rule (string_to_uuid in src/backend/utils/adt/
 *  uuid.c: optional braces, 32 hex digits, an optional hyphen after any group
 *  of four) and fails with 22P02 like Postgres does. Cookies go through real
 *  express signing and cookie-parser, both images sharing one secret. */
import type { AddressInfo } from 'node:net'
import type { NextFunction, Request, Response } from 'express'
import express from 'express'
import cookieParser from 'cookie-parser'
import { and, eq, isNull, is, Param, SQL } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '../server/db/schema'

const A = '3c1e0b9f-6a43-4c1d-9a51-6f1f7f5e2a10'
const B = '7d2f1a0e-5b32-4b0c-8a40-5e0e6e4d1b21'
const ROWS: Record<string, Record<string, unknown>> = {
  [A]: { id: A, handle: 'quiz-aaa', role: 'student', name: 'Ana', sessionEpoch: 0, cookiesVersionedAt: new Date(), ltiUserId: null },
  [B]: { id: B, handle: 'quiz-bbb', role: 'student', name: 'Ben', sessionEpoch: 0, cookiesVersionedAt: new Date(), ltiUserId: null },
}

/** Postgres uuid_in, as a function: the canonical id, or a 22P02 error. */
function pgUuidIn(input: string): string {
  let s = input
  let braces = false
  if (s[0] === '{') { braces = true; s = s.slice(1) }
  let hex = ''
  for (let i = 0; i < 16; i++) {
    if (!/^[0-9a-fA-F]{2}/.test(s)) throw Object.assign(new Error(`invalid input syntax for type uuid: "${input}"`), { code: '22P02' })
    hex += s.slice(0, 2).toLowerCase()
    s = s.slice(2)
    if (s[0] === '-' && i % 2 === 1 && i < 15) s = s.slice(1)
  }
  if (braces) {
    if (s[0] !== '}') throw Object.assign(new Error(`invalid input syntax for type uuid: "${input}"`), { code: '22P02' })
    s = s.slice(1)
  }
  if (s !== '') throw Object.assign(new Error(`invalid input syntax for type uuid: "${input}"`), { code: '22P02' })
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function paramsOf(cond: unknown, out: unknown[] = []): unknown[] {
  if (!is(cond, SQL)) return out
  for (const c of (cond as unknown as { queryChunks: unknown[] }).queryChunks) {
    if (is(c, Param)) out.push((c as Param).value)
    else if (is(c, SQL)) paramsOf(c, out)
  }
  return out
}

/** Both images' `db`: a users lookup by id with Postgres's cast rule. */
const seen = vi.hoisted(() => ({ params: [] as unknown[] }))
function fakeDb() {
  return {
    select: () => {
      let table: unknown
      let cond: unknown
      const q = {
        from: (t: unknown) => { table = t; return q },
        where: (c: unknown) => { cond = c; return q },
        limit: async () => {
          if (table !== schema.users) return [{ id: 'code' }] // instructorCodes: none of these accounts are instr_
          const [v] = paramsOf(cond)
          seen.params.push(v)
          const row = ROWS[pgUuidIn(String(v))]
          return row ? [row] : []
        },
      }
      return q
    },
  }
}
vi.mock('../server/db/client', async () => ({ schema: await import('../server/db/schema'), db: fakeDb() }))
import { attachUser as newAttachUser } from '../server/middleware/currentUser'
import { USER_CLAIMS_COOKIE, USER_COOKIE, encodeUserCookie, issueUserCookie } from '../server/lib/sessionCookie'

// ---- the previous image, verbatim apart from imports --------------------
const db = fakeDb()
const log = { error: (..._a: unknown[]) => {} }
const ADMIN_HANDLE = 'pilot-instructor'
const ADMIN_COOKIE = 'asu_admin'
const DEMO_COOKIE = 'asu_demo'
const adminBinding = (): string | null => null
async function oldAttachUser(req: Request, res: Response, next: NextFunction) {
  const ds = req.signedCookies?.[DEMO_COOKIE]
  const canned = process.env.DEMO_SESSION_ID
  req.demoSession = typeof ds === 'string' && ds && canned && ds === canned ? ds : null
  const uid = req.signedCookies?.[USER_COOKIE]
  if (!uid) return next()
  try {
    const rows = await db.select().from(schema.users).where(eq(schema.users.id, uid)).limit(1)
    if (rows[0]) {
      req.user = rows[0] as never
      if (rows[0].handle === ADMIN_HANDLE) {
        const binding = adminBinding()
        if (!binding || req.signedCookies?.[ADMIN_COOKIE] !== binding) {
          req.user = undefined
          res.clearCookie(USER_COOKIE)
          res.clearCookie(ADMIN_COOKIE)
        }
      }
      if (String(rows[0].handle).startsWith('instr_')) {
        const [active] = await db
          .select()
          .from(schema.instructorCodes)
          .where(and(eq(schema.instructorCodes.userId, rows[0].id as string), isNull(schema.instructorCodes.revokedAt)))
          .limit(1)
        if (!active) { req.user = undefined; res.clearCookie(USER_COOKIE) }
      }
    }
    else res.clearCookie(USER_COOKIE)
  } catch (err) {
    req.user = undefined
    req.demoSession = null
    log.error('auth_hydrate_failed', { err })
    res.setHeader('Retry-After', '3')
    res.status(503).json({ error: 'Sign-in is temporarily unavailable. Please retry.', code: 'auth_unavailable' })
    return
  }
  next()
}
// --------------------------------------------------------------------------

const SECRET = 'shared-cookie-secret'
let oldBase = ''
let newBase = ''
const servers: import('node:http').Server[] = []
async function listen(app: express.Express) {
  const server = await new Promise<import('node:http').Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  servers.push(server)
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
beforeAll(async () => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  const prev = express()
  prev.use(cookieParser(SECRET))
  prev.use(oldAttachUser)
  // What the previous image's issuers set: the bare id, signed.
  prev.get('/signin/:id', (req, res) => { res.cookie(USER_COOKIE, req.params.id, { signed: true, httpOnly: true }); res.json({}) })
  prev.get('/who', (req, res) => { res.json({ uid: req.user?.id ?? null }) })
  oldBase = await listen(prev)

  const next = express()
  next.use(cookieParser(SECRET))
  next.use(newAttachUser)
  next.get('/issue/:id', (req, res) => {
    issueUserCookie(res, { id: String(req.params.id), sessionEpoch: 0 }, { sameSite: req.query.lti ? 'none' : 'lax', secure: !!req.query.lti, maxAge: 60 * 60 * 1000 })
    res.json({})
  })
  // The design this replaces: the v1 value in asu_uid itself.
  next.get('/issue-v1-in-uid', (_req, res) => {
    const now = Date.now()
    res.cookie(USER_COOKIE, encodeUserCookie({ uid: A, epoch: 0, iatMs: now, expMs: now + 3_600_000 }), { signed: true, httpOnly: true })
    res.json({})
  })
  next.get('/who', (req, res) => { res.json({ uid: req.user?.id ?? null }) })
  newBase = await listen(next)
})
afterAll(() => Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r())))))

/** name=value pairs a browser would send back, from a response. */
function jar(r: Response | globalThis.Response, keep: Record<string, string> = {}) {
  const out = { ...keep }
  for (const line of (r as globalThis.Response).headers.getSetCookie()) {
    const [pair] = line.split(';')
    const i = pair.indexOf('=')
    out[pair.slice(0, i)] = pair.slice(i + 1)
  }
  return out
}
const header = (j: Record<string, string>) => Object.entries(j).map(([k, v]) => `${k}=${v}`).join('; ')
async function who(base: string, j: Record<string, string>) {
  const r = await fetch(`${base}/who`, { headers: { cookie: header(j) } })
  return { status: r.status, body: await r.json() as { uid?: string | null; code?: string }, res: r }
}

describe('rollback to the previous image', { timeout: 60_000 }, () => {
  it('the previous image signs in a browser holding this release\'s cookies', async () => {
    const j = jar(await fetch(`${newBase}/issue/${A}`))
    expect(Object.keys(j).sort()).toEqual([USER_COOKIE, USER_CLAIMS_COOKIE].sort())
    seen.params = []
    const r = await who(oldBase, j)
    expect(r.status).toBe(200)
    expect(r.body.uid).toBe(A)
    // What it sent to Postgres is a uuid by Postgres's own input rule.
    expect(seen.params).toHaveLength(1)
    expect(pgUuidIn(String(seen.params[0]))).toBe(A)
  })

  it('control: the previous design (v1 in asu_uid) is what 503s there', async () => {
    const j = jar(await fetch(`${newBase}/issue-v1-in-uid`))
    const r = await who(oldBase, j)
    expect(r.status).toBe(503)
    expect(r.body.code).toBe('auth_unavailable')
  })

  it('both cookies carry the same attributes, so an LMS iframe gets both', async () => {
    const r = await fetch(`${newBase}/issue/${A}?lti=1`)
    const lines = r.headers.getSetCookie()
    expect(lines).toHaveLength(2)
    for (const l of lines) expect(l).toMatch(/SameSite=None/i)
    for (const l of lines) expect(l).toMatch(/Secure/)
    for (const l of lines) expect(l).toMatch(/HttpOnly/)
  })
})

describe('this release reading its own cookies', { timeout: 60_000 }, () => {
  it('the pair signs in without a re-issue', async () => {
    const j = jar(await fetch(`${newBase}/issue/${A}`))
    const r = await who(newBase, j)
    expect(r.body.uid).toBe(A)
    expect(r.res.headers.getSetCookie()).toEqual([])
  })

  it('dropping the claims cookie does not fall back to a legacy cookie (no expiry downgrade)', async () => {
    const j = jar(await fetch(`${newBase}/issue/${A}`))
    delete j[USER_CLAIMS_COOKIE]
    const r = await who(newBase, j)
    expect(r.status).toBe(200)
    expect(r.body.uid).toBeNull()
  })

  it('a claims cookie for another account does not open this one', async () => {
    const a = jar(await fetch(`${newBase}/issue/${A}`))
    const b = jar(await fetch(`${newBase}/issue/${B}`))
    const r = await who(newBase, { [USER_COOKIE]: a[USER_COOKIE], [USER_CLAIMS_COOKIE]: b[USER_CLAIMS_COOKIE] })
    expect(r.body.uid).toBeNull()
  })

  it('rolling forward again: a bare id the previous image issued, beside a stale claims cookie, still signs in and is upgraded', async () => {
    const stale = jar(await fetch(`${newBase}/issue/${A}`))
    // During the rollback the previous image signs this browser in as B.
    const j = jar(await fetch(`${oldBase}/signin/${B}`), stale)
    expect(j[USER_CLAIMS_COOKIE]).toBe(stale[USER_CLAIMS_COOKIE])
    const r = await who(newBase, j)
    expect(r.status).toBe(200)
    expect(r.body.uid).toBe(B)
    const upgraded = jar(r.res, j)
    expect(decodeURIComponent(upgraded[USER_COOKIE])).toMatch(new RegExp(`^s:\\{${B}\\}\\.`))
    expect((await who(newBase, upgraded)).body.uid).toBe(B)
    // And the previous image still reads the upgraded cookie.
    expect((await who(oldBase, upgraded)).body.uid).toBe(B)
  })
})

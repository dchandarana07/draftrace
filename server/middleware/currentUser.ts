import type { Request, Response, NextFunction } from 'express'
import { createHash } from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import { db, schema } from '../db/client'
import type { User } from '../db/schema'
import { log } from '../lib/log'
import {
  USER_COOKIE, cookieShapeVerdict, cookieUserVerdict, issueUserCookie, legacyReissueOptions, readUserCookie,
} from '../lib/sessionCookie'

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: User
      /** Session id an anonymous demo/try cookie authorizes read-only GET of. */
      demoSession?: string | null
    }
  }
}

export { USER_COOKIE, issueUserCookie }
/** Companion to an admin sign-in: binds it to the current ADMIN_LOGIN_TOKEN so
 *  rotating the token ends live admin sessions (they are otherwise valid until
 *  the 30-day cookie expires, or until COOKIE_SECRET is rotated for everyone). */
export const ADMIN_COOKIE = 'asu_admin'
export function adminBinding(): string | null {
  const token = process.env.ADMIN_LOGIN_TOKEN
  if (!token || token.length < 24) return null
  return createHash('sha256').update('drafttrace-admin-binding:' + token).digest('hex').slice(0, 32)
}
// Signed cookie whose VALUE is the one session id an anonymous visitor may read.
// Only the canned demo session (DEMO_SESSION_ID) is honoured: guests no longer
// get the instructor report of their own writing, and cookies minted for that
// retired flow must stop working too.
export const DEMO_COOKIE = 'asu_demo'

/** Hydrate authenticated identity; dependency outages are retryable, never anonymous. */
export async function attachUser(req: Request, res: Response, next: NextFunction) {
  const ds = req.signedCookies?.[DEMO_COOKIE]
  const canned = process.env.DEMO_SESSION_ID
  req.demoSession = typeof ds === 'string' && ds && canned && ds === canned ? ds : null
  const raw = req.signedCookies?.[USER_COOKIE]
  if (!raw) return next()
  // Expiry and shape need no database (see lib/sessionCookie.ts): a dead
  // cookie resolves to anonymous before the users query.
  const now = Date.now()
  // asu_uid plus its claims cookie (two cookies so a rollback can still read asu_uid).
  const cookie = readUserCookie(req.signedCookies)
  const shape = cookie ? cookieShapeVerdict(cookie, now) : 'malformed'
  if (!cookie || shape !== 'ok') {
    // An expired cookie is routine (a browser that slept past it); the rest
    // are values this server's issuers never produce.
    ;(shape === 'expired' ? log.debug : log.info)('session_cookie_refused', { reason: shape })
    res.clearCookie(USER_COOKIE)
    return next()
  }
  try {
    const rows = await db.select().from(schema.users).where(eq(schema.users.id, cookie.uid)).limit(1)
    const verdict = rows[0] ? cookieUserVerdict(cookie, rows[0], now) : null
    if (verdict === 'revoked' || verdict === 'legacy_expired') {
      // Signed out everywhere (epoch raised), or a pre-versioning cookie past
      // its grace: the account still exists, this cookie no longer opens it.
      log.info('session_cookie_refused', { reason: verdict, uid: rows[0].id })
      res.clearCookie(USER_COOKIE)
    } else if (rows[0]) {
      req.user = rows[0]
      if (rows[0].handle === ADMIN_HANDLE) {
        const binding = adminBinding()
        if (!binding || req.signedCookies?.[ADMIN_COOKIE] !== binding) {
          req.user = undefined
          res.clearCookie(USER_COOKIE)
          res.clearCookie(ADMIN_COOKIE)
        }
      }
      // Instructor accounts issued from the admin page: revoking the sign-in
      // code must end the session too, not just future sign-ins — otherwise
      // a revoked instructor keeps reading reports until the cookie expires.
      if (rows[0].handle.startsWith('instr_')) {
        const [active] = await db
          .select({ id: schema.instructorCodes.id })
          .from(schema.instructorCodes)
          .where(and(eq(schema.instructorCodes.userId, rows[0].id), isNull(schema.instructorCodes.revokedAt)))
          .limit(1)
        if (!active) { req.user = undefined; res.clearCookie(USER_COOKIE) }
      }
      // A pre-versioning cookie inside its grace, on an account every check
      // above still admits: honour it and replace it, with the attributes
      // this kind of account is issued with today.
      if (verdict === 'upgrade' && req.user) issueUserCookie(res, rows[0], legacyReissueOptions(req, rows[0]), now)
    }
    // Cookie references a user that no longer exists (e.g. DB reseed): clear it
    // so the visitor cleanly resolves to anon instead of a half-dead state.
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

/** Use on routes that strictly require a logged-in user. */
export function requireUser(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ error: 'not logged in' })
    return
  }
  next()
}

/** Use on routes that strictly require an instructor. */
export function requireInstructor(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ error: 'not logged in' })
    return
  }
  if (req.user.role !== 'instructor') {
    res.status(403).json({ error: 'instructor only' })
    return
  }
  next()
}

/**
 * Instructor, OR an anonymous visitor whose demo cookie names the canned demo
 * session (GET only). The cookie authorizes nothing beyond that one id.
 */
export function instructorOrDemoSession(req: Request, res: Response, next: NextFunction) {
  if (req.user?.role === 'instructor') return next()
  if (req.demoSession && req.method === 'GET' && req.params.id === req.demoSession) return next()
  if (!req.user) {
    res.status(401).json({ error: 'not logged in' })
    return
  }
  res.status(403).json({ error: 'instructor only' })
}

/** The one account the ADMIN_LOGIN_TOKEN signs in as: it issues instructor
 *  codes and sees every assignment; ordinary instructors see only their own. */
export const ADMIN_HANDLE = 'pilot-instructor'
export function isAdmin(user: { handle?: string; role?: string } | null | undefined): boolean {
  return !!user && user.role === 'instructor' && user.handle === ADMIN_HANDLE
}
export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.user) { res.status(401).json({ error: 'sign in required' }); return }
  if (!isAdmin(req.user)) { res.status(403).json({ error: 'admin only' }); return }
  next()
}

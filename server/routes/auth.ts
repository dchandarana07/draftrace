import express, { Router } from 'express'
import { createHash, timingSafeEqual } from 'node:crypto'
import rateLimit from 'express-rate-limit'
import { eq, sql } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { ADMIN_COOKIE, ADMIN_HANDLE, adminBinding, isAdmin, issueUserCookie } from '../middleware/currentUser'
import { clearUserCookie } from '../lib/sessionCookie'
import { log } from '../lib/log'
import { openRouterConfig } from '../lib/askAiProtocol'
import { demoContactEmail, demoEnabled, demoExampleEnabled } from './demo'

const router = Router()

const COOKIE_OPTS = {
  httpOnly: true,
  sameSite: 'lax' as const,
  signed: true,
  secure: process.env.NODE_ENV === 'production',
  maxAge: 1000 * 60 * 60 * 24 * 30, // 30 days
}

/**
 * Dev-only "log in as": creates the user if needed, sets the cookie.
 *   GET /api/auth/dev-login?handle=alice&role=instructor
 * For development convenience. Real auth (magic link / OIDC) replaces this later.
 */

/**
 * Token-gated instructor login for standalone deployments (the pilot box has
 * no Canvas/LTI and dev-login is rightly disabled in production). Enabled ONLY
 * when ADMIN_LOGIN_TOKEN is set in the environment; the token is a long random
 * secret that lives in the deployment's environment and is shared by exactly the people running
 * the quiz.
 *   GET  /api/auth/admin-login          → a plain form (the token is typed, never in a URL)
 *   POST /api/auth/admin-login {token}  → instructor cookie, redirect /instructor
 *   (GET ?token=… still works for scripts, but the token then lands in the
 *   proxy's access log and the browser history — prefer the form.)
 */
/** The sign-in page. `message` (a fixed string from this file, never request
 *  text) is shown above the field after a refused or rate-limited attempt, so
 *  a typo leads back to the form instead of a raw JSON page. */
export function adminForm(message?: string): string {
  const alert = message
    ? `<p role="alert" style="margin:0 0 1rem;padding:.6rem .75rem;border:1px solid #fecaca;border-radius:.5rem;background:#fef2f2;color:#991b1b;font-size:.95rem;line-height:1.4">${message}</p>`
    : ''
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Instructor sign-in</title></head>' +
    '<body style="margin:0;font-family:system-ui,sans-serif;color:#0f172a;background:#fff">' +
    '<main style="box-sizing:border-box;max-width:26rem;margin:0 auto;padding:3rem 1rem">' +
    '<h1 style="font-size:1.25rem;margin:0 0 1rem">Instructor sign-in</h1>' +
    alert +
    '<form method="post" action="/api/auth/admin-login">' +
    '<label for="token" style="display:block;font-size:.95rem;font-weight:600;margin-bottom:.4rem">Sign-in code</label>' +
    '<input id="token" name="token" type="password" autocomplete="current-password" autocapitalize="off" spellcheck="false" required autofocus' +
    ' style="box-sizing:border-box;width:100%;padding:.7rem;border:1px solid #94a3b8;border-radius:.5rem;font-size:1rem">' +
    '<button type="submit" style="margin-top:.75rem;width:100%;padding:.7rem;border:0;border-radius:.5rem;background:#2563eb;color:#fff;font-size:1rem;cursor:pointer">Sign in</button>' +
    '</form></main></body></html>'
}
const ADMIN_FORM = adminForm()
export const SIGNIN_REFUSED_MESSAGE = 'That sign-in code was not accepted. Check it and try again. A code that was replaced or revoked no longer works; ask your administrator for a new one.'
export const SIGNIN_LIMITED_MESSAGE = 'Too many sign-in attempts. Wait 15 minutes, then try again.'

/** A browser form post (the page above) or a browser navigation: answer
 *  with the page. Scripts and fetch callers (Accept: *\/* or JSON) keep the
 *  JSON answers. Read from headers only: the limiter runs before the body
 *  parser. Defensive, so a request without headers is a script. */
export function wantsSignInPage(req: { headers?: Record<string, unknown> }): boolean {
  const h = req.headers ?? {}
  const type = String(h['content-type'] ?? '').toLowerCase()
  if (type.startsWith('application/x-www-form-urlencoded')) return true
  const accept = String(h.accept ?? '').toLowerCase()
  return accept.includes('text/html')
}
/** Code sign-in (the admin token and the instructor codes it issues) exists
 *  only when ADMIN_LOGIN_TOKEN is set and long enough. Read per request so
 *  GET /me and the route itself can never disagree. */
export const codeSignInEnabled = () => (process.env.ADMIN_LOGIN_TOKEN?.length ?? 0) >= 24
const adminLogin = async (req: import('express').Request, res: import('express').Response) => {
  const expected = process.env.ADMIN_LOGIN_TOKEN
  if (!expected || !codeSignInEnabled()) {
    // Absent or weak configuration = the route does not exist. A short token
    // would make this a brute-forceable role-granting endpoint.
    res.status(404).json({ error: 'not found' })
    return
  }
  const got = String((req.body as { token?: unknown } | undefined)?.token ?? req.query.token ?? '')
  if (!got && req.method === 'GET') { res.type('html').send(ADMIN_FORM); return }
  const a = Buffer.from(got)
  const b = Buffer.from(expected)
  if (a.length === b.length && timingSafeEqual(a, b)) {
    // The admin: issues instructor codes, sees everything.
    const handle = ADMIN_HANDLE
    let user = (
      await db.select().from(schema.users).where(eq(schema.users.handle, handle)).limit(1)
    )[0]
    if (!user) {
      ;[user] = await db
        .insert(schema.users)
        .values({ handle, name: 'Instructor', role: 'instructor' })
        .returning()
    }
    log.info('signin', { uid: user.id, kind: 'admin', ip: req.ip })
    issueUserCookie(res, user, COOKIE_OPTS)
    res.cookie(ADMIN_COOKIE, adminBinding(), COOKIE_OPTS)
    res.redirect('/instructor')
    return
  }
  // An instructor sign-in code (issued from /instructor/accounts): only its
  // hash is stored; a revoked code is refused like a wrong one.
  if (got.length >= 24) {
    const hash = createHash('sha256').update(got).digest('hex')
    const [row] = await db
      .select({ code: schema.instructorCodes, user: schema.users })
      .from(schema.instructorCodes)
      .innerJoin(schema.users, eq(schema.users.id, schema.instructorCodes.userId))
      .where(eq(schema.instructorCodes.codeHash, hash))
      .limit(1)
    if (row && !row.code.revokedAt && row.user.role === 'instructor') {
      await db.update(schema.instructorCodes).set({ lastUsedAt: new Date() }).where(eq(schema.instructorCodes.id, row.code.id))
      log.info('signin', { uid: row.user.id, kind: 'instructor-code', ip: req.ip })
      issueUserCookie(res, row.user, COOKIE_OPTS)
      res.redirect('/instructor')
      return
    }
  }
  log.warn('signin_rejected', { ip: req.ip })
  if (wantsSignInPage(req)) {
    res.status(403).type('html').send(adminForm(SIGNIN_REFUSED_MESSAGE))
    return
  }
  res.status(403).json({ error: 'forbidden' })
}
// Codes are 32 random bytes, but a brute-force loop still deserves a wall.
const signinLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    if (wantsSignInPage(req)) {
      res.status(429).type('html').send(adminForm(SIGNIN_LIMITED_MESSAGE))
      return
    }
    res.status(429).json({ error: 'too many attempts' })
  },
})
router.get('/admin-login', (req, res, next) => (req.query.token ? signinLimiter(req, res, next) : next()), adminLogin)
router.post('/admin-login', signinLimiter, express.urlencoded({ extended: false }), adminLogin)

router.get('/dev-login', async (req, res) => {
  // Dev convenience ONLY — a public role-granting endpoint must never exist in
  // production (any visitor could mint an instructor cookie and read every
  // submission). Real auth is the LTI launch.
  if (process.env.NODE_ENV === 'production') {
    res.status(404).json({ error: 'not found' })
    return
  }
  const handle = String(req.query.handle ?? '').trim().toLowerCase()
  const role = req.query.role === 'instructor' ? 'instructor' : 'student'
  if (!handle || !/^[a-z0-9_-]{2,32}$/.test(handle)) {
    res.status(400).json({ error: 'handle must be 2–32 chars, [a-z0-9_-]' })
    return
  }

  const existing = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.handle, handle))
    .limit(1)

  let user = existing[0]
  if (!user) {
    const inserted = await db
      .insert(schema.users)
      .values({ handle, name: handle.charAt(0).toUpperCase() + handle.slice(1), role })
      .returning()
    user = inserted[0]
  } else if (user.role !== role) {
    const updated = await db
      .update(schema.users)
      .set({ role })
      .where(eq(schema.users.id, user.id))
      .returning()
    user = updated[0]
  }

  issueUserCookie(res, user, COOKIE_OPTS)
  const redirect = String(req.query.redirect ?? '/')
  res.redirect(redirect)
})

// codeSignIn: whether /api/auth/admin-login exists on this deployment, so the
// signed-out instructor page can offer "Sign in with a code" (or not) without
// probing the route. A capability flag, not a secret: the route itself already
// answers 200 or 404 to anyone.
// askAiAvailable: whether Ask AI has a provider on this deployment, the same
// predicate routes/chat.ts uses before refusing with 503 ai_not_configured
// (the create-quiz dialog then starts Ask AI at Off). Also a capability flag,
// not a secret: GET /api/chat/:sid already reports it as ai.available.
// demo / demoExample: whether the public demo exists here (DEMO_ENABLED) and
// whether its finished example is configured (DEMO_SESSION_ID), so the
// signed-out home can show the demo chooser or a plain "open it from your
// course" page. Capability flags, not secrets: /api/demo answers 404 or not
// to anyone.
// contactEmail: the address the demo's "request a live demo" link uses
// (DEMO_CONTACT_EMAIL); omitted when the demo is off or none is set, and the
// page then shows no contact link.
router.get('/me', (req, res) => {
  const flags = {
    codeSignIn: codeSignInEnabled(),
    askAiAvailable: openRouterConfig(process.env) !== null,
    demo: demoEnabled(),
    demoExample: demoExampleEnabled(),
    contactEmail: demoContactEmail() ?? undefined,
  }
  if (!req.user) {
    res.json({ user: null, ...flags })
    return
  }
  res.json({ user: req.user, admin: isAdmin(req.user), ...flags })
})

/**
 * Sign out. Clearing the browser's cookie is not enough on its own: a copy of
 * it (another browser, a shared machine) would keep working. So sign-out also
 * raises the account's session epoch, which ends every cookie issued to it
 * (lib/sessionCookie.ts), on every browser.
 *
 * Except the shared admin account: ADMIN_LOGIN_TOKEN is shared by everyone
 * running a pilot, so one of them signing out must not sign the others out
 * mid-class. Its sessions end with the cookie's 30 days, or at once for
 * everyone when the token is rotated (asu_admin binding in currentUser.ts).
 */
router.post('/logout', async (req, res) => {
  if (req.user && req.user.handle !== ADMIN_HANDLE) {
    try {
      await db.update(schema.users)
        .set({ sessionEpoch: sql`${schema.users.sessionEpoch} + 1` })
        .where(eq(schema.users.id, req.user.id))
    } catch (err) {
      // This browser is still signed out below; say so in the log, since the
      // other browsers are not.
      log.error('signout_epoch_failed', { uid: req.user.id, err })
    }
  }
  clearUserCookie(res)
  res.clearCookie(ADMIN_COOKIE)
  res.json({ ok: true })
})

export default router

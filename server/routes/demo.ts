import { Router } from 'express'
import { randomBytes } from 'node:crypto'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { eq } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { DEMO_COOKIE, issueUserCookie } from '../middleware/currentUser'
import { GUEST_HANDLE_PREFIX } from '../lib/courseAccess'

/**
 * Public, no-login demo surfaces:
 *   GET /api/demo/launch        read-only: view ONE canned session (Hannah).
 *   GET /api/demo/try           mint an ephemeral guest student, drop into the
 *                               editor so a visitor can write and be recorded.
 *   GET /api/demo/inspect/:id   retired (410): visitors cannot run the analysis
 *                               on their own writing.
 */
const router = Router()

/**
 * Whether the public demo exists on this deployment. DEMO_ENABLED defaults to
 * OFF (unset = off): with the demo on, any visitor can create guest student
 * accounts in the database, so a host has to ask for it with DEMO_ENABLED=1.
 * The pilot host (PILOT_MODE=1) never has it. Read per call, so the mount in index.ts, GET /api/auth/me and
 * the routes below can never disagree.
 */
export function demoEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.PILOT_MODE === '1') return false
  const v = (env.DEMO_ENABLED ?? '').trim().toLowerCase()
  return ['1', 'true', 'on', 'yes'].includes(v)
}

/** Whether "explore a finished example" can work: the demo is on and a
 *  canned session is configured. */
export function demoExampleEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return demoEnabled(env) && !!env.DEMO_SESSION_ID?.trim()
}

/** The address the demo's "request a live demo" link writes to
 *  (DEMO_CONTACT_EMAIL). Null when the demo is off, or when the value is unset
 *  or not a plain address: the page then shows no contact link. */
export function demoContactEmail(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!demoEnabled(env)) return null
  const v = (env.DEMO_CONTACT_EMAIL ?? '').trim()
  return /^[^\s@<>"'?&]+@[^\s@<>"'?&]+\.[^\s@<>"'?&]+$/.test(v) ? v : null
}

// Belt and braces: index.ts mounts this router only when the demo is on, but
// a route that mints identities should also refuse on its own.
router.use((_req, res, next) => {
  if (!demoEnabled()) {
    res.status(404).json({ error: 'not found' })
    return
  }
  next()
})

const COOKIE_OPTS = {
  httpOnly: true as const,
  sameSite: 'lax' as const,
  signed: true as const,
  secure: process.env.NODE_ENV === 'production',
  maxAge: 1000 * 60 * 60 * 24, // 24h
}

/** Read-only: scope the demo cookie to the one canned session and open it.
 *  `?nav=client` returns JSON {to} instead of a 302 so the SPA can navigate
 *  with history.replace — keeping the browser Back button sane. */
router.get('/launch', (req, res) => {
  const sid = process.env.DEMO_SESSION_ID
  if (!sid) {
    res.status(404).json({ error: 'demo not configured' })
    return
  }
  res.cookie(DEMO_COOKIE, sid, COOKIE_OPTS)
  const to = `/instructor/sessions/${sid}?demo=1`
  if (req.query.nav === 'client') {
    res.json({ to })
    return
  }
  res.redirect(to)
})

/** Guest sign-in is rate-limited per IP so it can't be used to spam the users table. */
const guestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  // req.ip is the real client behind our proxy (trust proxy 1); ipKeyGenerator
  // collapses IPv6 to a /56 so one address can't rotate through a subnet.
  keyGenerator: (req) => (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
})

/**
 * Never replace a real identity. A GET, so any link or cross-site top-level
 * navigation can reach it: minting here for an LTI student, a quiz-link
 * student mid-attempt or a signed-in instructor would swap their cookie for a
 * new guest (and split a quiz attempt). They go to "/" with who they are.
 * An existing guest is replaced only by the Landing's own fetch
 * (`nav=client`, its "start over" after a confirmation); a link (no
 * nav=client, or a browser-reported navigation) sends them back to the
 * chooser, which offers to resume. Browsers that send no Sec-Fetch-Mode can
 * still be sent here with nav=client by a link; that replaces only a guest.
 */
function keepSignedIn(req: import('express').Request, res: import('express').Response, next: () => void) {
  const user = req.user
  if (!user) { next(); return }
  const guest = typeof user.handle === 'string' && user.handle.startsWith(GUEST_HANDLE_PREFIX)
  // A browser that says this is a page navigation (Sec-Fetch-Mode) is a
  // link, even with nav=client in it; the chooser's own fetch is not.
  const navigation = req.headers['sec-fetch-mode'] === 'navigate'
  if (guest && req.query.nav === 'client' && !navigation) { next(); return }
  if (navigation) { res.redirect('/'); return }
  if (req.query.nav === 'client') {
    res.json({ to: '/', signedIn: true })
    return
  }
  res.redirect('/')
}

/** Public "Try it now": create a throwaway guest student and drop them in the editor. */
router.get('/try', keepSignedIn, guestLimiter, async (req, res) => {
  const handle = 'guest-' + randomBytes(6).toString('hex')
  const [user] = await db
    .insert(schema.users)
    .values({ handle, name: 'Guest writer', role: 'student' })
    .returning()
  issueUserCookie(res, user, COOKIE_OPTS)
  // `?nav=client`: the Landing fetches this and then history.REPLACEs itself
  // with the target, so the browser Back button leaves the demo cleanly
  // instead of bouncing between two states of "/".
  if (req.query.nav === 'client') {
    res.json({ to: '/write' })
    return
  }
  res.redirect('/write')
})

/** Retired: guests used to open the instructor report of their own writing.
 *  The analysis of a visitor's own text is now available on request only
 *  (the demo shows a "request a live demo" contact instead). */
router.get('/inspect/:id', (_req, res) => {
  res.status(410).json({ error: 'Analysis of your own writing is available on request.', code: 'demo_inspect_retired' })
})

export default router

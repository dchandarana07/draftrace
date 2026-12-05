/**
 * Anonymous quiz access — the pilot's entry path.
 *
 * The class sees a neutral link/QR on the projector. Clicking it must get a
 * student writing in seconds with NO account, NO roster, NO LTI: possession
 * of the entry token is the access grant. Identity is exactly what the
 * meeting decided: the student types their full name as part of the quiz —
 * nothing else is collected (no ASU ID, no email, no OAuth).
 *
 *   GET  /api/quiz/:token         quiz info (questions withheld until open)
 *   POST /api/quiz/:token/enter   mint/reuse an anonymous identity cookie
 *   POST /api/quiz/:token/start   record the typed name, start (or resume)
 *                                 the timed attempt — the clock starts HERE
 *
 * Unpublishing a quiz (or moving its unlockAt forward) stops NEW starts only.
 * An attempt already under way resumes after a reload and can be submitted
 * until its own deadline; see quizAttemptAccess in lib/assignmentGate.
 */
import { Router } from 'express'
import { randomBytes } from 'node:crypto'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { and, desc, eq } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { issueUserCookie } from '../middleware/currentUser'
import { openQuizAttemptAccess, quizAttemptAccess, windowState, type QuizAttemptAccess } from '../lib/assignmentGate'
import { deadlineFor } from './sessions'
import { getSchema } from '@tiptap/core'
import { extensions } from '../../src/editor/extensions'
import { templateDoc } from '../../src/lib/quizTemplate'
import { log } from '../lib/log'
import { nameForm, sameTypedName } from '../lib/typedName'
import { askAiSetting, normalizeAiLevel } from '../../src/lib/aiLevel'
import { NOTICE_VERSION, isNoticeVariant } from '../../src/lib/dataNotice'
import { noticeColumnsForNewSession } from '../lib/noticeRecord'

const pmSchema = getSchema(extensions)

const router = Router()

// The identity cookie is marked Secure whenever the request itself came over
// HTTPS (req.secure honours Caddy's X-Forwarded-Proto under trust proxy) —
// so on the real host it never travels in the clear, while a raw-IP HTTP
// rehearsal still works. A static `secure: true` in production silently
// broke every plain-HTTP rehearsal from another machine (the first real-
// browser run from the RTX box got 401s on every call).
const cookieOpts = (req: import('express').Request) => ({
  httpOnly: true as const,
  sameSite: 'lax' as const,
  signed: true as const,
  secure: req.secure,
  maxAge: 1000 * 60 * 60 * 24, // 24h — outlives the quiz, not the semester
})

/**
 * A whole classroom sits behind one campus NAT, so this limit is per-IP but
 * sized for a room, not a person: 300/hour. (The demo's 40/hour limiter would
 * have locked out half the class — measured, not hypothetical.) The token
 * itself is the real gate; this only blunts abuse of the user-minting path.
 */
// Sized for a WHOLE CLASS behind one campus NAT address, with reloads,
// "Not me" switches and a few retries each — the 100-student live simulation
// (all from one IP) exhausted the previous 300/h budget in a single run, and
// a real lecture hall looks the same to this counter. Identity rows are cheap;
// the cap only has to stop mass-minting, not a classroom.
const classroomLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 1500,
  standardHeaders: true,
  legacyHeaders: false,
  // Only MINTS count. A reload or a resume already carries an identity and
  // creates nothing — it must never spend the class's budget.
  skip: (req) => !!req.user,
  // req.ip is derived by Express under `trust proxy` from the RIGHT end of
  // X-Forwarded-For (the hop our own proxy appended) — the leftmost entry is
  // attacker-controlled and would let one machine rotate fake IPs through
  // the cap. The pilot topology is exactly one trusted hop (Caddy).
  // ipKeyGenerator collapses IPv6 to a /56 so one dorm router can't rotate
  // through a whole prefix — and satisfies the library's IPv6 validation.
  keyGenerator: (req) => (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
})

// Per-identity limiter for the routes a student retries: bounds one runaway
// tab without touching anyone else in the room. A 429 on /start mid-class
// has no recovery path, so this must never be a shared bucket.
const perStudentLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id ?? (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
})
// "Not me" mints unconditionally; keep it rare per identity AND per address.
const leaveLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id ?? (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
})
const leaveIpLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
})

async function assignmentByToken(token: string) {
  if (!token || token.length > 64) return null
  const rows = await db
    .select()
    .from(schema.assignments)
    .where(eq(schema.assignments.entryToken, token))
    .limit(1)
  // A coding assignment's link belongs to /api/code; here it does not exist.
  if (rows[0]?.mode === 'code') return null
  return rows[0] ?? null
}

/** Public quiz info. Pre-open it powers the waiting screen; questions are
 *  withheld until the window opens so nothing leaks through view-source. */
router.get('/:token', async (req, res) => {
  const a = await assignmentByToken(String(req.params.token))
  if (!a) {
    res.status(404).json({ error: 'not found' })
    return
  }
  const state = windowState(a)
  const named = !!(req.user && req.user.name && req.user.name !== 'Guest writer')
  // An OPEN attempt by this browser's identity for this quiz: the page can
  // resume it without asking for the name again (a reload mid-quiz must not
  // feel like starting over). Sealed attempts still go through /start so the
  // done screen is reached the same way as before. The row is the one /start
  // would hand back (latest by lastSeenAt).
  //
  // attemptAccess says what /start will do with that attempt right now:
  //   open quiz:     'resume' for an unsubmitted attempt, 'recovery' for one
  //                  whose own time is up (Continue hands it in), 'sealed'
  //                  for a submitted one, null when there is none
  //                  (openQuizAttemptAccess).
  //   not open:      quizAttemptAccess, the rule /start itself applies:
  //                  'resume' (paused quiz, before the attempt's deadline:
  //                  writable), 'recovery' (frozen drain), 'sealed', or null
  //                  (/start answers 403).
  // `resumable` keeps its old meaning on an open quiz and, on a quiz that is
  // not open, is true exactly when /start hands back an unsubmitted attempt.
  let resumable = false
  let attemptAccess: QuizAttemptAccess = null
  if (req.user) {
    const [latest] = await db
      .select({ submittedAt: schema.sessions.submittedAt, deadlineAt: schema.sessions.deadlineAt })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.userId, req.user.id), eq(schema.sessions.assignmentId, a.id)))
      .orderBy(desc(schema.sessions.lastSeenAt))
      .limit(1)
    attemptAccess = !latest ? null
      : state === 'open' ? openQuizAttemptAccess(latest)
      : quizAttemptAccess(a, latest)
    resumable = attemptAccess === 'resume' || attemptAccess === 'recovery'
  }
  res.json({
    quiz: {
      // The id is not a secret to a token holder (the token IS the grant);
      // harnesses and the instructor link need it to scope the sessions list.
      id: a.id,
      title: a.title,
      instructions: a.instructions,
      state,
      unlockAt: a.unlockAt,
      lockAt: a.lockAt,
      timeLimitMin: a.timeLimitMin,
      wordTarget: a.wordTarget,
      blind: a.blind,
      aiEnabled: a.aiEnabled,
      aiLevel: normalizeAiLevel(a.aiLevel),
      // The questions ARE the quiz — invisible until the professor's window opens.
      questions: state === 'open' ? (a.questions ?? []) : null,
    },
    named,
    userName: named ? req.user!.name : null,
    resumable,
    attemptAccess,
    serverNow: Date.now(),
  })
})

/** "Not me": drop this browser's anonymous identity so the next student on a
 *  shared computer gets their own. The previous attempt is untouched (its
 *  owner can never be re-attached to it from here — the cookie is the only
 *  key — which is exactly the point). A fresh identity is minted at once. */
router.post('/:token/leave', leaveLimiter, leaveIpLimiter, async (req, res) => {
  const a = await assignmentByToken(String(req.params.token))
  if (!a) {
    res.status(404).json({ error: 'not found' })
    return
  }
  const handle = 'quiz-' + randomBytes(6).toString('hex')
  // The new identity remembers the one this browser held (users.browserLineage):
  // a coding roster says which attempts came from one browser.
  const [user] = await db
    .insert(schema.users)
    .values({ handle, name: 'Guest writer', role: 'student', browserLineage: req.user ? req.user.browserLineage ?? req.user.id : null })
    .returning()
  issueUserCookie(res, user, cookieOpts(req))
  res.json({ ok: true })
})

/** Establish an anonymous identity for this browser. Idempotent: an existing
 *  cookie (from a refresh, or an earlier visit) is reused, not replaced —
 *  replacing it would orphan an in-progress attempt. */
router.post('/:token/enter', classroomLimiter, async (req, res) => {
  const a = await assignmentByToken(String(req.params.token))
  if (!a) {
    res.status(404).json({ error: 'not found' })
    return
  }
  if (req.user) {
    res.json({ ok: true, reused: true })
    return
  }
  const handle = 'quiz-' + randomBytes(6).toString('hex')
  const [user] = await db
    .insert(schema.users)
    .values({ handle, name: 'Guest writer', role: 'student' })
    .returning()
  issueUserCookie(res, user, cookieOpts(req))
  log.info('quiz_enter', { assignment: a.id, uid: user.id })
  res.json({ ok: true, reused: false })
})

/** Start (or resume) the attempt. The typed full name is the ONLY identity
 *  collected, stored on the anonymous user row. The deadline is fixed here,
 *  server-side — refreshing the page does not restart the clock. */
router.post('/:token/start', perStudentLimiter, async (req, res) => {
  const token = String(req.params.token)
  if (!token || token.length > 64) {
    res.status(404).json({ error: 'not found' })
    return
  }
  // Assignment first: instructor question updates take this same lock before
  // checking for attempts. Questions and the initial anchor are one version.
  const outcome = await db.transaction(async (tx) => {
    const [a] = await tx.select().from(schema.assignments)
      .where(eq(schema.assignments.entryToken, token)).for('update').limit(1)
    if (!a || a.mode === 'code') return { status: 404, body: { error: 'not found' } }
    const state = windowState(a)
    let user = req.user
    // Compared with the stored name in one form on both sides (lib/typedName.ts).
    let name = nameForm(String((req.body ?? {}).name ?? ''))
    const alreadyNamed = !!user?.name && user.name !== 'Guest writer'
    if (!name && alreadyNamed) name = user!.name
    const existing = user ? (await tx.select().from(schema.sessions)
      .where(and(eq(schema.sessions.userId, user.id), eq(schema.sessions.assignmentId, a.id)))
      .orderBy(desc(schema.sessions.lastSeenAt)).limit(1))[0] : undefined

    if (state !== 'open') {
      // Only the cookie owner's EXISTING attempt can come back while the quiz
      // is not open; nothing is created, renamed or extended here. A different
      // typed name is a shared-browser switch, which may never create an
      // identity/attempt here. quizAttemptAccess is the same rule GET uses.
      const access = existing && (!name || sameTypedName(name, user?.name)) ? quizAttemptAccess(a, existing) : null
      if (access === 'sealed') {
        return { status: 200, body: { session: existing!, resumed: true, sealed: true } }
      }
      if (access === 'resume') {
        // Paused (unpublished / unlockAt moved) under a live writer: the same
        // writable resume as the open path, on the attempt's own clock.
        // `paused` tells the page why Ask AI and sources are refused for now.
        return { status: 200, body: {
          session: existing!, resumed: true, sealed: false,
          questions: a.questions ?? [], paused: state,
        } }
      }
      if (access === 'recovery') {
        // Re-enter only to drain durable evidence while BOTH ingestion gates
        // still admit it. No identity/session write or deadline extension.
        // The client must keep this recovery-only editor frozen from mount.
        return { status: 200, body: {
          session: existing!, resumed: true, sealed: false,
          recoveryOnly: true, questions: a.questions ?? [],
        } }
      }
      return { status: 403, body: {
        error: state === 'locked_until' ? 'this quiz has not opened yet.'
          : state === 'unpublished' ? 'this quiz is not open right now.'
          : 'this quiz is closed.',
        code: state, unlockAt: a.unlockAt,
      } }
    }
    if (name.length < 1 || name.length > 120) {
      return { status: 400, body: { error: 'please enter your name' } }
    }
    let cookieUserId: string | undefined
    // A different name on a browser whose identity already holds work (on THIS
    // quiz or any other, writing or code) is a different person on a shared
    // machine, or a student who is not the one before: give them a fresh
    // identity. Renaming instead relabelled the earlier student's submissions
    // with the new name and joined the new work to them. A false split is
    // recoverable; a false merge attributes one student's work to another.
    // Renaming stays allowed only for an identity a link minted (quiz- or
    // demo guest-, no LMS account) while it has no work at all (a typo fixed
    // before starting). An account (an LMS launch, an instructor, any sign-in)
    // has a name of its own that a typed name never changes: a different name
    // on it is someone else in this browser, too.
    const linkIdentity = !!user && (user.handle.startsWith('quiz-') || user.handle.startsWith('guest-')) &&
      user.role === 'student' && !user.ltiUserId
    const holdsWork = async (u: { id: string }) =>
      (await tx.select({ id: schema.sessions.id }).from(schema.sessions)
        .where(eq(schema.sessions.userId, u.id)).limit(1)).length > 0 ||
      (await tx.select({ id: schema.codeAttempts.id }).from(schema.codeAttempts)
        .where(eq(schema.codeAttempts.userId, u.id)).limit(1)).length > 0
    const renamesWorkingIdentity = !!user && !sameTypedName(name, user.name) && (!linkIdentity || (alreadyNamed && !!existing) ||
      (alreadyNamed ? await holdsWork(user) : (await tx.select({ id: schema.codeAttempts.id }).from(schema.codeAttempts)
        .where(eq(schema.codeAttempts.userId, user.id)).limit(1)).length > 0))
    // The name screen's notice describes Ask AI as the page loaded it, and the
    // instructor may have changed it since (Off/On at any time; the level
    // until the first attempt exists). When the page says which wording it
    // showed (noticeAi) and that is no longer true, no attempt is created on
    // that acknowledgement: the page reloads the quiz and the student reads
    // the current notice. Checked before any write, and only where an attempt
    // would be created (resumes and blind quizzes show no notice here). A
    // page that does not say keeps today's behaviour; its variant is unknown.
    const liveAi = askAiSetting(a.aiEnabled, a.aiLevel)
    const shownAi = (req.body ?? {}).noticeAi
    const createsAttempt = !user || renamesWorkingIdentity || !existing
    if (createsAttempt && !a.blind && isNoticeVariant(shownAi) && shownAi !== liveAi) {
      return { status: 409, body: {
        error: 'The Ask AI setting for this quiz changed after the page loaded. Reload the page to read the updated notice, then begin.',
        code: 'notice_outdated', aiEnabled: a.aiEnabled, aiLevel: normalizeAiLevel(a.aiLevel),
      } }
    }
    // All writes, including identity changes, follow the availability check.
    if (!user || renamesWorkingIdentity) {
      const [fresh] = await tx.insert(schema.users).values({
        handle: 'quiz-' + randomBytes(6).toString('hex'), name, role: 'student',
        browserLineage: user ? user.browserLineage ?? user.id : null,
      }).returning()
      user = fresh
      cookieUserId = fresh.id
    } else {
      // Only a link identity without work reaches a rename (see above).
      if (!sameTypedName(name, user.name) && linkIdentity) await tx.update(schema.users).set({ name }).where(eq(schema.users.id, user.id))
      if (existing) return { status: 200, body: { session: existing, resumed: true, sealed: !!existing.submittedAt, ...(!existing.submittedAt ? { questions: a.questions ?? [] } : {}) } }
    }
    // The assignment lock also serializes concurrent starts for this quiz.
    // Blind quizzes withhold the in-app notice by design (the approved
    // protocol covers disclosure); that is read from the assignment row, never
    // from the client. Otherwise the name screen showed the notice and the
    // request carries its version.
    const notice = await noticeColumnsForNewSession(tx, user, { blind: a.blind, requestVersion: (req.body ?? {}).noticeVersion })
    // The wording is recorded only when this request is the acknowledgement
    // and named a wording, which the check above has just matched to the
    // live setting. An acknowledgement from elsewhere (the editor), or a page
    // that did not say, leaves it unknown rather than guessed.
    const noticeVariantShown = notice.noticeMode === 'acknowledged' && (req.body ?? {}).noticeVersion === NOTICE_VERSION
      && isNoticeVariant(shownAi) ? liveAi : null
    const [session] = await tx.insert(schema.sessions).values({
      userId: user.id, assignmentId: a.id, title: name, deadlineAt: deadlineFor(a), ...notice,
      noticeVariant: noticeVariantShown,
      // The Ask AI condition this attempt starts under, read under the lock.
      aiCondition: liveAi,
    }).returning()
    const questions = a.questions ?? []
    if (questions.length > 0) {
      const normalized = pmSchema.nodeFromJSON(templateDoc(questions)).toJSON() as object
      await tx.insert(schema.snapshots).values({
        sessionId: session.id,
        ts: new Date(session.startedAt).getTime() - 24 * 60 * 60 * 1000,
        content: normalized,
      })
    }
    return { status: 200, cookieUserId, body: { session, resumed: false, sealed: false, questions } }
  })
  // Never issue a cookie for a transaction that failed to commit. A fresh
  // identity starts at epoch 0. Otherwise starting or resuming an attempt
  // that is still open renews the cookie that opened it, for quiz-link and
  // demo guest identities only: their cookie lives 24 h from when it was minted, and a
  // student who opened the waiting screen the day before must not lose the
  // key to their attempt halfway through it. Any other account (an
  // instructor trying their own link, the admin, an LMS student) keeps the
  // cookie its own sign-in issued: re-issuing it here would cut a 30-day
  // sign-in to 24 h, or turn an LMS student's SameSite=None cookie into a Lax
  // one the Canvas iframe no longer receives. A sealed attempt renews
  // nothing, so a cookie cannot be kept alive forever by re-posting /start;
  // the attempt's own deadline bounds it.
  const sealed = 'sealed' in outcome.body && outcome.body.sealed === true
  const quizLinkIdentity = !!req.user && (req.user.handle.startsWith('quiz-') || req.user.handle.startsWith('guest-')) && !req.user.ltiUserId
  if (outcome.cookieUserId) issueUserCookie(res, { id: outcome.cookieUserId, sessionEpoch: 0 }, cookieOpts(req))
  else if (outcome.status === 200 && req.user && quizLinkIdentity && !sealed) issueUserCookie(res, req.user, cookieOpts(req))
  res.status(outcome.status).json({ ...outcome.body, serverNow: Date.now() })
})

export default router

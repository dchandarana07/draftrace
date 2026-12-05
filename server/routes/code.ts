/**
 * Coding assignments.
 *
 * Student:
 *   GET  /api/code/entry/:token            public info for the entry page
 *   POST /api/code/entry/:token/start      record the name, start or resume
 *   GET  /api/code/attempts/:id            workspace state for the IDE
 *   POST /api/code/attempts/:id/claim      become the one tab allowed to write
 *   POST /api/code/attempts/:id/events     append events (and run output)
 *   POST /api/code/attempts/:id/open       the open workspace's heartbeat (deletion guard)
 *   POST /api/code/attempts/:id/submit     seal the attempt
 *   GET  /api/code/attempts/:id/record     the full record (student or owner)
 *
 * Every /attempts/:id route answers 410 `deleted` for an attempt staff
 * deleted (lib/dataDeletion.ts), before it would answer 401 or 404: the
 * workspace then stops for good instead of retrying, and clears what this
 * browser kept of it.
 *
 * Course launch (LTI 1.1; the launch itself is routes/lti.ts):
 *   POST /api/code/lms/redeem              hand-off ticket → identity in this tab
 *   GET  /api/code/lms/open/:id            hand-off page for a signed-in course member
 *
 * Instructor (access: ownsAssignment, read for a course's TAs, write for its instructors):
 *   POST  /api/code/assignments            create
 *   GET   /api/code/assignments/:id        config, including hidden tests
 *   PATCH /api/code/assignments/:id        update (write)
 *   GET   /api/code/assignments/:id/attempts   roster
 *   GET   /api/code/assignments/:id/setup  can a course's assignment become a coding one
 *   POST  /api/code/assignments/:id/setup  make it one (write)
 *   POST  /api/code/assignments/:id/keep-writing  keep it a writing one (write)
 *
 * Identity for link entry is the same anonymous cookie the quiz flow mints
 * (POST /api/quiz/:token/enter), so this file does not mint identities
 * except inside /start, where a typed name on a shared computer needs one.
 */
import express, { Router, type Request, type Response } from 'express'
import { randomBytes } from 'node:crypto'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { db, schema } from '../db/client'
import type { CodeSettings, CodeTest } from '../db/schema'
import { issueUserCookie, requireInstructor, requireUser } from '../middleware/currentUser'
import { assignmentWriteBlock, deadlineBlock, windowState } from '../lib/assignmentGate'
import { ownsAssignment } from '../lib/assignmentAccess'
import { recorderWriteLimiter } from '../lib/ingestQuota'
import { checkBatch, eventData } from '../lib/codeBatch'
import { WARM, lateArrivals, liveSummaries, loadEvents, sealAttempt, testFacts, waitForWarm, withoutNoteChecks, workspaceNoteChecks } from '../lib/codeAttempts'
import { arrivedAt } from '../lib/arrival'
import { deadlineFor } from './sessions'
import { eventProblem, filesProblem, isAttentionEvent, validPath, LIMITS, type CodeEvent, type FileMap } from '../../src/lib/code/protocol'
import { boundTestClaims, type AttemptSummary, type SummaryBasis } from '../../src/lib/code/summary'
import { ShapeCounter } from '../../src/lib/code/recordChecks'
import { RUN_OUTPUT_LIMITS, RUN_UPLOAD_MAX_JSON, cleanRunUpload, runOutputOutline } from '../../src/lib/code/runUpload'
import { AUTO_SUBMIT_SLACK_MS } from '../../src/code/sealLimit'
import { storableText } from '../lib/requestValidation'
import { log } from '../lib/log'
import { isLmsLinked, membershipMatches, type AccessAssignment } from '../lib/courseAccess'
import { coursesOf } from '../lib/courseMembership'
import { legacyReissueOptions } from '../lib/sessionCookie'
import { redeemTicket, sendHandoff, sendPage, visibleTitle } from '../lib/codeHandoff'
import { lockedSessionsWithoutWork, writingWorkOn } from '../lib/writingWork'
import { nameForm, sameTypedName } from '../lib/typedName'
import { codeAttemptDeleted, codeDeletionEnabled } from '../lib/dataDeletion'
import { onCodeAttemptsDeleted } from '../lib/codeAttempts'
import { codeNoticeStamp, outdatedCodeNotice } from '../../src/lib/code/dataNotice'

const router = Router()

export const CODE_LANGUAGES = ['python', 'javascript', 'typescript'] as const
type Language = (typeof CODE_LANGUAGES)[number]

/** Total size of an assignment's starter files. Kept well under the 1 MiB
 *  request limit so an assignment that validates can also be saved. */
export const STARTER_CHARS = 400_000

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const sameFiles = (a: FileMap, b: FileMap) => {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k])
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The answer for an attempt staff deleted. The workspace stops on it and clears its local copy. */
export const ATTEMPT_DELETED = {
  error: 'This attempt was deleted by your instructor or the site administrator. Nothing more can be saved to it.',
  code: 'deleted',
}
/** 404, or 410 `deleted` when the attempt was deleted by staff. Only on the miss path. */
async function notFound(res: Response, id: string): Promise<void> {
  if (UUID.test(id) && (await codeAttemptDeleted(id))) res.status(410).json(ATTEMPT_DELETED)
  else res.status(404).json({ error: 'not found' })
}
/** requireUser for the attempt routes: a deleted attempt is answered 410 even when its identity
 *  went with it (a typed name with nothing else under it), so the workspace never sits on 401. */
async function requireUserOrGone(req: Request, res: Response, next: () => void): Promise<void> {
  if (req.user) return next()
  const id = String(req.params.id ?? '')
  if (UUID.test(id) && (await codeAttemptDeleted(id))) { res.status(410).json(ATTEMPT_DELETED); return }
  res.status(401).json({ error: 'not logged in' })
}
const cookieOpts = (req: Request) => ({
  httpOnly: true as const,
  sameSite: 'lax' as const,
  signed: true as const,
  secure: req.secure,
  maxAge: 1000 * 60 * 60 * 24 * 30,
})
/** A request with no identity yet (a student about to start from the link) can only be counted
 *  by its address, and a whole class shares one address behind a campus NAT, so that count is
 *  the size of a large class's start with retries, not one student's allowance. New identities
 *  have their own bucket (IDENTITY_MINTS). */
export const PER_STUDENT = { perIdentity: 240, perAddressWithoutIdentity: 6_000 }
export const perStudent = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: (req) => (req.user ? PER_STUDENT.perIdentity : PER_STUDENT.perAddressWithoutIdentity),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id ?? (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
})

/**
 * New identities one client address may be given by /start and /leave.
 * perStudent limits by identity, and each of these calls makes a new one, so
 * without this a script rotating its cookie could create user and attempt
 * rows without end. A whole campus can reach the server from one address (one
 * NAT), and an exam has everyone start in the same few minutes, so this is a
 * bucket, not a count per hour: it holds `perHour` (the burst one address may
 * make at once) and refills at `perHour` an hour, so a lab used in turn all day
 * never runs dry, while a script is held to that rate. An address that makes
 * more than a usual class in an hour is logged.
 */
export const IDENTITY_MINTS = { perHour: 5_000, logAbove: 1_000 }
const mints = new Map<string, { tokens: number; at: number; used: number; logged: boolean }>()
function takeMint(req: Request): boolean {
  const key = req.ip ? ipKeyGenerator(req.ip) : 'unknown'
  const now = Date.now()
  let m = mints.get(key)
  if (!m) {
    m = { tokens: IDENTITY_MINTS.perHour, at: now, used: 0, logged: false }
    mints.set(key, m)
    while (mints.size > 50_000) mints.delete(mints.keys().next().value as string)
  }
  const refill = ((now - m.at) / (60 * 60_000)) * IDENTITY_MINTS.perHour
  m.tokens = Math.min(IDENTITY_MINTS.perHour, m.tokens + refill)
  // `used` decays at the same rate, so it reads as "about this many in the last hour".
  m.used = Math.max(0, m.used - refill)
  m.at = now
  if (m.tokens < 1) return false
  m.tokens--
  m.used++
  if (m.used > IDENTITY_MINTS.logAbove && !m.logged) {
    m.logged = true
    log.warn('code_identity_mints_high', { perHour: IDENTITY_MINTS.logAbove })
  }
  return true
}
/** For tests. */
export function resetIdentityMints(): void {
  mints.clear()
}
const TOO_MANY_MINTS = { error: 'Too many new names from this network just now. Try again in a minute.', code: 'too_many_identities' }

/** The browser lineage an identity minted to replace `prev` carries (see users.browserLineage). */
const lineageAfter = (prev: { id: string; browserLineage: string | null } | undefined) => (prev ? prev.browserLineage ?? prev.id : null)

/** The name an identity minted by an entry link carries until one is typed. */
const GUEST_NAME = 'Guest writer'

/** An identity this app minted for a link (here or in the quiz flow), whose
 *  only name is the one typed on an entry page. Accounts (instructors, LMS
 *  launches, sign-ins) have a name of their own that a link never changes. */
const isLinkIdentity = (u: { handle: string; role: string }) => u.handle.startsWith('quiz-') && u.role === 'student'

/** How the name on an attempt was established: 'lms', the account a launch
 *  from THIS assignment's course made (the name Canvas sent); 'typed', a name
 *  typed on the entry link; 'account', any other account's own name (an
 *  instructor, a sign-in, or an LMS account from another course that used the
 *  link). `courseMember`: inLmsCourse for this person and assignment. */
export type AttemptIdentity = 'lms' | 'typed' | 'account'
export const identityOf = (u: { handle: string; role: string; ltiUserId: string | null }, courseMember: boolean): AttemptIdentity =>
  u.ltiUserId && courseMember ? 'lms' : isLinkIdentity(u) ? 'typed' : 'account'

/** Of these people, the ones a launch put in the assignment's course (see inLmsCourse),
 *  each with whether the launch made them staff there (instructor, TA or designer). */
async function courseMembersAmong(userIds: string[], a: AccessAssignment): Promise<Map<string, { staff: boolean }>> {
  const out = new Map<string, { staff: boolean }>()
  if (!userIds.length || !isLmsLinked(a)) return out
  const rows = await db
    .select({ userId: schema.courseMemberships.userId, contextId: schema.courseMemberships.contextId, canvasCourseId: schema.courseMemberships.canvasCourseId, role: schema.courseMemberships.role })
    .from(schema.courseMemberships)
    .where(inArray(schema.courseMemberships.userId, [...new Set(userIds)]))
  for (const m of rows) {
    if (!membershipMatches(m, a)) continue
    // LTI 1.1 reports observers as students (lib/ltiRoles.ts), so "not staff" is not "student".
    out.set(m.userId, { staff: (out.get(m.userId)?.staff ?? false) || m.role !== 'student' })
  }
  return out
}

const lmsOnlyOf = (c: { settings: CodeSettings | null }) => c.settings?.lmsOnly === true

/** Did a verified launch put this account in the assignment's course (any role)? */
export async function inLmsCourse(user: { id: string; ltiUserId?: string | null }, a: AccessAssignment): Promise<boolean> {
  if (!user.ltiUserId || !isLmsLinked(a)) return false
  return (await coursesOf(user.id)).some((m) => membershipMatches(m, a))
}

/** May this person start a NEW attempt on an assignment that takes course launches only?
 *  Members of its course, and its staff (an instructor trying it out). Never a
 *  name typed on the link, a guest, or an LMS account from another course. */
async function mayStartLmsOnly(user: Request['user'], a: AccessAssignment & { id: string }): Promise<boolean> {
  if (!user) return false
  return (await inLmsCourse(user, a)) || (await ownsAssignment(user, a.id, 'read'))
}

const LMS_ONLY = { error: 'Open this assignment from your course in Canvas. This link does not start an attempt.', code: 'lms_only' }

/** Tests a student may see: hidden ones removed. */
const visibleTests = (tests: CodeTest[]) => tests.filter((t) => !t.hidden).map(({ name, stdin, expected }) => ({ name, stdin, expected }))

async function codeAssignmentByToken(token: string) {
  if (!token || token.length > 64) return null
  const [row] = await db
    .select({ a: schema.assignments, c: schema.codeConfigs })
    .from(schema.assignments)
    .innerJoin(schema.codeConfigs, eq(schema.codeConfigs.assignmentId, schema.assignments.id))
    .where(eq(schema.assignments.entryToken, token))
    .limit(1)
  return row ?? null
}

/* ───────────────────────────── student ───────────────────────────── */

router.get('/entry/:token', async (req, res) => {
  const row = await codeAssignmentByToken(String(req.params.token))
  if (!row) {
    res.status(404).json({ error: 'not found' })
    return
  }
  const { a, c } = row
  const state = windowState(a)
  const mine = req.user
    ? (await db.select({ id: schema.codeAttempts.id, submittedAt: schema.codeAttempts.submittedAt })
        .from(schema.codeAttempts)
        .where(and(eq(schema.codeAttempts.userId, req.user.id), eq(schema.codeAttempts.assignmentId, a.id)))
        .orderBy(desc(schema.codeAttempts.startedAt)).limit(1))[0]
    : undefined
  const owner = !!req.user && (await ownsAssignment(req.user, a.id))
  // An assignment that takes course launches only: whether THIS visitor could
  // start one here (the page then shows the button, not "open it from Canvas").
  const lmsOnly = lmsOnlyOf(c)
  const lmsBlocked = lmsOnly && !mine && !(await mayStartLmsOnly(req.user, a))
  // Instructions describe the task. They wait for the window to open, and on
  // a timed assignment for the attempt itself: its clock starts at Start, so
  // reading them first would be time off the clock. The workspace shows them.
  const withheld: 'timed' | 'not-open' | null = mine || owner ? null : a.timeLimitMin ? 'timed' : state === 'open' ? null : 'not-open'
  res.json({
    // An unpublished assignment's link says nothing about it, not even its name,
    // to anyone but its owner or a student who already has an attempt.
    title: visibleTitle(a, !!mine, owner),
    instructions: withheld ? null : a.instructions,
    instructionsWithheld: withheld && a.instructions ? withheld : null,
    language: c.language,
    state,
    unlockAt: a.unlockAt,
    lockAt: a.lockAt,
    timeLimitMin: a.timeLimitMin,
    knownName: req.user && req.user.name !== GUEST_NAME ? req.user.name : null,
    // False for a signed-in account (instructor, LMS launch): /start uses the
    // account's own name and does not take a typed one.
    nameEditable: !req.user || isLinkIdentity(req.user),
    // 'lms' when the visitor arrived through a course launch: the name is the LMS's.
    identity: req.user ? identityOf(req.user, await inLmsCourse(req.user, a)) : null,
    lmsOnly,
    // True when this visitor cannot start here: the assignment takes course
    // launches only, and this browser's identity is not one from its course.
    lmsBlocked,
    attempt: mine ? { id: mine.id, submitted: !!mine.submittedAt } : null,
    // Whether staff can delete coding records on this server: which text of the coding data
    // notice the page shows, and which version /start then expects (src/lib/code/dataNotice.ts).
    dataDeletion: codeDeletionEnabled(),
    serverNow: Date.now(),
  })
})

/** The coding pages' server settings: whether staff can delete coding records here (the
 *  instructor list shows its delete control only then). Not a secret. */
router.get('/settings', (_req, res) => {
  res.json({ dataDeletion: codeDeletionEnabled() })
})

/** "Not me" on a shared computer: gives this browser a fresh anonymous
 *  identity. The previous student's attempt stays theirs. */
router.post('/entry/:token/leave', perStudent, async (req, res) => {
  const row = await codeAssignmentByToken(String(req.params.token))
  if (!row) {
    res.status(404).json({ error: 'not found' })
    return
  }
  if (!takeMint(req)) {
    res.status(429).json(TOO_MANY_MINTS)
    return
  }
  // The new identity remembers which one this browser held: the roster and the
  // record say that two attempts came from one browser.
  const [user] = await db.insert(schema.users)
    .values({ handle: 'quiz-' + randomBytes(6).toString('hex'), name: GUEST_NAME, role: 'student', browserLineage: lineageAfter(req.user) })
    .returning()
  issueUserCookie(res, user, cookieOpts(req))
  res.json({ ok: true })
})

/** Thrown inside /start's transaction to roll it back: the page showed an older notice. */
const NOTICE_OUTDATED = new Error('notice_outdated')

router.post('/entry/:token/start', perStudent, async (req, res) => {
  const token = String(req.params.token)
  if (!token || token.length > 64) {
    res.status(404).json({ error: 'not found' })
    return
  }
  // The entry page says which version of the coding data notice it showed above its start button.
  const noticeVersion = (req.body ?? {}).noticeVersion
  // The notice's text depends on this setting; read once, so the check and the stamp agree.
  const deletable = codeDeletionEnabled()
  const outcome = await db.transaction(async (tx) => {
    // Assignment row lock: config edits take it too, so the starter copied
    // into the attempt is one consistent version.
    const [a] = await tx.select().from(schema.assignments)
      .where(eq(schema.assignments.entryToken, token)).for('update').limit(1)
    if (!a) return { status: 404, body: { error: 'not found' } }
    const [c] = await tx.select().from(schema.codeConfigs)
      .where(eq(schema.codeConfigs.assignmentId, a.id)).limit(1)
    if (!c) return { status: 404, body: { error: 'not found' } }

    let user = req.user
    const account = !!user && !isLinkIdentity(user)
    // Control characters are never part of a name (and U+0000 cannot be stored). Compared
    // with the stored name in one form on both sides (lib/typedName.ts).
    let name = nameForm(String((req.body ?? {}).name ?? ''))
    const alreadyNamed = !!user?.name && user.name !== GUEST_NAME
    // A signed-in account keeps its own name: a name typed on the entry page
    // never renames an instructor previewing their link or an LMS user.
    if (account && alreadyNamed) name = user!.name
    if (!name && alreadyNamed) name = user!.name
    const existing = user
      ? (await tx.select().from(schema.codeAttempts)
          .where(and(eq(schema.codeAttempts.userId, user.id), eq(schema.codeAttempts.assignmentId, a.id)))
          .orderBy(desc(schema.codeAttempts.startedAt)).limit(1))[0]
      : undefined

    const state = windowState(a)
    if (state !== 'open') {
      // The owner of an existing attempt may always open it: sealed it is
      // read-only, unsealed the ingest gates decide what can still land.
      if (existing && (!name || sameTypedName(name, user?.name))) {
        return { status: 200, body: { attemptId: existing.id, resumed: true, submitted: !!existing.submittedAt, studentName: user!.name } }
      }
      return { status: 403, body: {
        error: state === 'locked_until' ? 'This assignment has not opened yet.' : 'This assignment is closed.',
        code: state, unlockAt: a.unlockAt,
      } }
    }
    if (lmsOnlyOf(c)) {
      // Course launches only: the link continues an attempt this identity
      // already has (one made before the setting, too), and starts a new one
      // only for a member of the course or its staff. It never mints an
      // identity for a typed name.
      const resumes = !!existing && (account || !alreadyNamed || !name || sameTypedName(name, user!.name))
      if (!resumes && !(account && (await mayStartLmsOnly(user, a)))) return { status: 403, body: LMS_ONLY }
    }
    if (name.length < 1 || name.length > 120) return { status: 400, body: { error: 'Please enter your name.' } }

    let cookieUserId: string | undefined
    if (!user || (!account && alreadyNamed && !sameTypedName(name, user.name))) {
      // No identity yet, or a different name on a link identity: a different
      // person on a shared computer. They get their own identity; the name
      // already on this one stays with the work recorded under it, here and
      // on any other assignment. The new identity keeps the link to the one
      // this browser held, so the roster can say both came from one browser.
      if (!takeMint(req)) return { status: 429, body: TOO_MANY_MINTS }
      const [fresh] = await tx.insert(schema.users).values({
        handle: 'quiz-' + randomBytes(6).toString('hex'), name, role: 'student', browserLineage: lineageAfter(user),
      }).returning()
      user = fresh
      cookieUserId = fresh.id
    } else {
      // A link identity with no name yet takes the typed one (and an account
      // with no name at all, so the roster is not blank). Nothing else is renamed.
      if (!alreadyNamed && !sameTypedName(name, user.name)) {
        await tx.update(schema.users).set({ name }).where(eq(schema.users.id, user.id))
        user = { ...user, name }
      }
      if (existing) return { status: 200, body: { attemptId: existing.id, resumed: true, submitted: !!existing.submittedAt, studentName: user.name } }
    }
    // Only here, where a new attempt is made (never on a resume): a page that showed an older
    // version of the notice is sent back to read the current one before anything starts. Checked
    // before the insert; the throw rolls back an identity minted or named above.
    if (outdatedCodeNotice(noticeVersion, deletable)) throw NOTICE_OUTDATED
    const [attempt] = await tx.insert(schema.codeAttempts).values({
      assignmentId: a.id,
      userId: user.id,
      starter: c.starter,
      files: c.starter,
      deadlineAt: deadlineFor(a),
      // Which notice this attempt began under (src/lib/code/dataNotice.ts).
      ...codeNoticeStamp(noticeVersion, deletable),
    }).returning({ id: schema.codeAttempts.id })
    log.info('code_attempt_started', { assignment: a.id, attempt: attempt.id })
    return { status: 200, cookieUserId, body: { attemptId: attempt.id, resumed: false, submitted: false, studentName: user.name } }
  }).catch((err: unknown) => {
    if (err !== NOTICE_OUTDATED) throw err
    return { status: 409, body: { error: 'The data notice for this assignment has changed since this page loaded. Reload the page to read the current notice, then start.', code: 'notice_outdated' } }
  })
  if ('cookieUserId' in outcome && outcome.cookieUserId) issueUserCookie(res, { id: outcome.cookieUserId, sessionEpoch: 0 }, cookieOpts(req))
  res.status(outcome.status).json({ ...outcome.body, serverNow: Date.now() })
})

/** Loads an attempt the caller owns, or answers 404. Instructors use /record. */
async function ownAttempt(req: Request, res: Response) {
  const id = String(req.params.id)
  if (!UUID.test(id)) {
    res.status(404).json({ error: 'not found' })
    return null
  }
  const [attempt] = await db.select().from(schema.codeAttempts).where(eq(schema.codeAttempts.id, id)).limit(1)
  if (!attempt || attempt.userId !== req.user!.id) {
    await notFound(res, id)
    return null
  }
  return attempt
}

router.get('/attempts/:id', requireUserOrGone, async (req, res) => {
  const attempt = await ownAttempt(req, res)
  if (!attempt) return
  const [row] = await db
    .select({ a: schema.assignments, c: schema.codeConfigs })
    .from(schema.assignments)
    .innerJoin(schema.codeConfigs, eq(schema.codeConfigs.assignmentId, schema.assignments.id))
    .where(eq(schema.assignments.id, attempt.assignmentId)).limit(1)
  if (!row) {
    res.status(404).json({ error: 'not found' })
    return
  }
  const { a, c } = row
  res.json({
    attempt: {
      id: attempt.id,
      startedAt: attempt.startedAt,
      submittedAt: attempt.submittedAt,
      deadlineAt: attempt.deadlineAt,
      lastSeq: attempt.lastSeq,
    },
    assignment: { title: a.title, instructions: a.instructions, lockAt: a.lockAt, token: a.entryToken },
    config: { language: c.language, entry: c.entry, tests: visibleTests(c.tests), settings: c.settings },
    studentName: req.user!.name,
    // A name typed on the link: only this browser's cookie leads back to the attempt, so after
    // "Sign out of this browser" it can never be opened here again (an account can, by signing in).
    linkIdentity: isLinkIdentity(req.user!) && !req.user!.ltiUserId,
    files: attempt.files,
    starter: attempt.starter,
    serverNow: Date.now(),
  })
})

router.post('/attempts/:id/claim', requireUserOrGone, perStudent, async (req, res) => {
  const id = String(req.params.id)
  if (!UUID.test(id)) {
    res.status(404).json({ error: 'not found' })
    return
  }
  const writer = randomBytes(12).toString('base64url')
  const previous = (req.body as { previous?: unknown } | undefined)?.previous
  const state = await db.transaction(async (tx) => {
    const [attempt] = await tx.select().from(schema.codeAttempts)
      .where(eq(schema.codeAttempts.id, id)).for('update').limit(1)
    if (!attempt || attempt.userId !== req.user!.id) return null
    if (attempt.submittedAt) return { sealed: true as const }
    await tx.update(schema.codeAttempts).set({ writer, lastSeenAt: new Date() }).where(eq(schema.codeAttempts.id, id))
    // True when the caller held the attempt until now, so nobody else wrote
    // in between and events it still has queued continue this record.
    const continues = typeof previous === 'string' && previous.length > 0 && attempt.writer === previous
    return { sealed: false as const, files: attempt.files, lastSeq: attempt.lastSeq, continues }
  })
  if (!state) {
    await notFound(res, id)
    return
  }
  if (state.sealed) {
    res.status(409).json({ error: 'This attempt is already submitted.', code: 'sealed' })
    return
  }
  res.json({ writer, files: state.files, lastSeq: state.lastSeq, continues: state.continues, serverNow: Date.now() })
})

/** The heartbeat's own budget (about one a minute per open workspace), apart from claim and submit. */
const heartbeatLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 360,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id ?? (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
})

/**
 * The open workspace's heartbeat, about once a minute while it can still take work:
 * sets openSeenAt, which only the deletion guard reads (lib/dataDeletion.ts), so an attempt
 * open in a workspace is not deleted under the student even while nothing is typed. It never
 * changes the record or lastSeenAt (the roster's "last activity"). Only the attempt's writer.
 *   200 { ok }  ·  409 sealed / writer_superseded  ·  404  ·  410 deleted
 */
router.post('/attempts/:id/open', requireUserOrGone, heartbeatLimiter, async (req, res) => {
  const id = String(req.params.id)
  const writer = (req.body as { writer?: unknown } | undefined)?.writer
  if (!UUID.test(id) || typeof writer !== 'string') {
    res.status(400).json({ error: 'bad request' })
    return
  }
  const c = schema.codeAttempts
  const [row] = await db.update(c).set({ openSeenAt: new Date() })
    .where(and(eq(c.id, id), eq(c.userId, req.user!.id), eq(c.writer, writer), sql`${c.submittedAt} is null`))
    .returning({ id: c.id })
  if (row) {
    res.json({ ok: true })
    return
  }
  const [attempt] = await db.select({ userId: c.userId, submittedAt: c.submittedAt }).from(c).where(eq(c.id, id)).limit(1)
  if (!attempt || attempt.userId !== req.user!.id) { await notFound(res, id); return }
  if (attempt.submittedAt) { res.status(409).json({ error: 'This attempt is already submitted.', code: 'sealed' }); return }
  res.status(409).json({ error: 'This attempt is open in another tab or device.', code: 'writer_superseded' })
})

type RunUpload = { runId: string; output: unknown }
type RunNotKept = { runId: string; reason: 'limit' | 'invalid' | 'error' }
const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/
/** Runs one request may carry; the workspace sends at most 5. */
const RUNS_PER_REQUEST = 20

/**
 * Shape check of the uploaded run outputs. It never refuses the request (the
 * workspace stops recording on any refusal, and the batch's events must still
 * land): an item that is not a run output, past RUNS_PER_REQUEST, or larger
 * than RUN_UPLOAD_MAX_JSON is not kept and is listed as `invalid`, by runId
 * when it has a usable one. What is kept of the rest is storeRuns' decision.
 */
function parseRuns(raw: unknown): { runs: RunUpload[]; notKept: RunNotKept[] } {
  const runs: RunUpload[] = []
  const notKept: RunNotKept[] = []
  if (raw === undefined || raw === null) return { runs, notKept }
  if (!Array.isArray(raw)) return { runs, notKept }
  for (const r of raw.slice(0, 200)) {
    const runId = (r as RunUpload | null)?.runId
    const output = (r as RunUpload | null)?.output
    const id = typeof runId === 'string' && RUN_ID.test(runId) ? runId : null
    const fits = !!output && typeof output === 'object' && JSON.stringify(output).length <= RUN_UPLOAD_MAX_JSON
    if (id && fits && runs.length < RUNS_PER_REQUEST) runs.push({ runId: id, output })
    else if (id) notKept.push({ runId: id, reason: 'invalid' })
  }
  return { runs, notKept }
}

/** True for a PostgreSQL error that the same input would raise again (a data
 *  exception, class 22: a value the column cannot hold). Retrying cannot help. */
const permanentDbError = (err: unknown) => {
  const code = (err as { code?: unknown; cause?: { code?: unknown } } | null)
  const c = typeof code?.code === 'string' ? code.code : typeof code?.cause?.code === 'string' ? code.cause.code : ''
  return c.startsWith('22')
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
const byteSize = (v: unknown) => Buffer.byteLength(JSON.stringify(v))

/**
 * Stores uploaded run outputs, cleaned to the RunUpload fields (rows marked
 * hidden dropped; see cleanRunUpload, which does not depend on the tests as
 * configured now, since the instructor may change them later) and within the attempt's
 * RUN_OUTPUT_LIMITS: past the byte budget a run keeps only its outline, past
 * the run count nothing. Never refuses the request: the workspace stops
 * recording on any refusal, and the run's events are already in this batch.
 * The caller runs it in a savepoint, so even a failure here only loses the
 * outputs (listed as `error`), never the events.
 *
 * An output is stored even when its `run` event has not arrived yet (a
 * workspace sending a backlog can upload a run's output before the event);
 * it counts against the limits, and the record shows only outputs whose run is
 * in the event list. The rest are kept (nothing recorded is deleted
 * automatically), still counted, so an attempt never stores more than the limits.
 */
async function storeRuns(tx: Tx, attemptId: string, runs: RunUpload[]): Promise<RunNotKept[]> {
  const [{ n, bytes }] = await tx
    .select({ n: sql<number>`count(*)::int`, bytes: sql<string>`coalesce(sum(octet_length(${schema.codeRuns.output}::text)), 0)` })
    .from(schema.codeRuns).where(eq(schema.codeRuns.attemptId, attemptId))
  let count = n
  let used = Number(bytes)
  const rows: Array<{ attemptId: string; runId: string; output: unknown }> = []
  const notKept: RunNotKept[] = []
  for (const r of runs) {
    if (count >= RUN_OUTPUT_LIMITS.runs) {
      notKept.push({ runId: r.runId, reason: 'limit' })
      continue
    }
    let output = cleanRunUpload(r.output)
    let size = byteSize(output)
    if (used + size > RUN_OUTPUT_LIMITS.bytes) {
      output = runOutputOutline(output)
      size = byteSize(output)
    }
    count++
    used += size
    rows.push({ attemptId, runId: r.runId, output })
  }
  if (rows.length) await tx.insert(schema.codeRuns).values(rows).onConflictDoNothing()
  return notKept
}

/**
 * Run outputs as /record serves them: only runs that are in the event list,
 * cleaned again (rows stored before cleaning existed may hold anything), and
 * within RUN_OUTPUT_LIMITS whatever was stored. Every one is what the
 * student's browser reported. For the instructor, rows named after a hidden
 * test (and no visible one) are left out: the workspace never ran a hidden
 * test, so such a row is not a result. The student's own view keeps them, so
 * which rows disappear never tells a student a hidden test's name.
 */
function servedRuns(rows: Array<{ runId: string; output: unknown }>, runIds: ReadonlySet<string>, dropNames: ReadonlySet<string>) {
  const out: Array<{ runId: string; output: unknown; reportedBy: 'student-browser' }> = []
  let used = 0
  for (const r of rows) {
    if (!runIds.has(r.runId)) continue
    if (out.length >= RUN_OUTPUT_LIMITS.runs) break
    let output = cleanRunUpload(r.output, dropNames)
    let size = byteSize(output)
    if (used + size > RUN_OUTPUT_LIMITS.bytes) {
      output = runOutputOutline(output)
      size = byteSize(output)
    }
    used += size
    out.push({ runId: r.runId, output, reportedBy: 'student-browser' })
  }
  return out
}

/**
 * Remembers that the student's browser tried to deliver events the attempt can
 * no longer take (sealed, or past its time and the grace after it): the
 * highest seq of well-formed events that continue the record (or the events
 * refused before), and when. The record states it as the browser's claim of
 * work that is not in it. A retry of the same batch counts once.
 */
async function noteRefused(
  tx: Tx,
  attempt: { id: string; lastSeq: number; refusedThroughSeq: number | null; writer: string | null; submittedAt: Date | null },
  raw: unknown,
  writer: unknown,
): Promise<void> {
  if (!Array.isArray(raw)) return
  let through = Math.max(attempt.lastSeq, attempt.refusedThroughSeq ?? 0)
  const start = through
  const continuing: CodeEvent[] = []
  for (const e of raw.slice(0, LIMITS.batchEvents)) {
    if (eventProblem(e) || (e as CodeEvent).seq !== through + 1) continue
    through++
    continuing.push(e as CodeEvent)
  }
  if (through === start) return
  // What the page that sealed the attempt sent in the moment of its own seal (the window losing
  // focus as the Submitted screen opened, say) is not work it could not deliver. Only that page
  // (its writer token, kept at seal), only seconds after the seal itself, and only events that
  // are not work. The seal's moment is this server's own note of it (ownSeals), on the same
  // clock as now: not submitted_at (when the submit arrived, which can be well before the seal)
  // and not a database timestamp (another clock). Without that note (a restart since, another
  // server, the note long gone) the events are counted as refused.
  if (attempt.submittedAt !== null && attempt.writer !== null && writer === attempt.writer &&
    start === attempt.lastSeq && continuing.every(isAttentionEvent)) {
    const sealedAt = ownSeals.get(attempt.id)
    if (sealedAt !== undefined && Date.now() - sealedAt < OWN_SEAL_MOMENT_MS) return
  }
  const now = new Date()
  await tx.update(schema.codeAttempts)
    .set({ refusedThroughSeq: through, firstRefusedAt: sql`coalesce(${schema.codeAttempts.firstRefusedAt}, ${now})`, lastRefusedAt: now })
    .where(eq(schema.codeAttempts.id, attempt.id))
}

/** How long after a page's own submit what it still sends is taken as part of that moment (see noteRefused). */
export const OWN_SEAL_MOMENT_MS = 10_000

/** When this server sealed an attempt on its writer's own submit (Date.now() once the seal was
 *  committed), for the seal's own moment (noteRefused). Kept only as long as that moment lasts. */
const ownSeals = new Map<string, number>()
function noteOwnSeal(attemptId: string, at = Date.now()): void {
  for (const [id, t] of ownSeals) {
    if (at - t < OWN_SEAL_MOMENT_MS && ownSeals.size < 10_000) break
    ownSeals.delete(id)
  }
  ownSeals.delete(attemptId)
  ownSeals.set(attemptId, at)
}
/** For tests: this server's note of when it sealed an attempt, as noteRefused reads it. */
export const ownSealsForTests = ownSeals
// A deleted attempt's note goes with it (lib/dataDeletion.ts).
onCodeAttemptsDeleted((ids) => { for (const id of ids) ownSeals.delete(id) })

/** What the record and roster say about refused work (see noteRefused), or null. */
const refusedOf = (a: { lastSeq: number; refusedThroughSeq: number | null; firstRefusedAt: Date | null; lastRefusedAt: Date | null }) =>
  a.refusedThroughSeq !== null && a.refusedThroughSeq > a.lastSeq
    ? { events: a.refusedThroughSeq - a.lastSeq, firstSeq: a.lastSeq + 1, firstAt: a.firstRefusedAt, lastAt: a.lastRefusedAt, reportedBy: 'student-browser' as const }
    : null

/**
 * Append events. Refusals the IDE acts on:
 *   409 sealed             attempt already submitted
 *   409 writer_superseded  another tab or device claimed the attempt
 *   409 gap                first new seq is not lastSeq + 1 (body has lastSeq; resend from there)
 *   422 diverged           an edit does not fit the server's files (reload the workspace)
 *   403 assignment_closed / deadline_passed
 *   429 rate limit, 503 outage   retry later
 * 400 also covers a new file name the code runner would refuse (see
 * validPath) and an event that grows the workspace past LIMITS.workspaceBytes.
 *
 * Events keep arriving for a grace period after a timed deadline or the
 * assignment's close (a closed laptop delivers its queue late); they are
 * accepted, and the record says which arrived late by server receipt time
 * (lateArrivals). Run outputs never cause a refusal: what is not kept is
 * listed in the reply's `runsNotKept`.
 */
router.post('/attempts/:id/events', requireUserOrGone, recorderWriteLimiter, async (req, res) => {
  const id = String(req.params.id)
  const body = (req.body ?? {}) as { writer?: unknown; events?: unknown; runs?: unknown }
  const { runs, notKept: runsRefused } = parseRuns(body.runs)
  if (!UUID.test(id) || typeof body.writer !== 'string') {
    res.status(400).json({ error: 'bad request' })
    return
  }
  const outcome = await db.transaction(async (tx) => {
    const [attempt] = await tx.select().from(schema.codeAttempts)
      .where(eq(schema.codeAttempts.id, id)).for('update').limit(1)
    if (!attempt || attempt.userId !== req.user!.id) return { status: 404, body: { error: 'not found' } as Record<string, unknown> }
    if (attempt.submittedAt) {
      await noteRefused(tx, attempt, body.events, body.writer)
      return { status: 409, body: { error: 'This attempt is already submitted.', code: 'sealed' } }
    }
    if (attempt.writer !== body.writer) {
      return { status: 409, body: { error: 'This attempt is open in another tab or device.', code: 'writer_superseded' } }
    }
    const [a] = await tx.select().from(schema.assignments).where(eq(schema.assignments.id, attempt.assignmentId)).limit(1)
    const blocked = (a && assignmentWriteBlock(a, 'grace')) ?? deadlineBlock(attempt.deadlineAt, 'ingest')
    if (blocked) {
      await noteRefused(tx, attempt, body.events, body.writer)
      return blocked
    }

    const result = checkBatch(attempt, body.events)
    if (!result.ok) {
      const status = result.code === 'gap' ? 409 : result.code === 'diverged' ? 422 : result.code === 'full' ? 429 : 400
      if (result.code === 'diverged') log.warn('code_ingest_diverged', { attempt: id, seq: result.seq })
      return { status, body: { error: result.detail, code: result.code, seq: result.seq, lastSeq: attempt.lastSeq } }
    }
    if (result.accepted.length > 0) {
      await tx.insert(schema.codeEvents).values(result.accepted.map((e) => ({
        attemptId: id, seq: e.seq, type: e.type, ts: e.ts, data: eventData(e),
      })))
    }
    await tx.update(schema.codeAttempts)
      .set({ files: result.files, lastSeq: result.lastSeq, chain: result.chain, lastSeenAt: new Date() })
      .where(eq(schema.codeAttempts.id, id))
    let notKept: RunNotKept[] = runsRefused
    if (runs.length > 0) {
      try {
        notKept = [...notKept, ...await tx.transaction((sp) => storeRuns(sp, id, runs))]
      } catch (err) {
        log.error('code_runs_not_stored', { attempt: id, err })
        notKept = [...notKept, ...runs.map((r) => ({ runId: r.runId, reason: 'error' as const }))]
      }
    }
    return { status: 200, body: { lastSeq: result.lastSeq, accepted: result.accepted.length, ...(notKept.length ? { runsNotKept: notKept } : {}) } }
  }).catch((err: unknown) => {
    // A value the database cannot hold fails the same way on every retry; the
    // workspace retries a 5xx for ever, so it is told plainly instead.
    if (!permanentDbError(err)) throw err
    log.error('code_ingest_unstorable', { attempt: id, err })
    return { status: 422, body: { error: 'The server could not store this part of your work.', code: 'unstorable' } }
  })
  if (outcome.status === 404) { await notFound(res, id); return }
  res.status(outcome.status).json(outcome.body)
})

/**
 * Why a submit would be refused, or null when it can seal. Asked twice with the same
 * `arrived`: before the warm-up, from an unlocked read (a submit that would be refused costs
 * no replay), and under the row lock, where it decides. Time limits are judged at `arrived`,
 * when this request's body had reached the server (lib/arrival.ts): time spent waiting for its
 * turn to be summarized (warmSummary) must not turn an on-time submit into a late or refused
 * one. Each request is judged at its own arrival, never another's.
 */
/** A submit from a writer that no longer holds the attempt, or naming a last event other than the server's. */
function staleSubmit(
  attempt: { writer: string | null; lastSeq: number },
  body: { writer?: unknown; lastSeq?: unknown },
): { status: number; body: Record<string, unknown> } | null {
  if (attempt.writer !== body.writer) {
    return { status: 409, body: { error: 'This attempt is open in another tab or device.', code: 'writer_superseded' } }
  }
  // The IDE says how far it has recorded. If the server holds less, events
  // are still on the student's machine and sealing now would drop them.
  if (body.lastSeq !== attempt.lastSeq) {
    return { status: 409, body: { error: 'Some of your work has not reached the server yet.', code: 'unsent', lastSeq: attempt.lastSeq } }
  }
  return null
}

function submitRefusal(
  attempt: { writer: string | null; lastSeq: number; deadlineAt: Date | null },
  a: { published: string | null; unlockAt: Date | null; lockAt: Date | null } | undefined,
  body: { writer?: unknown; lastSeq?: unknown },
  auto: boolean,
  arrived: number,
): { status: number; body: Record<string, unknown> } | null {
  const stale = staleSubmit(attempt, body)
  if (stale) return stale
  const blocked = (a && assignmentWriteBlock(a, 'grace', arrived)) ?? deadlineBlock(attempt.deadlineAt, 'grace', arrived)
  if (blocked) return blocked
  if (auto) {
    const ends = Math.min(attempt.deadlineAt?.getTime() ?? Infinity, a?.lockAt?.getTime() ?? Infinity)
    // A few seconds of slack: the workspace's estimate of the server clock is not exact.
    // The record pages name the limit of a seal this close before it (src/code/sealLimit.ts).
    if (!(ends <= arrived + AUTO_SUBMIT_SLACK_MS)) {
      return { status: 409, body: { error: 'Time is not up yet.', code: 'not_due', endsAt: Number.isFinite(ends) ? new Date(ends) : null, serverNow: Date.now() } }
    }
  }
  return null
}

/**
 * Submits of one attempt are handled one after another, in the order they reached this handler.
 * A copy sent again while an earlier one still waits for its turn (the workspace gave up waiting
 * after 25 s; its automatic submit at the limit) is judged at its own arrival like any other, and
 * goes after the earlier one: the earlier copy, if it can seal, seals first, and the later one is
 * then answered `already`. Copies of one attempt that arrive together would otherwise race for
 * the row lock, and the later copy (automatic, after the limit) could seal first.
 */
const submitTurns = new Map<string, Promise<void>>()
/** For tests: attempts with a submit in its turn or waiting for one. */
export const submitTurnsHeld = () => submitTurns.size
export async function inSubmitTurn<T>(id: string, work: () => Promise<T>): Promise<T> {
  const before = submitTurns.get(id)
  let finished!: () => void
  const mine = new Promise<void>((resolve) => { finished = resolve })
  const tail = before ? before.then(() => mine) : mine
  submitTurns.set(id, tail)
  try {
    await before
    return await work()
  } finally {
    finished()
    if (submitTurns.get(id) === tail) submitTurns.delete(id)
  }
}

router.post('/attempts/:id/submit', requireUserOrGone, perStudent, async (req, res) => {
  // Stamped once the body had been read, before the caller was looked up (lib/arrival.ts). The
  // submit is judged at this moment, and sealed as made at it.
  const arrived = arrivedAt(req)
  const id = String(req.params.id)
  const body = (req.body ?? {}) as { writer?: unknown; lastSeq?: unknown; reflection?: unknown; auto?: unknown }
  if (!UUID.test(id)) {
    res.status(404).json({ error: 'not found' })
    return
  }
  // The workspace's own submit when its countdown reached zero. It is
  // recorded as automatic, and refused while the server's clock says time
  // is not up yet (a laptop clock that jumped forward must not end a test).
  const auto = body.auto === true
  // Prose, never replayed: a character PostgreSQL text cannot hold (U+0000, half
  // of a surrogate pair) is replaced by U+FFFD rather than failing the submit.
  const reflection = typeof body.reflection === 'string' ? storableText(body.reflection.trim().slice(0, 4000)) : ''
  // Judged against what the server holds as this request arrives, before it waits behind an
  // earlier copy: a copy naming events the server does not hold yet (or another tab's writer)
  // is refused now. Waiting its turn must not give those events time to arrive after a limit
  // and be sealed under this request's earlier arrival time.
  {
    const c = schema.codeAttempts
    const [now] = await db.select({ userId: c.userId, submittedAt: c.submittedAt, writer: c.writer, lastSeq: c.lastSeq })
      .from(c).where(eq(c.id, id)).limit(1)
    if (now && now.userId === req.user!.id && !now.submittedAt) {
      const stale = staleSubmit(now, body)
      if (stale) {
        res.status(stale.status).json(stale.body)
        return
      }
    }
  }
  const outcome = await inSubmitTurn(id, async () => {
    // The replay behind the summary runs before the row lock is taken (see sealAttempt), and
    // only for a submit that could go through: one the checks below would refuse (another
    // tab's writer, work not yet arrived, time not up, closed) must not cost a replay each time it is sent.
    const c = schema.codeAttempts
    const [own] = await db.select({ attempt: { userId: c.userId, submittedAt: c.submittedAt, writer: c.writer, lastSeq: c.lastSeq, deadlineAt: c.deadlineAt }, a: { published: schema.assignments.published, unlockAt: schema.assignments.unlockAt, lockAt: schema.assignments.lockAt } })
      .from(schema.codeAttempts).innerJoin(schema.assignments, eq(schema.assignments.id, schema.codeAttempts.assignmentId))
      .where(eq(schema.codeAttempts.id, id)).limit(1)
    if (own && own.attempt.userId === req.user!.id && !own.attempt.submittedAt && !submitRefusal(own.attempt, own.a, body, auto, arrived)) {
      // Bounded (WARM.submitWaitMs, a backstop): past it the seal replays the record itself.
      await waitForWarm(id, own.attempt.lastSeq, WARM.submitWaitMs)
    }
    return db.transaction(async (tx) => {
      const [attempt] = await tx.select().from(schema.codeAttempts)
        .where(eq(schema.codeAttempts.id, id)).for('update').limit(1)
      if (!attempt || attempt.userId !== req.user!.id) return { status: 404, body: { error: 'not found' } }
      if (attempt.submittedAt) {
        // Whether the seal that stands was automatic (the countdown's submit, or the sweep), so the page words it truthfully.
        const [stored] = await tx.select({ auto: schema.codeSubmissions.autoSubmitted }).from(schema.codeSubmissions)
          .where(eq(schema.codeSubmissions.attemptId, id)).limit(1)
        return { status: 200, body: { submitted: true, already: true, auto: stored?.auto === true } }
      }
      const [a] = await tx.select().from(schema.assignments).where(eq(schema.assignments.id, attempt.assignmentId)).limit(1)
      const refused = submitRefusal(attempt, a, body, auto, arrived)
      if (refused) return refused
      await sealAttempt(tx, attempt, { reflection: reflection || null, auto, byWriter: true, submittedAt: new Date(arrived) })
      return { status: 200, body: { submitted: true, already: false } }
    })
  })
  if (outcome.status === 404) { await notFound(res, id); return }
  if (outcome.status === 200 && outcome.body.already === false) {
    noteOwnSeal(id)
    log.info('code_attempt_submitted', { attempt: id })
  }
  res.status(outcome.status).json(outcome.body)
})

/** True when one of two attempts was submitted before the other started: one after the other
 *  (a shared computer, a student signing out after submitting), not two open at once. */
const oneAfterOther = (a: { startedAt: Date; submittedAt: Date | null }, b: { startedAt: Date; submittedAt: Date | null }) =>
  (!!a.submittedAt && a.submittedAt.getTime() <= b.startedAt.getTime()) || (!!b.submittedAt && b.submittedAt.getTime() <= a.startedAt.getTime())

/** Attempts on `assignmentId` other than `except` whose identity belongs to browser lineage `lineage`. */
async function sameBrowserAttempts(assignmentId: string, lineage: string, except: { id: string; startedAt: Date; submittedAt: Date | null }) {
  const rows = await db
    .select({ attemptId: schema.codeAttempts.id, name: schema.users.name, startedAt: schema.codeAttempts.startedAt, submittedAt: schema.codeAttempts.submittedAt })
    .from(schema.codeAttempts)
    .innerJoin(schema.users, eq(schema.users.id, schema.codeAttempts.userId))
    .where(and(
      eq(schema.codeAttempts.assignmentId, assignmentId),
      sql`coalesce(${schema.users.browserLineage}, ${schema.users.id}) = ${lineage}`,
      sql`${schema.codeAttempts.id} <> ${except.id}`,
    ))
    .orderBy(asc(schema.codeAttempts.startedAt))
    .limit(50)
  return rows.map(({ submittedAt: _s, ...o }, k) => ({ ...o, oneAfterOther: oneAfterOther(rows[k], except) }))
}

/** Its own budget, apart from claim and submit: the workspace asks once per
 *  page load and an instructor once per record opened, and each answer reads
 *  the whole event list. */
const recordLimiter = rateLimit({
  windowMs: 60_000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id ?? (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
  message: { error: 'Too many records opened in the last minute. Wait a moment, then reload.', code: 'rate_limited' },
})

/** The whole record of one attempt. The student who made it and the
 *  instructor who owns the assignment get the same events; only hidden tests
 *  differ. */
router.get('/attempts/:id/record', requireUserOrGone, recordLimiter, async (req, res) => {
  const id = String(req.params.id)
  if (!UUID.test(id)) {
    res.status(404).json({ error: 'not found' })
    return
  }
  const [attempt] = await db.select().from(schema.codeAttempts).where(eq(schema.codeAttempts.id, id)).limit(1)
  if (!attempt) {
    await notFound(res, id)
    return
  }
  const isOwner = attempt.userId === req.user!.id
  const isInstructor = !isOwner && (await ownsAssignment(req.user!, attempt.assignmentId))
  if (!isOwner && !isInstructor) {
    res.status(404).json({ error: 'not found' })
    return
  }
  const [[row], [student], events, eventTimes, runs, [submission]] = await Promise.all([
    db.select({ a: schema.assignments, c: schema.codeConfigs }).from(schema.assignments)
      .innerJoin(schema.codeConfigs, eq(schema.codeConfigs.assignmentId, schema.assignments.id))
      .where(eq(schema.assignments.id, attempt.assignmentId)).limit(1),
    db.select({ name: schema.users.name, handle: schema.users.handle, role: schema.users.role, browserLineage: schema.users.browserLineage, ltiUserId: schema.users.ltiUserId })
      .from(schema.users).where(eq(schema.users.id, attempt.userId)).limit(1),
    loadEvents(db, id),
    db.select({ seq: schema.codeEvents.seq, receivedAt: schema.codeEvents.receivedAt }).from(schema.codeEvents)
      .where(eq(schema.codeEvents.attemptId, id)).orderBy(asc(schema.codeEvents.seq)),
    db.select({ runId: schema.codeRuns.runId, output: schema.codeRuns.output }).from(schema.codeRuns)
      .where(eq(schema.codeRuns.attemptId, id)).orderBy(asc(schema.codeRuns.id)),
    db.select().from(schema.codeSubmissions).where(eq(schema.codeSubmissions.attemptId, id)).limit(1),
  ])
  if (!row) {
    res.status(404).json({ error: 'not found' })
    return
  }
  const runIds = new Set(events.flatMap((e) => (e.type === 'run' ? [e.runId] : [])))
  const { visible, hidden, visibleCount } = testFacts(row.c.tests)
  const hiddenOnly = new Set(isInstructor ? hidden.filter((n) => !visible.includes(n)) : [])
  // Late arrivals and the test bound as the roster states them: for a sealed
  // attempt, against the close, deadline and visible tests as they were at
  // seal (stored with its summary); otherwise, or for a summary stored before
  // it kept them, as they are now.
  const sealed = submission?.summary as AttemptSummary | null | undefined
  const basis: SummaryBasis = sealed?.basis ?? {
    asOf: 'now', at: new Date().toISOString(), lockAt: row.a.lockAt?.toISOString() ?? null,
    deadlineAt: attempt.deadlineAt?.toISOString() ?? null, visibleTests: visibleCount,
  }
  const late = sealed?.basis
    ? sealed.late ?? { afterDeadline: null, afterClose: null }
    : (await lateArrivals(db, [attempt], row.a.lockAt)).get(attempt.id)
  // Facts the server checks itself (src/lib/code/recordChecks.ts).
  const shapes = new ShapeCounter()
  for (const e of events) shapes.add(e)
  // As checked at seal when the summary kept them; otherwise checked now, within
  // NOTE_CHECK_LIMITS and remembered for this record (lib/codeAttempts.ts).
  const notes = sealed?.noteChecks
    ? { checks: sealed.noteChecks, limited: sealed.noteChecksLimited ?? null }
    : await workspaceNoteChecks(attempt, events, runs, { title: row.a.title, instructions: row.a.instructions, tests: row.c.tests })
  res.json({
    viewer: isInstructor ? 'instructor' : 'student',
    // Which data notice the attempt began under (code_attempts.notice_*; both null before they were kept).
    notice: { version: attempt.noticeVersion, mode: attempt.noticeMode },
    // Whether staff can delete coding records on this server (the notice's text for that state).
    dataDeletion: codeDeletionEnabled(),
    // The viewer may delete this attempt (the setting is on, and write access: not a course's
    // TAs, never the student).
    canDelete: codeDeletionEnabled() && isInstructor && (await ownsAssignment(req.user!, attempt.assignmentId, 'write')),
    attempt: {
      id: attempt.id,
      assignmentId: attempt.assignmentId,
      startedAt: attempt.startedAt,
      lastSeenAt: attempt.lastSeenAt,
      submittedAt: attempt.submittedAt,
      deadlineAt: attempt.deadlineAt,
      lastSeq: attempt.lastSeq,
      chain: attempt.chain,
    },
    assignment: { id: row.a.id, title: row.a.title, instructions: row.a.instructions, lockAt: row.a.lockAt },
    config: {
      language: row.c.language,
      entry: row.c.entry,
      tests: isInstructor ? row.c.tests : visibleTests(row.c.tests),
      settings: row.c.settings,
    },
    studentName: student?.name ?? '',
    // Whether the name was typed on the entry page (a link identity) or is an account's own.
    nameTyped: !!student && student.handle.startsWith('quiz-') && student.role === 'student',
    // How the name was established: 'lms' (a course launch), 'typed' (the entry link) or 'account'.
    identity: student ? identityOf(student, await inLmsCourse({ id: attempt.userId, ltiUserId: student.ltiUserId }, row.a)) : null,
    // Other attempts on this assignment from the same browser (see users.browserLineage), instructor only.
    sameBrowser: isInstructor && student ? await sameBrowserAttempts(attempt.assignmentId, student.browserLineage ?? attempt.userId, attempt) : [],
    starter: attempt.starter,
    files: attempt.files,
    events,
    // Server receipt time per event, ms. Parallel to `events`.
    receivedAt: eventTimes.map((r) => new Date(r.receivedAt).getTime()),
    // Events the server received after the attempt's deadline / the
    // assignment's close (by receipt time, not the event's own ts). Accepted
    // inside the ingest grace, and part of `files` and the submission.
    late: late ?? { afterDeadline: null, afterClose: null },
    // What `late` and the test bound were measured against: 'seal' or 'now'.
    basis,
    // Events with a shape this workspace does not record under their label.
    shapes: shapes.result(),
    // The server's own check of each fact the workspace noted about a paste.
    workspaceNoteChecks: notes.checks,
    // Set when not every workspace note was checked (NOTE_CHECK_LIMITS); null otherwise.
    workspaceNoteChecksLimited: notes.limited,
    // 'seal' when the checks were made as the attempt was sealed, 'now' otherwise.
    workspaceNoteChecksAsOf: sealed?.noteChecks ? 'seal' : 'now',
    // Events the student's browser tried to send after the attempt was sealed
    // or its time and grace were over: refused, not in `events`. Its claim.
    refused: refusedOf(attempt),
    // Outputs of runs in `events` only, bounded per attempt; each as the
    // student's browser reported it (`reportedBy`).
    runs: servedRuns(runs, runIds, hiddenOnly),
    runOutputLimits: RUN_OUTPUT_LIMITS,
    submission: submission
      ? { files: submission.files, reflection: submission.reflection, autoSubmitted: submission.autoSubmitted, createdAt: submission.createdAt }
      : null,
    serverNow: Date.now(),
  })
})

/* ─────────────────────────── instructor ─────────────────────────── */

type ConfigInput = {
  title?: unknown; instructions?: unknown; language?: unknown; entry?: unknown; starter?: unknown
  tests?: unknown; settings?: unknown; timeLimitMin?: unknown; unlockAt?: unknown; lockAt?: unknown; published?: unknown
  /** Course launches only (stored as settings.lmsOnly). Also read from settings.lmsOnly. */
  lmsOnly?: unknown
}

function parseConfig(body: ConfigInput, partial: boolean) {
  const errors: string[] = []
  const assignment: Record<string, unknown> = {}
  const config: Record<string, unknown> = {}
  // Kept apart from `settings`, which a PATCH replaces whole: a client that
  // does not know this flag must not turn it off by saving other settings.
  const rawLms = body.lmsOnly !== undefined ? body.lmsOnly : (body.settings as { lmsOnly?: unknown } | null | undefined)?.lmsOnly
  if (rawLms !== undefined && typeof rawLms !== 'boolean') errors.push('lmsOnly must be true or false.')
  const lmsOnly = typeof rawLms === 'boolean' ? rawLms : undefined

  if (body.title !== undefined || !partial) {
    const t = String(body.title ?? '').trim()
    if (!t || t.length > 300) errors.push('A title is required (300 characters at most).')
    else assignment.title = storableText(t)
  }
  if (body.instructions !== undefined) {
    const text = body.instructions === null ? null : storableText(String(body.instructions))
    if (text && text.length > 20_000) errors.push('Instructions are limited to 20,000 characters.')
    else assignment.instructions = text
  }
  if (body.language !== undefined || !partial) {
    if (!CODE_LANGUAGES.includes(body.language as Language)) errors.push(`Language must be one of: ${CODE_LANGUAGES.join(', ')}.`)
    else config.language = body.language
  }
  if (body.starter !== undefined || !partial) {
    const problem = filesProblem(body.starter)
    const files = body.starter as FileMap
    if (problem) errors.push(`Starter files: ${problem}.`)
    else if (Object.keys(files).length === 0) errors.push('Add at least one starter file.')
    else if (Object.values(files).reduce((n, s) => n + s.length, 0) > STARTER_CHARS) errors.push('Starter files are too large (400,000 characters at most in total).')
    else config.starter = files
  }
  if (body.entry !== undefined || !partial) {
    if (!validPath(body.entry)) errors.push('Choose the file that Run executes.')
    else config.entry = body.entry
  }
  if (body.tests !== undefined) {
    if (!Array.isArray(body.tests) || body.tests.length > 50) errors.push('Tests must be a list of at most 50.')
    else {
      const tests: CodeTest[] = []
      for (const raw of body.tests as Array<Record<string, unknown>>) {
        const name = String(raw?.name ?? '').trim()
        const stdin = String(raw?.stdin ?? '')
        const expected = String(raw?.expected ?? '')
        if (!name || name.length > 120 || stdin.length > 20_000 || expected.length > 20_000) {
          errors.push('Each test needs a name; input and expected output are limited to 20,000 characters.')
          break
        }
        tests.push({ name, stdin, expected, ...(raw?.hidden === true ? { hidden: true } : {}) })
      }
      config.tests = tests
    }
  }
  if (body.settings !== undefined) {
    const s = (body.settings ?? {}) as Record<string, unknown>
    const settings: CodeSettings = {}
    if (s.runSeconds !== undefined) {
      const n = Number(s.runSeconds)
      if (!Number.isInteger(n) || n < 1 || n > 120) errors.push('Run time limit must be 1 to 120 seconds.')
      else settings.runSeconds = n
    }
    if (s.reflection !== undefined) settings.reflection = !!s.reflection
    config.settings = settings
  }
  if (body.timeLimitMin !== undefined) {
    if (body.timeLimitMin === null) assignment.timeLimitMin = null
    else {
      const n = Number(body.timeLimitMin)
      if (!Number.isInteger(n) || n < 1 || n > 600) errors.push('Time limit must be 1 to 600 minutes.')
      else assignment.timeLimitMin = n
    }
  }
  for (const k of ['unlockAt', 'lockAt'] as const) {
    if (body[k] === undefined) continue
    if (body[k] === null) assignment[k] = null
    else {
      const d = new Date(String(body[k]))
      if (Number.isNaN(d.getTime())) errors.push(`${k === 'unlockAt' ? 'Opens' : 'Closes'}: not a valid date.`)
      else assignment[k] = d
    }
  }
  if (body.published !== undefined) assignment.published = body.published === true || body.published === 'true' ? 'true' : 'false'
  return { errors, assignment, config, lmsOnly }
}

/** Settings as stored: the parsed ones (or the current ones), with the course-launch flag decided separately. */
function withLmsOnly(settings: CodeSettings, lmsOnly: boolean): CodeSettings {
  const { lmsOnly: _drop, ...rest } = settings
  return lmsOnly ? { ...rest, lmsOnly: true } : rest
}
const NOT_LMS = 'Only an assignment opened from a Canvas course can be limited to course launches.'

const closesBeforeOpens = (opens: unknown, closes: unknown) =>
  opens instanceof Date && closes instanceof Date && closes.getTime() <= opens.getTime()

/** The entry file must be one of the starter files. */
const entryMissing = (starter: FileMap, entry: string) => !Object.prototype.hasOwnProperty.call(starter, entry)

router.post('/assignments', requireInstructor, async (req, res) => {
  const { errors, assignment, config, lmsOnly } = parseConfig((req.body ?? {}) as ConfigInput, false)
  if (!errors.length && entryMissing(config.starter as FileMap, config.entry as string)) errors.push('The Run file must be one of the starter files.')
  if (!errors.length && closesBeforeOpens(assignment.unlockAt, assignment.lockAt)) errors.push('Closes must be after Opens.')
  // A new assignment here has no course; one becomes a course's through setup (below).
  if (!errors.length && lmsOnly) errors.push(NOT_LMS)
  if (errors.length) {
    res.status(400).json({ error: errors.join(' ') })
    return
  }
  const created = await db.transaction(async (tx) => {
    const [a] = await tx.insert(schema.assignments).values({
      ...(assignment as { title: string }),
      mode: 'code',
      createdBy: req.user!.id,
      published: (assignment.published as string | undefined) ?? 'false',
      entryToken: randomBytes(9).toString('base64url'),
      // The built-in assistant is a writing feature; it is not offered here.
      aiEnabled: false,
    }).returning()
    const [c] = await tx.insert(schema.codeConfigs).values({
      assignmentId: a.id,
      language: config.language as string,
      entry: config.entry as string,
      starter: config.starter as FileMap,
      tests: (config.tests as CodeTest[] | undefined) ?? [],
      settings: (config.settings as CodeSettings | undefined) ?? {},
    }).returning()
    return { a, c }
  })
  res.json({ assignment: created.a, config: created.c })
})

/**
 * A coding assignment the caller may read (mode 'read': the creator of a
 * standalone one, a course's instructors and TAs) or change (mode 'write':
 * not TAs, who get 403 read_only). Rules: server/lib/courseAccess.ts.
 */
async function ownedCodeAssignment(req: Request, res: Response, mode: 'read' | 'write' = 'read') {
  const id = String(req.params.id)
  if (!UUID.test(id) || !(await ownsAssignment(req.user!, id, mode))) {
    if (mode === 'write' && UUID.test(id) && (await ownsAssignment(req.user!, id, 'read'))) {
      res.status(403).json({ error: "Only this course's instructors can change this assignment.", code: 'read_only' })
    } else {
      res.status(404).json({ error: 'not found' })
    }
    return null
  }
  const [row] = await db
    .select({ a: schema.assignments, c: schema.codeConfigs })
    .from(schema.assignments)
    .innerJoin(schema.codeConfigs, eq(schema.codeConfigs.assignmentId, schema.assignments.id))
    .where(eq(schema.assignments.id, id)).limit(1)
  if (!row) {
    res.status(404).json({ error: 'not found' })
    return null
  }
  return row
}

router.get('/assignments/:id', requireInstructor, async (req, res) => {
  const row = await ownedCodeAssignment(req, res)
  if (!row) return
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.codeAttempts)
    .where(eq(schema.codeAttempts.assignmentId, row.a.id))
  res.json({ assignment: row.a, config: row.c, attempts: n, ...await accessOf(req, row.a) })
})

/** What the instructor pages need to know about the caller and the assignment's course link. */
async function accessOf(req: Request, a: typeof schema.assignments.$inferSelect) {
  return { canEdit: await ownsAssignment(req.user!, a.id, 'write'), lmsLinked: isLmsLinked(a) }
}

router.patch('/assignments/:id', requireInstructor, async (req, res) => {
  const row = await ownedCodeAssignment(req, res, 'write')
  if (!row) return
  const { errors, assignment, config, lmsOnly } = parseConfig((req.body ?? {}) as ConfigInput, true)
  if (errors.length) {
    res.status(400).json({ error: errors.join(' ') })
    return
  }
  if (lmsOnly && !isLmsLinked(row.a)) {
    res.status(400).json({ error: NOT_LMS, code: 'not_lms' })
    return
  }
  const outcome = await db.transaction(async (tx) => {
    // Same lock /start takes, so a starter change cannot interleave with an
    // attempt being created from the old one.
    const [now] = await tx.select().from(schema.assignments)
      .where(eq(schema.assignments.id, row.a.id)).for('update')
    const [cur] = await tx.select().from(schema.codeConfigs).where(eq(schema.codeConfigs.assignmentId, row.a.id)).limit(1)
    const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(schema.codeAttempts)
      .where(eq(schema.codeAttempts.assignmentId, row.a.id))
    // Sending a field with the value it already has is not a change.
    const changesWork = (config.starter !== undefined && !sameFiles(config.starter as FileMap, cur.starter))
      || (config.language !== undefined && config.language !== cur.language)
      || (config.entry !== undefined && config.entry !== cur.entry)
      || (assignment.timeLimitMin !== undefined && assignment.timeLimitMin !== now.timeLimitMin)
    if (n > 0 && changesWork) {
      return { status: 409, body: {
        error: 'Students have already started. Language, starter files, the Run file and the time limit can no longer change.',
        code: 'attempts_exist',
      } }
    }
    const starter = (config.starter as FileMap | undefined) ?? cur.starter
    const entry = (config.entry as string | undefined) ?? cur.entry
    if (entryMissing(starter, entry)) return { status: 400, body: { error: 'The Run file must be one of the starter files.' } }
    const opens = assignment.unlockAt !== undefined ? assignment.unlockAt : now.unlockAt
    const closes = assignment.lockAt !== undefined ? assignment.lockAt : now.lockAt
    if (closesBeforeOpens(opens, closes)) return { status: 400, body: { error: 'Closes must be after Opens.' } }
    // settings.lmsOnly changes only when the request names it.
    if (config.settings !== undefined || lmsOnly !== undefined) {
      config.settings = withLmsOnly((config.settings as CodeSettings | undefined) ?? cur.settings ?? {}, lmsOnly ?? lmsOnlyOf(cur))
    }
    if (Object.keys(assignment).length) await tx.update(schema.assignments).set(assignment).where(eq(schema.assignments.id, row.a.id))
    if (Object.keys(config).length) {
      await tx.update(schema.codeConfigs).set({ ...config, updatedAt: new Date() }).where(eq(schema.codeConfigs.assignmentId, row.a.id))
    }
    const [a] = await tx.select().from(schema.assignments).where(eq(schema.assignments.id, row.a.id)).limit(1)
    const [c] = await tx.select().from(schema.codeConfigs).where(eq(schema.codeConfigs.assignmentId, row.a.id)).limit(1)
    return { status: 200, body: { assignment: a, config: c } }
  })
  res.status(outcome.status).json(outcome.body)
})

/**
 * Making a course's assignment a coding assignment ("setup").
 *
 * The row is the one a Canvas launch or sync already tied to the Canvas
 * assignment, by the rules in routes/lti.ts and lib/canvasSync.ts; setup
 * changes it in place (mode 'code', a config, an entry token) and never moves
 * a Canvas id or context from one row to another. So it is open to the
 * course's instructors (write access) and only for an LMS-linked row with no
 * writing work on it (lib/writingWork.ts). A session opened with nothing in
 * it does not block setup once its editor has been closed (not seen in the
 * last 15 minutes; until then setup answers 409 session_open and the
 * instructor tries again later). It is kept as it is, never deleted: it stays
 * stored, the coding pages do not show it, and the writing routes and the
 * deadline sweeper write nothing more to it (routes/sessions.ts, lib/deadlineSweeper.ts).
 *
 *   GET  /api/code/assignments/:id/setup   whether it can be set up, and by the caller
 *   POST /api/code/assignments/:id/setup   body: the same fields as POST /assignments
 */
type SetupBlock = 'not_lms' | 'quiz' | 'has_sessions' | null
/** Why this row cannot become a coding assignment (not counting writing work, which setupRefusal checks). */
const kindBlock = (a: typeof schema.assignments.$inferSelect): 'not_lms' | 'quiz' | null =>
  !isLmsLinked(a) ? 'not_lms' : a.mode === 'quiz' ? 'quiz' : null
const SETUP_REFUSED: Record<'not_lms' | 'quiz', string> = {
  not_lms: 'This assignment was not opened from a Canvas course. Create a new coding assignment instead.',
  quiz: 'This assignment is a timed writing quiz. Create a new coding assignment instead.',
}
/** The has_sessions refusal: whose work is in the way, and what the instructor can do instead. */
const hasWorkRefusal = (people: number) =>
  `${people === 1 ? '1 student has' : `${people} students have`} already written in this assignment, so it stays a writing assignment and that work is kept. ` +
  'For the coding work, add another assignment in Canvas that opens DraftTrace and set that one up as a coding assignment.'
/** The session_open refusal: a student has the writing editor open on it right now (lib/writingWork.ts). */
const openNowRefusal = (n: number) =>
  `${n === 1 ? 'A student has' : `${n} students have`} this assignment open in the writing editor right now, with nothing written yet. ` +
  'Nothing was changed. Try again in a few minutes: it can be set up once it has been closed for 15 minutes.'
async function setupRefusal(a: typeof schema.assignments.$inferSelect): Promise<{ code: Exclude<SetupBlock, null>; error: string } | null> {
  const kind = kindBlock(a)
  if (kind) return { code: kind, error: SETUP_REFUSED[kind] }
  const work = await writingWorkOn(db, a.id)
  return work.sessions > 0 ? { code: 'has_sessions', error: hasWorkRefusal(work.people) } : null
}

router.get('/assignments/:id/setup', requireInstructor, async (req, res) => {
  const id = String(req.params.id)
  if (!UUID.test(id) || !(await ownsAssignment(req.user!, id, 'read'))) {
    res.status(404).json({ error: 'not found' })
    return
  }
  const [a] = await db.select().from(schema.assignments).where(eq(schema.assignments.id, id)).limit(1)
  if (!a) {
    res.status(404).json({ error: 'not found' })
    return
  }
  const isCode = a.mode === 'code'
  const block = isCode ? null : await setupRefusal(a)
  res.json({
    assignment: { id: a.id, title: a.title, unlockAt: a.unlockAt, lockAt: a.lockAt, published: a.published, canvasAssignmentId: a.canvasAssignmentId },
    isCode,
    canEdit: await ownsAssignment(req.user!, id, 'write'),
    convertible: !isCode && !block,
    reason: block ? block.error : null,
    // The instructor chose "Keep this as a writing assignment" (mode 'assignment'):
    // a launch marked for code then opens it as writing for everyone.
    keptAsWriting: a.mode === 'assignment',
  })
})

/**
 * "Keep this as a writing assignment": the instructor's answer for a Canvas
 * link marked for code (custom_drafttrace_kind=code, routes/lti.ts) that is
 * meant for writing after all. Stored as mode 'assignment', the explicit form
 * of the ordinary writing mode (null): every reader treats both as plain
 * writing, and the launch then ignores the marker for everyone. Setting it up
 * as code later stays possible.
 *
 *   POST /api/code/assignments/:id/keep-writing
 */
router.post('/assignments/:id/keep-writing', requireInstructor, async (req, res) => {
  const id = String(req.params.id)
  if (!UUID.test(id) || !(await ownsAssignment(req.user!, id, 'write'))) {
    if (UUID.test(id) && (await ownsAssignment(req.user!, id, 'read'))) {
      res.status(403).json({ error: "Only this course's instructors can change this assignment.", code: 'read_only' })
    } else {
      res.status(404).json({ error: 'not found' })
    }
    return
  }
  const outcome = await db.transaction(async (tx) => {
    const [a] = await tx.select().from(schema.assignments).where(eq(schema.assignments.id, id)).for('update').limit(1)
    if (!a) return { status: 404, body: { error: 'not found' } }
    if (a.mode === 'code') return { status: 409, body: { error: 'This assignment is already a coding assignment.', code: 'already_code' } }
    if (a.mode === 'quiz') return { status: 409, body: { error: SETUP_REFUSED.quiz, code: 'quiz' } }
    if (!isLmsLinked(a)) return { status: 409, body: { error: SETUP_REFUSED.not_lms, code: 'not_lms' } }
    const [updated] = a.mode === 'assignment'
      ? [a]
      : await tx.update(schema.assignments).set({ mode: 'assignment' }).where(eq(schema.assignments.id, id)).returning()
    return { status: 200, body: { assignment: { id: updated.id, mode: updated.mode } } }
  })
  if (outcome.status === 200) log.info('code_setup_kept_writing', { assignment: id })
  res.status(outcome.status).json(outcome.body)
})

router.post('/assignments/:id/setup', requireInstructor, async (req, res) => {
  const id = String(req.params.id)
  if (!UUID.test(id) || !(await ownsAssignment(req.user!, id, 'write'))) {
    if (UUID.test(id) && (await ownsAssignment(req.user!, id, 'read'))) {
      res.status(403).json({ error: "Only this course's instructors can set up this assignment.", code: 'read_only' })
    } else {
      res.status(404).json({ error: 'not found' })
    }
    return
  }
  const { errors, assignment, config, lmsOnly } = parseConfig((req.body ?? {}) as ConfigInput, false)
  if (!errors.length && entryMissing(config.starter as FileMap, config.entry as string)) errors.push('The Run file must be one of the starter files.')
  if (!errors.length && closesBeforeOpens(assignment.unlockAt, assignment.lockAt)) errors.push('Closes must be after Opens.')
  if (errors.length) {
    res.status(400).json({ error: errors.join(' ') })
    return
  }
  const outcome = await db.transaction(async (tx) => {
    // The writing routes take this row lock before adding a session, so none can slip in between the check and the change.
    const [a] = await tx.select().from(schema.assignments).where(eq(schema.assignments.id, id)).for('update').limit(1)
    if (!a) return { status: 404, body: { error: 'not found' } }
    if (a.mode === 'code') return { status: 409, body: { error: 'This assignment is already a coding assignment.', code: 'already_code' } }
    const kind = kindBlock(a)
    if (kind) return { status: 409, body: { error: SETUP_REFUSED[kind], code: kind } }
    // Every session on it is locked, then judged in a statement of its own:
    // work any writer added before the lock is seen, and a writer arriving
    // later waits and then finds the row a coding assignment, which the
    // writing routes refuse. Sessions opened with nothing in them and not
    // open now stay as they are (nothing is deleted); any work at all, or an
    // editor open now, refuses setup.
    const sessions = await lockedSessionsWithoutWork(tx, id)
    if (sessions.withWork > 0) return { status: 409, body: { error: hasWorkRefusal(sessions.people), code: 'has_sessions' } }
    // Nothing written yet, but someone may be about to: a blank editor open now. Once the row is
    // a coding assignment their typing would be refused, so setup waits until it has been closed.
    if (sessions.active.length > 0) return { status: 409, body: { error: openNowRefusal(sessions.active.length), code: 'session_open' } }
    const [updated] = await tx.update(schema.assignments).set({
      ...assignment,
      mode: 'code',
      published: (assignment.published as string | undefined) ?? a.published ?? 'false',
      entryToken: a.entryToken ?? randomBytes(9).toString('base64url'),
      aiEnabled: false,
    }).where(eq(schema.assignments.id, id)).returning()
    const [c] = await tx.insert(schema.codeConfigs).values({
      assignmentId: id,
      language: config.language as string,
      entry: config.entry as string,
      starter: config.starter as FileMap,
      tests: (config.tests as CodeTest[] | undefined) ?? [],
      // Course launches only unless the instructor says otherwise: the point of a course link is a checked name.
      settings: withLmsOnly((config.settings as CodeSettings | undefined) ?? {}, lmsOnly ?? true),
    }).returning()
    return { status: 200, body: { assignment: updated, config: c } }
  })
  if (outcome.status === 200) log.info('code_assignment_setup', { assignment: id })
  res.status(outcome.status).json(outcome.body)
})

/** Roster: one row per attempt. Sealed attempts carry the summary computed
 *  at seal; attempts in progress a live one (see liveSummaries), which may be
 *  a little behind on a large class: `summaryAsOfSeq` < `events` and
 *  `summaryComputedAt` say by how much.
 *
 *  Identity: on a link, a student is whoever types a name, and a fresh
 *  browser (or "Not me") is a fresh identity, so one person can hold several
 *  attempts under one name, and two people can type the same name. Each row
 *  says whether its name was typed (`nameTyped`) or is an account's, which
 *  identity it belongs to (`userId`), and how many attempts on this assignment
 *  carry the same name (`sameNameAttempts`, this one included).
 *
 *  `sameBrowser` lists the other attempts here whose identity came from the
 *  same browser: a new name typed, or "Not me", in a browser that held another
 *  identity (users.browserLineage). A private window or another browser is
 *  not linked; this only removes the silent path. `refused` is work the
 *  student's browser tried to send after the attempt was sealed or its time
 *  was over (see noteRefused).
 *
 *  At most ROSTER_LIMIT rows, the first in that order; past it the reply says
 *  so (`capped`: how many it shows and how many there are). */
export const ROSTER_LIMIT = 2000
router.get('/assignments/:id/attempts', requireInstructor, async (req, res) => {
  const row = await ownedCodeAssignment(req, res)
  if (!row) return
  const fetched = await db
    .select({
      id: schema.codeAttempts.id,
      userId: schema.codeAttempts.userId,
      handle: schema.users.handle,
      role: schema.users.role,
      ltiUserId: schema.users.ltiUserId,
      lineage: schema.users.browserLineage,
      refusedThroughSeq: schema.codeAttempts.refusedThroughSeq,
      firstRefusedAt: schema.codeAttempts.firstRefusedAt,
      lastRefusedAt: schema.codeAttempts.lastRefusedAt,
      studentName: schema.users.name,
      startedAt: schema.codeAttempts.startedAt,
      lastSeenAt: schema.codeAttempts.lastSeenAt,
      submittedAt: schema.codeAttempts.submittedAt,
      deadlineAt: schema.codeAttempts.deadlineAt,
      events: schema.codeAttempts.lastSeq,
      autoSubmitted: schema.codeSubmissions.autoSubmitted,
      summary: schema.codeSubmissions.summary,
    })
    .from(schema.codeAttempts)
    .innerJoin(schema.users, eq(schema.users.id, schema.codeAttempts.userId))
    .leftJoin(schema.codeSubmissions, eq(schema.codeSubmissions.attemptId, schema.codeAttempts.id))
    .where(eq(schema.codeAttempts.assignmentId, row.a.id))
    .orderBy(asc(schema.users.name), desc(schema.codeAttempts.startedAt))
    .limit(ROSTER_LIMIT + 1)
  const rows = fetched.slice(0, ROSTER_LIMIT)
  const capped = fetched.length > ROSTER_LIMIT
    ? { shown: ROSTER_LIMIT, total: (await db.select({ n: sql<number>`count(*)::int` }).from(schema.codeAttempts).where(eq(schema.codeAttempts.assignmentId, row.a.id)))[0]?.n ?? fetched.length }
    : null
  // An attempt still in progress has no stored summary; an instructor watching
  // a timed test in class needs one, so it is worked out from the events so far.
  const inProgress = rows.filter((r) => !r.summary && r.events > 0).map((r) => ({ id: r.id, lastSeq: r.events, deadlineAt: r.deadlineAt }))
  const live = inProgress.length ? await liveSummaries(inProgress, { lockAt: row.a.lockAt, tests: row.c.tests }) : new Map()
  const nameKey = (n: string) => n.trim().replace(/\s+/g, ' ').toLowerCase()
  const sameName = new Map<string, number>()
  for (const r of rows) sameName.set(nameKey(r.studentName), (sameName.get(nameKey(r.studentName)) ?? 0) + 1)
  const { visibleCount } = testFacts(row.c.tests)
  // Attempts whose identities came from one browser (users.browserLineage).
  const byBrowser = new Map<string, Array<{ attemptId: string; name: string; startedAt: Date; submittedAt: Date | null }>>()
  for (const r of rows) {
    const key = r.lineage ?? r.userId
    byBrowser.set(key, [...byBrowser.get(key) ?? [], { attemptId: r.id, name: r.studentName, startedAt: r.startedAt, submittedAt: r.submittedAt }])
  }
  const members = await courseMembersAmong(rows.filter((r) => r.ltiUserId).map((r) => r.userId), row.a)
  const attempts = rows.map(({ handle, role, ltiUserId, lineage, refusedThroughSeq, firstRefusedAt, lastRefusedAt, ...r }) => {
    const l = live.get(r.id)
    const identity = identityOf({ handle, role, ltiUserId }, members.has(r.userId))
    return {
      ...r,
      // `oneAfterOther`: one of the two was submitted before the other started.
      sameBrowser: (byBrowser.get(lineage ?? r.userId) ?? []).filter((o) => o.attemptId !== r.id).sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime())
        .map(({ submittedAt: _s, ...o }) => ({ ...o, oneAfterOther: oneAfterOther({ startedAt: o.startedAt, submittedAt: _s }, r) })),
      refused: refusedOf({ lastSeq: r.events, refusedThroughSeq, firstRefusedAt, lastRefusedAt }),
      // A summary stored before test counts were bounded is bounded here, against
      // the tests as they are now; one bounded at seal keeps its own verdict.
      // Without the per-note checks a sealed summary keeps for the record page.
      summary: l ? l.summary : withoutNoteChecks(r.summary && !(r.summary as AttemptSummary).testsReportedBy ? boundTestClaims(r.summary as AttemptSummary, visibleCount) : r.summary),
      ...(l ? { summaryAsOfSeq: l.asOfSeq, summaryComputedAt: l.computedAt, summaryPending: l.pending } : {}),
      nameTyped: handle.startsWith('quiz-') && role === 'student',
      // 'lms': the name came with a course launch; 'typed': typed on the link; 'account': another account's own.
      identity,
      // An 'lms' attempt by someone the launch made staff of this course (instructor, TA, designer).
      courseStaff: identity === 'lms' && members.get(r.userId)?.staff === true,
      sameNameAttempts: sameName.get(nameKey(r.studentName)) ?? 1,
    }
  })
  res.json({
    assignment: row.a,
    config: { language: row.c.language, entry: row.c.entry, lmsOnly: lmsOnlyOf(row.c) },
    attempts,
    ...(capped ? { capped } : {}),
    ...await accessOf(req, row.a),
  })
})

/* ──────────────────────── course launch hand-off ──────────────────────── */

/**
 * The second half of the hand-off in lib/codeHandoff.ts (the first is a
 * launch, routes/lti.ts, or GET /lms/open below).
 *
 *   POST /api/code/lms/redeem   form: ticket, assignment
 *
 * A form post from this app's own hand-off page, never cross-site
 * (refuseCrossSite). Uses the ticket up, sets the identity cookie for the
 * ticket's person in this tab, and goes to the ticket's assignment.
 */
/** Its own budget: a GET, so a page elsewhere can make a student's browser
 *  ask for it, and that must never use up their claim and submit limit. */
const openLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id ?? (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
})
const formBody = express.urlencoded({ extended: false, limit: '4kb', parameterLimit: 10 })
const page = sendPage
const EXPIRED = 'This link from your course has expired or was already used. Go back to the course in Canvas, reload the page, and open the assignment again.'

router.post('/lms/redeem', formBody, async (req, res) => {
  const body = (req.body ?? {}) as { ticket?: unknown; assignment?: unknown }
  const used = redeemTicket(body.ticket)
  if (!used.ok) {
    log.info('code_handoff_refused', { reason: used.reason })
    page(res, 410, 'Open the assignment again', EXPIRED)
    return
  }
  // The form names the assignment its ticket was made for; a ticket moved
  // to another assignment's form is refused (and is used up all the same).
  if (body.assignment !== undefined && body.assignment !== used.assignmentId) {
    log.warn('code_handoff_refused', { reason: 'other_assignment' })
    page(res, 400, 'Open the assignment again', EXPIRED)
    return
  }
  const [[user], [a]] = await Promise.all([
    db.select().from(schema.users).where(eq(schema.users.id, used.userId)).limit(1),
    db.select({ entryToken: schema.assignments.entryToken, mode: schema.assignments.mode }).from(schema.assignments)
      .where(eq(schema.assignments.id, used.assignmentId)).limit(1),
  ])
  if (!user || !a?.entryToken || a.mode !== 'code') {
    page(res, 404, 'Assignment not found', 'This assignment is no longer available. Ask your instructor.')
    return
  }
  // The attributes an LMS account is issued with, but kept only while the
  // browser runs: this tab is a top-level one, often on a shared lab computer,
  // and closing the browser must sign the student out. The server still stops
  // honouring it after the usual 12 hours.
  issueUserCookie(res, user, { ...legacyReissueOptions(req, user), browserSession: true })
  log.info('code_handoff_used', { assignment: used.assignmentId })
  res.redirect(303, `/c/${encodeURIComponent(a.entryToken)}`)
})

/**
 * The hand-off page for someone already signed in through a course launch:
 * the student home inside the Canvas frame opens a coding assignment through
 * it. The ticket is for the caller's own identity only, so a page elsewhere
 * that sends someone here can at most sign them in as themselves.
 *
 *   GET /api/code/lms/open/:id
 *
 * Only a navigation from this app's own pages (or one the person typed): a
 * browser that says it comes from another site (Sec-Fetch-Site cross-site or
 * same-site) is refused before the limiter counts it or a ticket is made.
 * Browsers that send no Sec-Fetch-Site are let through, as before.
 */
function ownNavigationOnly(req: Request, res: Response, next: () => void) {
  const site = req.headers['sec-fetch-site']
  if (site !== undefined && site !== 'same-origin' && site !== 'none') {
    log.warn('code_handoff_refused', { reason: 'cross_site_open' })
    page(res, 403, 'Open the assignment from your course', 'Open this assignment from your course in Canvas.')
    return
  }
  next()
}

router.get('/lms/open/:id', ownNavigationOnly, requireUser, openLimiter, async (req, res) => {
  const id = String(req.params.id)
  const [row] = UUID.test(id)
    ? await db.select({ a: schema.assignments, c: schema.codeConfigs }).from(schema.assignments)
        .innerJoin(schema.codeConfigs, eq(schema.codeConfigs.assignmentId, schema.assignments.id))
        .where(eq(schema.assignments.id, id)).limit(1)
    : []
  const user = req.user!
  const mine = row
    ? (await db.select({ id: schema.codeAttempts.id }).from(schema.codeAttempts)
        .where(and(eq(schema.codeAttempts.userId, user.id), eq(schema.codeAttempts.assignmentId, id))).limit(1))[0]
    : undefined
  // Someone without a course launch who already has an attempt (they started
  // from the link): this browser holds their identity, so their entry page.
  if (row && row.a.mode === 'code' && !user.ltiUserId && mine && row.a.entryToken) {
    res.redirect(303, `/c/${encodeURIComponent(row.a.entryToken)}`)
    return
  }
  if (!row || row.a.mode !== 'code' || !user.ltiUserId || !(mine || (await inLmsCourse(user, row.a)))) {
    page(res, 404, 'Assignment not found', 'Open this assignment from your course in Canvas.')
    return
  }
  // The page names the assignment only where its entry page would.
  sendHandoff(res, user.id, { id: row.a.id, title: visibleTitle(row.a, !!mine, await ownsAssignment(user, row.a.id)) })
})

export default router

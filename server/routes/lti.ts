import { Router, raw } from 'express'
import crypto from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { syncCourseAssignments, canvasSyncConfigured, canvasCourseOfContext, type CourseCheck } from '../lib/canvasSync'
import { contextRole, launchShape, roleToAppRole } from '../lib/ltiRoles'
import { launchCourse, recordLaunchMembership } from '../lib/courseMembership'
import { issueUserCookie } from '../middleware/currentUser'
import { NonceStore } from '../lib/nonceStore'
import { sendHandoff, sendNotSetUp, visibleTitle } from '../lib/codeHandoff'
import { sessionsWithWork } from '../lib/writingWork'
import { settleCodeDuplicate } from '../lib/codeDuplicate'
import { ownsAssignment } from '../lib/assignmentAccess'
import { log } from '../lib/log'
import { newAssignmentAskAi } from '../lib/askAiDefault'

/**
 * LTI 1.1 tool provider — the teacher-installable launch path that works in the
 * Canvas sandbox without an account-admin Developer Key (which LTI 1.3 needs).
 *
 *   POST /api/lti/launch   — Canvas posts a signed (OAuth 1.0a HMAC-SHA1) form;
 *                            we verify it, map the launch to one of our users,
 *                            set the app session cookie, and redirect into the
 *                            editor (student) or the instructor view.
 *   GET  /api/lti/config   — quick health/config sanity check.
 *
 * Config via env: LTI_CONSUMER_KEY, LTI_SHARED_SECRET, LTI_LAUNCH_URL
 * (the exact public HTTPS URL Canvas is configured to launch — used to rebuild
 * the OAuth signature base string, since behind a tunnel req's host differs).
 */
const router = Router()

// Dev/tunnel defaults so a local Canvas sandbox launch works without config.
// These are PUBLIC and must never authenticate a real launch — see the
// production guard below.
const DEFAULT_CONSUMER_KEY = 'asu-writer-dev'
const DEFAULT_SHARED_SECRET = 'asu-writer-dev-secret'
const CONSUMER_KEY = process.env.LTI_CONSUMER_KEY ?? DEFAULT_CONSUMER_KEY
const SHARED_SECRET = process.env.LTI_SHARED_SECRET ?? DEFAULT_SHARED_SECRET
const LAUNCH_URL = process.env.LTI_LAUNCH_URL ?? '' // e.g. https://<tunnel>/api/lti/launch
const APP_BASE = process.env.LTI_APP_BASE ?? '' // public base for post-launch redirect
const MAX_SKEW_SEC = 600 // reject launches older than 10 min

/**
 * FAIL-CLOSED in production. If the shared secret or consumer key is missing or
 * still the public dev default, LTI 1.1 launches are refused entirely: otherwise
 * anyone who knows the (published) default secret could forge an OAuth-signed
 * launch and mint an instructor session for any identity. Dev keeps the defaults
 * so the sandbox/tunnel demo works.
 */
const LTI11_INSECURE_IN_PROD =
  process.env.NODE_ENV === 'production' &&
  (!process.env.LTI_SHARED_SECRET ||
    !process.env.LTI_CONSUMER_KEY ||
    SHARED_SECRET === DEFAULT_SHARED_SECRET ||
    CONSUMER_KEY === DEFAULT_CONSUMER_KEY)
if (LTI11_INSECURE_IN_PROD) {
  console.error(
    '[lti] REFUSING LTI 1.1 launches: LTI_CONSUMER_KEY / LTI_SHARED_SECRET are unset or still the public dev default in production. Set unique secrets to enable.',
  )
}

/**
 * OAuth 1.0a replay protection: a nonce may be used once. Without this, a
 * captured launch POST could be replayed for the whole timestamp window and
 * mint a valid session cookie. Each nonce is kept for twice the accepted
 * timestamp skew, so it outlives every timestamp it could be replayed with.
 * In-process (see NonceStore): the app must run as a single instance.
 */
const nonces = new NonceStore(MAX_SKEW_SEC * 2 * 1000)
const MAX_NONCE_CHARS = 256

// In-iframe cookie: Canvas embeds the tool, so the session cookie is third-party
// and must be SameSite=None; Secure (the tunnel/prod is HTTPS).
const LTI_COOKIE_OPTS = {
  httpOnly: true,
  sameSite: 'none' as const,
  secure: true,
  signed: true,
  maxAge: 1000 * 60 * 60 * 12,
}

/** RFC 3986 percent-encoding (stricter than encodeURIComponent). */
function enc(s: string): string {
  return encodeURIComponent(s).replace(
    /[!*'()]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  )
}

/** Verify an LTI 1.1 OAuth 1.0a HMAC-SHA1 body signature against the launch URL. */
function verifySignature(params: Record<string, string>, launchUrl: string): boolean {
  const given = params.oauth_signature
  if (!given) return false
  const base: Record<string, string> = { ...params }
  delete base.oauth_signature
  const norm = Object.keys(base)
    .sort()
    .map((k) => `${enc(k)}=${enc(base[k])}`)
    .join('&')
  const baseString = `POST&${enc(launchUrl)}&${enc(norm)}`
  const signingKey = `${enc(SHARED_SECRET)}&` // token secret is empty for LTI
  const computed = crypto.createHmac('sha1', signingKey).update(baseString).digest('base64')
  // constant-time compare
  const a = Buffer.from(computed)
  const b = Buffer.from(given)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

/**
 * What an admin checks before involving Canvas: whether launches will be
 * accepted here, and what is still missing. `ok` is false whenever launches
 * are refused, so this never reports a healthy setup that answers every
 * launch with 503. The public dev default key is never echoed as if it were
 * configured, and the secret is never reported.
 */
export function ltiConfigReport(env: NodeJS.ProcessEnv = process.env) {
  const production = env.NODE_ENV === 'production'
  const key = env.LTI_CONSUMER_KEY
  const secret = env.LTI_SHARED_SECRET
  const problems: string[] = []
  if (!key) problems.push('LTI_CONSUMER_KEY is not set.')
  else if (key === DEFAULT_CONSUMER_KEY) problems.push('LTI_CONSUMER_KEY is still the public development default.')
  if (!secret) problems.push('LTI_SHARED_SECRET is not set.')
  else if (secret === DEFAULT_SHARED_SECRET) problems.push('LTI_SHARED_SECRET is still the public development default.')
  if (!env.LTI_LAUNCH_URL) problems.push('LTI_LAUNCH_URL is not set (the exact public URL Canvas launches; signatures are checked against it).')
  if (!env.LTI_APP_BASE) problems.push('LTI_APP_BASE is not set (the public address students are sent to after a launch).')
  const credentialsReal = !!key && !!secret && key !== DEFAULT_CONSUMER_KEY && secret !== DEFAULT_SHARED_SECRET
  const launches: 'accepted' | 'refused' = production && !credentialsReal ? 'refused' : 'accepted'
  return {
    ok: launches === 'accepted',
    launches,
    mode: production ? 'production' : 'development',
    ...(launches === 'accepted' && !credentialsReal ? { note: 'Development only: launches signed with the public default credentials are accepted because NODE_ENV is not production.' } : {}),
    consumerKey: key && key !== DEFAULT_CONSUMER_KEY ? key : null,
    launchUrl: env.LTI_LAUNCH_URL || null,
    problems,
    usage: 'LTI 1.1 tool provider. POST a signed basic-lti-launch-request to /api/lti/launch.',
  }
}

router.get('/config', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(ltiConfigReport())
})

// Canvas posts application/x-www-form-urlencoded; parse it just for this route.
router.post('/launch', raw({ type: '*/*', limit: '512kb' }), async (req, res) => {
  // Fail closed in production if configured with the public dev credentials.
  if (LTI11_INSECURE_IN_PROD) {
    res.status(503).send('LTI 1.1 is not configured with production credentials')
    return
  }
  const body = req.body as Buffer
  const params: Record<string, string> = {}
  new URLSearchParams(body.toString('utf8')).forEach((v, k) => {
    params[k] = v
  })

  // Basic LTI sanity.
  if (params.lti_message_type !== 'basic-lti-launch-request') {
    res.status(400).send('Not a basic LTI launch request')
    return
  }
  if (params.oauth_consumer_key !== CONSUMER_KEY) {
    res.status(401).send('Unknown consumer key')
    return
  }
  const ts = Number(params.oauth_timestamp)
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > MAX_SKEW_SEC) {
    res.status(401).send('Stale or invalid timestamp')
    return
  }
  if (!params.oauth_nonce || params.oauth_nonce.length > MAX_NONCE_CHARS) {
    res.status(401).send('Missing or invalid nonce')
    return
  }

  // The signature base string must use the EXACT URL Canvas signed (our public
  // launch URL), not req's tunnel-internal host.
  const launchUrl = LAUNCH_URL || `${req.protocol}://${req.get('host')}${req.originalUrl}`
  if (!verifySignature(params, launchUrl)) {
    res.status(401).send('Invalid LTI signature')
    return
  }

  // Record the nonce only now that the signature is verified. Recording it
  // first let anyone, without the shared secret, add an entry per request.
  const claimed = nonces.claim(params.oauth_nonce, Date.now())
  if (claimed === 'replayed') {
    res.status(401).send('Replayed nonce')
    return
  }
  if (claimed === 'full') {
    log.error('lti_nonce_store_full', { size: nonces.size })
    res.setHeader('Retry-After', '60')
    res.status(503).send('Too many launches right now. Please try again in a minute.')
    return
  }

  const ltiUserId = params.user_id
  if (!ltiUserId) {
    res.status(400).send('Missing user_id')
    return
  }
  const role = roleToAppRole(params.roles)
  const name =
    params.lis_person_name_full?.trim() ||
    params.lis_person_name_given?.trim() ||
    `${launchShape(params).startsWith('canvas') ? 'Canvas' : 'LMS'} user ${ltiUserId.slice(0, 8)}`

  // Upsert the user keyed by their stable LTI user id.
  let user = (
    await db.select().from(schema.users).where(eq(schema.users.ltiUserId, ltiUserId)).limit(1)
  )[0]
  if (!user) {
    // Derive a UNIQUE handle: slug + a short hash of the FULL lti id. Plain
    // slug+truncate let two distinct Canvas users collide on the unique `handle`
    // column → a raw 500 that blocked the student's launch entirely. The hash
    // makes cross-user collisions effectively impossible; onConflictDoNothing +
    // re-select by ltiUserId handles a concurrent first-launch race cleanly.
    const base = `lti_${ltiUserId}`.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24)
    const suffix = crypto.createHash('sha256').update(ltiUserId).digest('hex').slice(0, 7)
    const handle = `${base}_${suffix}`.slice(0, 32)
    await db.insert(schema.users).values({ handle, name, role, ltiUserId }).onConflictDoNothing()
    user = (
      await db.select().from(schema.users).where(eq(schema.users.ltiUserId, ltiUserId)).limit(1)
    )[0]
  } else if (user.role !== role || user.name !== name) {
    user = (
      await db
        .update(schema.users)
        .set({ role, name })
        .where(eq(schema.users.id, user.id))
        .returning()
    )[0]
  }

  // Course membership: what this person is IN THIS COURSE, from this verified
  // launch. It, not users.role (rewritten by every launch from any course),
  // decides which LMS-linked assignments they may see (lib/courseAccess.ts).
  // Recorded on every launch, course navigation included; a launch that names
  // no course (no context_id) records none.
  //
  // Only the opaque context_id is taken on the launch's word. The Canvas
  // course id is a small public number that any holder of the shared secret
  // (or any installer, through a literal custom field) can claim, so every
  // launch with a context is checked with Canvas (canvasCourseOfContext),
  // whether or not it claims a course id, and only Canvas's answer is used.
  // When there is none (no Canvas REST, Canvas unreachable, a context Canvas
  // does not know) the course id is dropped: it grants nothing, links nothing
  // and syncs nothing, and the launch counts by its context_id alone.
  const courseRole = contextRole(params.roles)
  const claimedCourse = launchCourse(params.context_id, params.custom_canvas_course_id)
  const courseCheck: CourseCheck = claimedCourse
    ? await canvasCourseOfContext(claimedCourse.contextId)
    : { state: 'unchecked' }
  const verifiedCourseId = courseCheck.state === 'confirmed' ? courseCheck.courseId : null
  if (claimedCourse?.canvasCourseId != null && verifiedCourseId !== claimedCourse.canvasCourseId && courseCheck.state !== 'unchecked') {
    log.warn('lti_course_id_unverified', { claimed: claimedCourse.canvasCourseId, actual: verifiedCourseId, check: courseCheck.state })
  }
  const course = claimedCourse ? { contextId: claimedCourse.contextId, canvasCourseId: verifiedCourseId } : null
  if (course) await recordLaunchMembership(user.id, course, courseRole)

  // Canvas has just confirmed that this context IS this course, so the
  // course's rows that know only the Canvas course id (synced over REST,
  // by the manual sync or before contexts were recorded) get the context
  // too. Later launches from the course are then bound to them by context
  // alone, also after a restart while Canvas is unreachable. A row's
  // context is never overwritten. (Selected first and filtered here as
  // well as in SQL, so the guard holds whatever the driver.)
  if (course && verifiedCourseId != null) {
    const unstamped = await db
      .select({ id: schema.assignments.id, ltiContextId: schema.assignments.ltiContextId, canvasCourseId: schema.assignments.canvasCourseId })
      .from(schema.assignments)
      .where(and(eq(schema.assignments.canvasCourseId, verifiedCourseId), isNull(schema.assignments.ltiContextId)))
    for (const r of unstamped) {
      if (r.ltiContextId != null || Number(r.canvasCourseId) !== verifiedCourseId) continue
      await db
        .update(schema.assignments)
        .set({ ltiContextId: course.contextId })
        .where(and(
          eq(schema.assignments.id, r.id),
          isNull(schema.assignments.ltiContextId),
          eq(schema.assignments.canvasCourseId, verifiedCourseId),
        ))
    }
  }

  // Resolve which of OUR assignments this launch targets (see launchShape):
  //
  //   canvas-assignment — Canvas names the assignment explicitly via the
  //      custom_canvas_assignment_id substitution. Bind to the synced row; if
  //      the student's launch beats the first sync (instructor just created
  //      the assignment), sync the course ON DEMAND and retry, so the student
  //      is never dropped into the wrong place. Last resort: materialize from
  //      the resource link.
  //
  //   canvas-other — course navigation or a module link: no binding. Students
  //      land on their assignment home and choose; instructors on the
  //      dashboard. (Minting a pseudo-assignment from the nav placement's
  //      resource link dumped students into a doc with no idea where it would
  //      be submitted.)
  //
  //   resource-link — any other LTI 1.1 consumer (no custom_canvas_* params):
  //      the link is the assignment. Bind by resource_link_id, materializing
  //      it on first launch.
  //
  // A materialized row records its launcher as createdBy for provenance only;
  // it carries the course's ids, so the course's staff own it, whoever
  // launched first.
  let assignmentId: string | null = null
  const shape = launchShape(params)
  const canvasAssignmentId = Number(params.custom_canvas_assignment_id)
  // The Canvas course id as Canvas confirmed it for this context, never the
  // launch's own claim (see above).
  const canvasCourseId = verifiedCourseId
  const contextId = course?.contextId ?? null
  const rlid = params.resource_link_id?.trim() || null
  // Sync the confirmed course. A sync that fails, or throws (a database
  // error, a collision with a concurrent launch's sync), is logged and never
  // fails the launch: the launch carries on with what is stored, down to
  // this link's own row.
  const syncForLaunch = async (courseId: number, when: 'on_demand' | 'adopt' | 'launch') => {
    try {
      const r = await syncCourseAssignments(courseId, user.id, contextId)
      if ('error' in r) log.warn('lti_canvas_sync_failed', { when, reason: String(r.error).slice(0, 200) })
    } catch (err) {
      log.warn('lti_canvas_sync_failed', { when, err })
    }
  }
  const byResourceLink = async (link: string) =>
    (
      await db
        .select({
          id: schema.assignments.id,
          ltiContextId: schema.assignments.ltiContextId,
          canvasCourseId: schema.assignments.canvasCourseId,
          canvasAssignmentId: schema.assignments.canvasAssignmentId,
          mode: schema.assignments.mode,
        })
        .from(schema.assignments)
        .where(eq(schema.assignments.ltiResourceLinkId, link))
        .limit(1)
    )[0]
  type LinkRow = NonNullable<Awaited<ReturnType<typeof byResourceLink>>>
  // A writing session, or an attempt at a coding assignment (routes/code.ts).
  const hasAttempt = async (assignmentId: string) =>
    (await db
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.userId, user.id), eq(schema.sessions.assignmentId, assignmentId)))
      .limit(1)).length > 0 ||
    (await db
      .select({ id: schema.codeAttempts.id })
      .from(schema.codeAttempts)
      .where(and(eq(schema.codeAttempts.userId, user.id), eq(schema.codeAttempts.assignmentId, assignmentId)))
      .limit(1)).length > 0
  // A link's row belongs to the course it was made in. The resource_link_id
  // is opaque, but every member of that course sees it in their launch, so
  // it is no proof of membership: a launch from another context (or none)
  // that carries it is never bound to that course's row. It gets a row of
  // its own under a key scoped to its context. A row is this launch's when
  // it has the same context (none matching none), when it has no context
  // and is of the course Canvas confirmed for this context, or when this
  // person already has an attempt in it (their work stays in front of them;
  // binding it reveals nothing new).
  const scopedLink = (link: string) =>
    `ctx:${crypto.createHash('sha256').update(`${contextId ?? ''}\0${link}`).digest('hex')}`
  const isOurs = async (r: LinkRow) =>
    (r.ltiContextId ?? null) === contextId ||
    (r.ltiContextId == null && canvasCourseId != null && r.canvasCourseId != null && Number(r.canvasCourseId) === canvasCourseId) ||
    (await hasAttempt(r.id))
  const ownLinkRow = async (link: string): Promise<LinkRow | undefined> => {
    const r = await byResourceLink(link)
    if (!r) return undefined
    if (await isOurs(r)) return r
    const scoped = await byResourceLink(scopedLink(link))
    return scoped && (scoped.ltiContextId ?? null) === contextId ? scoped : undefined
  }
  /** Insert-or-reuse by resource link (two first launches can race). */
  const materialize = async (link: string, extra: { canvasAssignmentId?: number; canvasCourseId?: number | null }) => {
    const title =
      params.resource_link_title?.trim() || params.context_title?.trim() || 'Course assignment'
    // The link is taken (by another course's row, see above): use this
    // context's own key for it.
    const key = (await byResourceLink(link)) ? scopedLink(link) : link
    await db
      .insert(schema.assignments)
      .values({
        title: title.slice(0, 300),
        createdBy: user.id,
        ltiResourceLinkId: key,
        ltiContextId: contextId,
        ...extra,
        ...newAssignmentAskAi(),
      })
      .onConflictDoNothing()
    return ownLinkRow(link)
  }
  if (shape === 'canvas-assignment') {
    // The assignment id is the launch's claim too, so a row found by it is
    // bound only if it is this course's: same LTI context, or (a synced row
    // with no context yet) the course Canvas confirmed for this context. A
    // row of another course is never bound, so a launch cannot drop its
    // attempts into, or stamp its context onto, someone else's assignment.
    // A context-less synced row is never bound for a newcomer on the
    // launch's word: not when Canvas refuses the context (made up, another
    // Canvas, a token it rejects), not without a context or Canvas REST, and
    // not while Canvas is unreachable, since an outage or throttling can be
    // waited for or provoked, and Canvas assignment ids are small public
    // numbers. Such a launch gets its own link's row. Any launch Canvas
    // confirms records the context on the course's synced rows (above, and
    // in the sync itself), and from then on every launch from this course is
    // bound to them, Canvas reachable or not.
    const findByCanvasId = async () => {
      const found = (
        await db
          .select({ id: schema.assignments.id, ltiContextId: schema.assignments.ltiContextId, canvasCourseId: schema.assignments.canvasCourseId, mode: schema.assignments.mode })
          .from(schema.assignments)
          .where(eq(schema.assignments.canvasAssignmentId, canvasAssignmentId))
          .limit(1)
      )[0]
      if (!found) return undefined
      if (found.ltiContextId != null) return found.ltiContextId === contextId ? found : undefined
      if (canvasCourseId != null) {
        return found.canvasCourseId != null && Number(found.canvasCourseId) === canvasCourseId ? found : undefined
      }
      // Someone already working in that row (bound by a launch before this
      // check existed, or before Canvas stopped answering) keeps it, so their
      // draft is never hidden behind a fresh row. Binding it reveals nothing
      // new to them.
      return (await hasAttempt(found.id)) ? found : undefined
    }
    // This link's own row exists when an earlier launch from this context
    // could not be bound to the Canvas assignment's row (Canvas unreachable
    // or refusing, or no synced row yet). It is a stray: it lacks the synced
    // instructions and dates and the instructor's Ask AI setting. So once the
    // Canvas row is bindable for this launch (findByCanvasId), it wins for
    // everyone, the instructor included, except a person who works in the
    // link's row and not in the Canvas row: their draft stays where it is.
    //
    // When the course is confirmed and no row holds the Canvas assignment
    // yet (the student's launch beat the first sync), the course is synced
    // on demand and the lookup retried.
    const findOrSyncByCanvasId = async () => {
      const found = await findByCanvasId()
      if (found || !canvasSyncConfigured() || canvasCourseId == null) return found
      await syncForLaunch(canvasCourseId, 'on_demand')
      return findByCanvasId()
    }
    // A stray row of this context, once Canvas confirms the course and while
    // no row holds the Canvas assignment, takes the Canvas ids itself: it
    // becomes the course's row for that assignment, so nobody is split from
    // its early drafts, later syncs update it instead of adding a duplicate,
    // and a launch never re-syncs the course for an assignment the listing
    // leaves out (past its first page, or a quiz). One sync then fills its
    // instructions and dates.
    const adoptCanvasIds = async (link: LinkRow): Promise<boolean> => {
      if (canvasCourseId == null || contextId == null || link.ltiContextId !== contextId) return false
      if (link.canvasAssignmentId != null) return false
      if (link.canvasCourseId != null && Number(link.canvasCourseId) !== canvasCourseId) return false
      const holder = (
        await db
          .select({ id: schema.assignments.id })
          .from(schema.assignments)
          .where(eq(schema.assignments.canvasAssignmentId, canvasAssignmentId))
          .limit(1)
      )[0]
      if (holder) return false
      try {
        await db
          .update(schema.assignments)
          .set({ canvasAssignmentId, canvasCourseId })
          .where(and(eq(schema.assignments.id, link.id), isNull(schema.assignments.canvasAssignmentId)))
      } catch (err) {
        // Another launch or a sync took the id first (unique key): bind as usual.
        log.warn('lti_link_adopt_failed', { err })
        return false
      }
      if (canvasSyncConfigured()) await syncForLaunch(canvasCourseId, 'adopt')
      return true
    }
    const ownLink = rlid && contextId ? await ownLinkRow(rlid) : undefined
    let row: { id: string; ltiContextId: string | null; canvasCourseId: number | null } | undefined
    if (ownLink && ownLink.ltiContextId === contextId) {
      await adoptCanvasIds(ownLink)
      const canvasRow = await findOrSyncByCanvasId()
      const keepDraft = async (canvasRowId: string) =>
        (await hasAttempt(ownLink.id)) && !(await hasAttempt(canvasRowId))
      // This context's own link row was set up as a coding assignment
      // (routes/code.ts) before a sync made a writing row for the Canvas
      // assignment (Canvas could not confirm the course at the first launch):
      // the coding assignment stays this link's, and the writing row is
      // settled so the class sees one assignment (settleCodeDuplicate).
      const keepCode = (canvasRowMode: string | null | undefined) => ownLink.mode === 'code' && canvasRowMode !== 'code'
      if (canvasRow && canvasRow.id !== ownLink.id && keepCode(canvasRow.mode)) {
        try {
          const settled = await settleCodeDuplicate(ownLink.id, canvasRow.id, { contextId, canvasCourseId })
          log.info('lti_code_duplicate_settled', { code: ownLink.id, writing: canvasRow.id, outcome: settled })
        } catch (err) {
          // Never fails the launch: the student still gets the coding assignment.
          log.warn('lti_code_duplicate_settle_failed', { err })
        }
        row = ownLink
      } else {
        row = canvasRow && canvasRow.id !== ownLink.id && !(await keepDraft(canvasRow.id)) ? canvasRow : ownLink
      }
    } else {
      row = await findOrSyncByCanvasId()
    }
    if (row) {
      assignmentId = row.id
      // A synced row knows only the Canvas course id; record the LTI context
      // too, so the two course keys converge. Only for a row of the course
      // Canvas confirmed for this context.
      if (!row.ltiContextId && contextId && canvasCourseId != null && Number(row.canvasCourseId) === canvasCourseId) {
        await db
          .update(schema.assignments)
          .set({ ltiContextId: contextId })
          .where(and(
            eq(schema.assignments.id, row.id),
            isNull(schema.assignments.ltiContextId),
            eq(schema.assignments.canvasCourseId, canvasCourseId),
          ))
      }
    } else if (rlid) {
      // The Canvas ids go on the row only with a confirmed course, so an
      // unconfirmed launch cannot plant a row that claims another course's
      // assignment (the Canvas sync releases any such claim; canvasSync.ts).
      // If another row still holds the assignment id (the sync could not run),
      // the student still gets this link's own row rather than no assignment.
      assignmentId = (await ownLinkRow(rlid))?.id ??
        (await materialize(rlid, canvasCourseId != null ? { canvasAssignmentId, canvasCourseId } : {}))?.id ??
        (await materialize(rlid, {}))?.id ?? null
    }
  } else if (shape === 'resource-link' && rlid) {
    assignmentId = (await ownLinkRow(rlid))?.id ?? (await materialize(rlid, {}))?.id ?? null
  }

  // "Automatic things work automatically": an instructor launch from a
  // Canvas course (confirmed for this context) triggers a background
  // assignment sync, so everything the instructor created in Canvas is
  // already here when the page loads.
  if (role === 'instructor' && canvasSyncConfigured() && canvasCourseId != null) {
    void syncForLaunch(canvasCourseId, 'launch').catch((err) => log.warn('lti_canvas_sync_failed', { when: 'launch', err }))
  }

  issueUserCookie(res, user, LTI_COOKIE_OPTS)

  // Student → the editor bound to this assignment (their own session). Instructor
  // → that assignment's submissions, or the dashboard when no assignment is bound.
  // DEMO_FORCE_ONBOARDING=1 appends ?welcome=1 so onboarding replays on every
  // launch (for recording walkthroughs) regardless of the per-browser seen flag.
  const base = APP_BASE || ''
  const welcome = process.env.DEMO_FORCE_ONBOARDING === '1'
  // An instructor or TA launched from an assignment opens that assignment's
  // submissions; other staff launches open the dashboard.
  const staffAssignment = assignmentId && course && (courseRole === 'instructor' || courseRole === 'ta')

  // Coding assignments (routes/code.ts). The workspace never runs inside the
  // LMS frame, so a student gets the hand-off page (lib/codeHandoff.ts) that
  // carries this verified identity into a tab of its own; staff get the
  // roster. `custom_drafttrace_kind=code` (a custom field on the tool in
  // Canvas) marks a link meant for code that is not set up yet: it only
  // chooses which page to show, and grants nothing. The row itself is
  // whatever the rules above bound.
  if (assignmentId) {
    const [target] = await db
      .select({
        id: schema.assignments.id, title: schema.assignments.title, mode: schema.assignments.mode,
        published: schema.assignments.published, unlockAt: schema.assignments.unlockAt, lockAt: schema.assignments.lockAt,
      })
      .from(schema.assignments)
      .where(eq(schema.assignments.id, assignmentId))
      .limit(1)
    const isCode = target?.mode === 'code' &&
      (await db.select({ id: schema.codeConfigs.assignmentId }).from(schema.codeConfigs).where(eq(schema.codeConfigs.assignmentId, assignmentId)).limit(1)).length > 0
    // The marker counts only while the instructor has not decided: an
    // assignment kept as writing (mode 'assignment', the setup page's "Keep
    // this as a writing assignment") or a quiz ignores it for everyone. It
    // never takes a writing assignment that holds work away from its writers
    // either (set on the wrong tool in Canvas, it would otherwise send every
    // writing launch to the coding pages).
    const meantForCode = !isCode && params.custom_drafttrace_kind?.trim().toLowerCase() === 'code' &&
      target?.mode == null &&
      (await db.select({ id: schema.sessions.id }).from(schema.sessions).where(sessionsWithWork(assignmentId)).limit(1)).length === 0
    if (target && (isCode || meantForCode)) {
      if (role === 'instructor') {
        if (staffAssignment) {
          res.redirect(`${base}/instructor/code/${encodeURIComponent(assignmentId)}${isCode ? '' : '/setup'}`)
          return
        }
      } else if (isCode) {
        // Named only where the assignment's entry page would name it (not while unpublished).
        const mine = (await db.select({ id: schema.codeAttempts.id }).from(schema.codeAttempts)
          .where(and(eq(schema.codeAttempts.userId, user.id), eq(schema.codeAttempts.assignmentId, target.id))).limit(1)).length > 0
        const owner = await ownsAssignment(user, target.id)
        sendHandoff(res, user.id, { id: target.id, title: visibleTitle(target, mine, owner) })
        return
      } else {
        sendNotSetUp(res)
        return
      }
    }
  }

  const dest =
    role === 'instructor'
      ? staffAssignment
        ? `${base}/instructor/assignments/${encodeURIComponent(assignmentId!)}${welcome ? '?welcome=1' : ''}`
        : `${base}/instructor${welcome ? '?welcome=1' : ''}`
      : assignmentId
        ? `${base}/?assignment=${encodeURIComponent(assignmentId)}${welcome ? '&welcome=1' : ''}`
        : `${base}/${welcome ? '?welcome=1' : ''}` // course-nav launch → assignment home
  res.redirect(dest)
})

export default router

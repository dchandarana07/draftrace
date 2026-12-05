import { Router } from 'express'
import { randomBytes } from 'node:crypto'
import { and, eq, desc, asc, sql, isNull, isNotNull, ne, inArray, notInArray } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { requireInstructor, instructorOrDemoSession, requireAdmin, isAdmin } from '../middleware/currentUser'
import { createHash } from 'node:crypto'
import { log } from '../lib/log'
import { CATEGORY_METRICS_VERSION, categoryCohort } from '../lib/categoryMetrics'
import { runHeavy } from '../lib/heavy'
import { CATEGORY_ORDER } from '../../src/lib/categories'
import { syncCourseAssignments, canvasSyncConfigured, courseStudentCounts } from '../lib/canvasSync'
import { DEFAULT_POLICY } from '../../src/lib/verdict'

const router = Router()
// A non-UUID id would reach Postgres as 22P02 and surface as a 500.
requireUuidParams(router, 'id')

import { accessibleAssignmentsWhere, ownsAssignment } from '../lib/assignmentAccess'
import { taughtCanvasCourses } from '../lib/courseMembership'
import { studentHistory } from '../lib/studentHistory'
import type { StudentHistory } from '../../src/lib/studentHistory'
import { attemptCounts } from '../lib/codeAttempts'
import { isUuid, requireUuidParams } from '../lib/requestValidation'
import { timeUp } from '../lib/submitTrigger'
import { cachedEventCounts, rememberEventCounts, type EventCounts } from '../lib/sealedEventCounts'
import { MAX_REPORT_SNAPSHOT_BYTES, REPORT_TOO_LARGE, snapshotsToKeep } from '../lib/reportSnapshots'
import { sealedFromIncompleteReplay } from '../lib/replayFlags'
import { attentionEventFilter, lateArrivedFilter, lateStampedArrivedEditsFilter, lateStampedEditsFilter, markedAttentionFilter, recordedEventFilter, tabDepartureFilter } from '../lib/eventCountSql'
import { windowFocusLossesFor } from '../lib/windowDepartures'
import { updateAssignmentConfig } from '../lib/assignmentConfig'
import { isDetachedCourseRow } from '../lib/courseAccess'
import { sessionsWithWork } from '../lib/writingWork'
import { AI_LEVELS, isAiLevel, normalizeAiLevel, type AiLevel } from '../../src/lib/aiLevel'
import { sameNameIdentities, type SameNameInfo } from '../lib/sameName'
import { admitExport, releaseExport, ExportLimitError, MAX_EXPORT_SESSIONS, checkExportBytes } from '../lib/exportLimits'

/** For the session-scoped routes: an instructor who may not see the
 *  assignment gets 403; the demo-cookie path is untouched. Reads (GET) need
 *  read access; anything that changes the assignment needs write access, which
 *  a course's TAs do not have (see server/lib/courseAccess.ts). */
async function denyIfNotOwner(req: import('express').Request, res: import('express').Response, assignmentId: string | null): Promise<boolean> {
  if (req.user?.role !== 'instructor') return false
  const mode = req.method === 'GET' || req.method === 'HEAD' ? 'read' : 'write'
  if (await ownsAssignment(req.user, assignmentId, mode)) return false
  if (mode === 'write' && await ownsAssignment(req.user, assignmentId, 'read')) {
    res.status(403).json({ error: "Only this course's instructors can change this assignment.", code: 'read_only' })
    return true
  }
  res.status(403).json({ error: 'not your assignment' })
  return true
}


/** The export audit record a route fills in once the caller is authorized
 *  for the assignment (res.locals.exportAudit). exportRoute writes it as one
 *  `data_exported` log line when the work ends, like the deletion audit's
 *  `data_deleted`: who, which assignment, which kind, how it ended, and
 *  counts and sizes only, never a title, filename, student name or content.
 *  An export that fails or is cut short still logs (a partial raw stream has
 *  already disclosed data); a refused request (bad id, not the caller's
 *  assignment, not found) does not, since nothing was exported. */
type ExportAudit = {
  assignment: string
  kind: 'summary_csv' | 'package_zip' | 'raw_json'
  outcome?: 'ok' | 'aborted'
  attempts?: number
  bytes?: number
}
function startExportAudit(res: import('express').Response, assignment: string, kind: ExportAudit['kind']): ExportAudit {
  const audit: ExportAudit = { assignment, kind }
  res.locals.exportAudit = audit
  return audit
}

/** One export at a time, held until all work stops even if the client leaves. */
function exportRoute(handler: (req: import('express').Request, res: import('express').Response) => Promise<void>) {
  return async (req: import('express').Request, res: import('express').Response) => {
    let admitted = false
    admitExport(req, res, () => { admitted = true })
    if (!admitted) return
    const abort = new AbortController()
    const close = () => abort.abort(new Error('export disconnected'))
    res.once('close', close)
    const timeout = setTimeout(() => { abort.abort(new Error('export time limit')); if (!res.destroyed) res.destroy() }, 120_000)
    res.locals.exportSignal = abort.signal
    res.setHeader('Cache-Control', 'private, no-store')
    try { await handler(req, res) }
    catch (err) {
      if (!res.headersSent && !res.destroyed) {
        res.removeHeader('Content-Disposition')
        res.removeHeader('Content-Type')
        res.status(err instanceof ExportLimitError ? 413 : 503).json({
          error: err instanceof ExportLimitError ? err.message : 'Export could not complete. Please retry.',
          code: err instanceof ExportLimitError ? 'export_too_large' : 'export_unavailable',
        })
      } else if (!res.destroyed) res.destroy()
    } finally {
      clearTimeout(timeout)
      res.off('close', close)
      releaseExport(res)
      const audit = res.locals.exportAudit as ExportAudit | undefined
      if (audit) {
        log.info('data_exported', {
          by: req.user?.id,
          assignment: audit.assignment,
          kind: audit.kind,
          outcome: audit.outcome ?? (abort.signal.aborted ? 'aborted' : 'failed'),
          attempts: audit.attempts,
          bytes: audit.bytes,
        })
      }
    }
  }
}

/** Minimum cohort size before showing "this student vs class" (privacy gate;
 *  see src/lib/cohortPrivacy.ts for why it is 5). */
import { MIN_COHORT } from '../../src/lib/cohortPrivacy'

/**
 * Assignment-centric instructor home: every assignment the caller owns (admin:
 * every assignment), with or without student activity, with student/submission
 * counts. Admins also get an "unassigned" bucket for sessions not tied to any
 * assignment.
 *   GET /api/instructor/assignments
 */
router.get('/assignments', requireInstructor, async (req, res) => {
  const admin = isAdmin(req.user)
  const rows = await db
    .select({
      id: schema.assignments.id,
      title: schema.assignments.title,
      students: sql<number>`count(distinct ${schema.sessions.userId})::int`,
      sessions: sql<number>`count(distinct ${schema.sessions.id})::int`,
      // STUDENTS who submitted (not sessions — attempts would double-count).
      submitted: sql<number>`count(distinct ${schema.sessions.userId}) filter (where ${schema.sessions.submittedAt} is not null)::int`,
      lastActivity: sql<string>`max(${schema.sessions.lastSeenAt})`,
      canvasAssignmentId: schema.assignments.canvasAssignmentId,
      canvasCourseId: schema.assignments.canvasCourseId,
      dueAt: schema.assignments.dueAt,
      published: schema.assignments.published,
      aiEnabled: schema.assignments.aiEnabled,
      aiLevel: schema.assignments.aiLevel,
      // What the list needs to manage a quiz after the create dialog closes:
      // the student link, and the window that decides whether it is open.
      mode: schema.assignments.mode,
      entryToken: schema.assignments.entryToken,
      unlockAt: schema.assignments.unlockAt,
      lockAt: schema.assignments.lockAt,
      timeLimitMin: schema.assignments.timeLimitMin,
      createdAt: schema.assignments.createdAt,
      // False for a course's TAs: they read everything, change nothing.
      canEdit: admin ? sql<boolean>`true` : sql<boolean>`${accessibleAssignmentsWhere(req.user!, 'write')}`,
      // For isDetachedCourseRow below; not sent.
      createdBy: schema.assignments.createdBy,
      ltiResourceLinkId: schema.assignments.ltiResourceLinkId,
      ltiContextId: schema.assignments.ltiContextId,
    })
    .from(schema.assignments)
    .leftJoin(schema.sessions, eq(schema.sessions.assignmentId, schema.assignments.id))
    // Standalone assignments: the creator's. LMS-linked: the course staff's.
    .where(admin ? sql`true` : accessibleAssignmentsWhere(req.user!))
    .groupBy(
      schema.assignments.id,
      schema.assignments.title,
      schema.assignments.canvasAssignmentId,
      schema.assignments.canvasCourseId,
      schema.assignments.dueAt,
      schema.assignments.published,
      schema.assignments.aiEnabled,
      schema.assignments.aiLevel,
      schema.assignments.mode,
      schema.assignments.entryToken,
      schema.assignments.unlockAt,
      schema.assignments.lockAt,
      schema.assignments.timeLimitMin,
      schema.assignments.createdAt,
      schema.assignments.createdBy,
      schema.assignments.ltiResourceLinkId,
      schema.assignments.ltiContextId,
    )
    .orderBy(desc(sql`coalesce(max(${schema.sessions.lastSeenAt}), ${schema.assignments.createdAt})`))
  // A course row its Canvas assignment moved away from (lib/courseAccess.ts isDetachedCourseRow: a
  // coding assignment took it) is listed only while a session in it holds work, as on the students'
  // list (routes/assignments.ts). One a student only opened keeps that session (nothing is
  // deleted), but is not shown as a second card beside the coding assignment.
  const detached = rows.filter((r) => isDetachedCourseRow(r)).map((r) => r.id)
  const workIn = new Set(detached.length ? (await db
    .selectDistinct({ assignmentId: schema.sessions.assignmentId })
    .from(schema.sessions)
    .where(and(inArray(schema.sessions.assignmentId, detached), sessionsWithWork(schema.sessions.assignmentId))))
    .map((r) => r.assignmentId) : [])
  const listed = rows
    .filter((r) => !isDetachedCourseRow(r) || workIn.has(r.id))
    .map(({ createdBy: _by, ltiResourceLinkId: _link, ltiContextId: _ctx, ...r }) => r)

  // The unassigned bucket is a host-wide view: admin only.
  const [un] = admin ? await db
    .select({
      students: sql<number>`count(distinct ${schema.sessions.userId})::int`,
      sessions: sql<number>`count(distinct ${schema.sessions.id})::int`,
      lastActivity: sql<string>`max(${schema.sessions.lastSeenAt})`,
    })
    .from(schema.sessions)
    .where(isNull(schema.sessions.assignmentId)) : [{ students: 0, sessions: 0, lastActivity: null as unknown as string }]

  // Completion overview: the roster (Canvas REST, cached) is the only way to
  // know who hasn't STARTED — launches only ever tell us about students who
  // showed up. Degrades to session-derived counts when unavailable.
  // The courses are looked up together, not one after another (with Canvas
  // slow, a sequential walk waited one timeout per course); canvasSync runs
  // at most ROSTER_WALK_CONCURRENCY walks at once so the token is not
  // throttled, and the page waits at most ROSTER_LOOKUP_BUDGET_MS for them.
  const courseIds = [...new Set(listed.map((r) => r.canvasCourseId).filter((cid): cid is number => !!cid))].map(Number)
  const enrollmentByCourse = await courseStudentCounts(courseIds)

  // Coding assignments have attempts, not writing sessions: one with no attempt counts none, even
  // with writing sessions opened before setup made it one (kept, routes/code.ts).
  const codeCounts = await attemptCounts(listed.filter((r) => r.mode === 'code').map((r) => r.id))
  const assignments = listed.map((row) => {
    const code = row.mode === 'code' ? codeCounts.get(row.id) ?? { attempts: 0, submitted: 0, lastActivity: null } : undefined
    const r = code
      ? { ...row, students: code.attempts, sessions: code.attempts, submitted: code.submitted, lastActivity: code.lastActivity }
      : row
    const enrolled = r.canvasCourseId ? (enrollmentByCourse.get(r.canvasCourseId) ?? null) : null
    const inProgress = Math.max(0, Number(r.students) - Number(r.submitted))
    const notStarted =
      enrolled != null ? Math.max(0, enrolled - Number(r.students)) : null
    return { ...r, enrolled, inProgress, notStarted }
  })
  // Newest activity first. The SQL order sees only writing sessions, so a
  // coding assignment's attempts (merged above) would sink it to its creation
  // date however busy it is. Same key as the SQL: last activity, else
  // creation. Stable, so ties keep the SQL order.
  const activityAt = (r: { lastActivity: unknown; createdAt: unknown }) => {
    const t = new Date((r.lastActivity ?? r.createdAt) as string).getTime()
    return Number.isFinite(t) ? t : 0
  }
  assignments.sort((a, b) => activityAt(b) - activityAt(a))
  if (un && Number(un.sessions) > 0) {
    assignments.push({
      id: 'unassigned',
      title: 'Other sessions (no assignment)',
      students: Number(un.students),
      sessions: Number(un.sessions),
      submitted: 0,
      lastActivity: un.lastActivity,
      canvasAssignmentId: null,
      canvasCourseId: null,
      dueAt: null,
      published: null,
      aiEnabled: true,
      aiLevel: 'coach',
      mode: null,
      entryToken: null,
      unlockAt: null,
      lockAt: null,
      timeLimitMin: null,
      createdAt: null as unknown as Date,
      canEdit: false,
      enrolled: null,
      inProgress: Number(un.students),
      notStarted: null,
    })
  }
  // Whether "Sync from Canvas" can do anything for THIS caller: Canvas is
  // configured on the host (a standalone pilot box has none) and the caller
  // teaches at least one Canvas course here (admins can always sync). The UI
  // hides the button otherwise.
  const canvasConfigured = canvasSyncConfigured() &&
    (admin || (await taughtCanvasCourses(req.user!.id)).length > 0)
  res.json({ assignments, canvasConfigured })
})

/** A coding assignment's attempts live in code_attempts, on their own page
 *  (/instructor/code/:id). The writing list and exports would show it as
 *  empty, so they answer this instead and the client goes there. */
const CODE_ASSIGNMENT = { code: 'code_assignment', error: 'This is a coding assignment. Its attempts are on its own page.' } as const

/** The ?assignmentId= of the list and the exports, checked before any query:
 *  a non-UUID would reach Postgres as 22P02 (a 500, or an export's
 *  "please retry" 503 that no retry fixes). Answers 400 and returns false. */
function validAssignmentFilter(res: import('express').Response, filter: string | undefined, allowUnassigned: boolean): boolean {
  if (!filter || isUuid(filter) || (allowUnassigned && filter === 'unassigned')) return true
  res.status(400).json({ error: 'invalid assignmentId', code: 'invalid_id' })
  return false
}

/** Per-session event counts for the submissions list. `cond` scopes it to the
 *  list's sessions (and leaves out those whose counts are cached). */
function listEventCounts(cond: ReturnType<typeof and>) {
  return db
    .select({
      sessionId: schema.events.sessionId,
      n: sql<number>`count(*) filter (where ${recordedEventFilter})::int`.as('n'),
      firstTs: sql<number>`min(${schema.events.ts})::bigint`.as('first_ts'),
      lastTs: sql<number>`max(${schema.events.ts})::bigint`.as('last_ts'),
      pasteCount: sql<number>`count(*) filter (where ${schema.events.source} = 'paste')::int`.as(
        'paste_count',
      ),
      // Timed attempts: edits (attention events excluded, as in lateCounts)
      // stamped after the deadline + the auto-submit grace. Late writing, or
      // a device clock running ahead; read with late_arrived_count
      // (src/lib/recorderTiming.ts). Shared with the summary CSV
      // (server/lib/eventCountSql.ts).
      lateCount: sql<number>`count(*) filter (where ${lateStampedEditsFilter})::int`.as(
        'late_count',
      ),
      // Events that REACHED the server after the deadline + grace, whatever
      // their client timestamp says (server clock; cannot be forged by the
      // browser). A closed-lid recovery and a fabricated back-dated batch
      // both land here — the count says "look", the analysis decides.
      lateArrivedCount: sql<number>`count(*) filter (where ${lateArrivedFilter})::int`.as(
        'late_arrived_count',
      ),
      // Edits stamped AND received after the cutoff: the only count that
      // makes the late chip ask for review (recorderTiming.ts lateChip).
      lateStampedArrivedCount: sql<number>`count(*) filter (where ${lateStampedArrivedEditsFilter})::int`.as(
        'late_stamped_arrived_count',
      ),
    })
    .from(schema.events)
    .innerJoin(schema.sessions, eq(schema.sessions.id, schema.events.sessionId))
    // Same scope as the outer query. Without it this aggregated EVERY event
    // in the database for a one-assignment list: at 2.1M rows on a 2-vCPU
    // box that was a 3–6 s scan that starved event ingest while it ran
    // (ingest p99 3.4 s in an 80-student run whose only other load was one
    // instructor refresh). Scoped, it is an index range scan per session.
    .where(cond)
    .groupBy(schema.events.sessionId)
}

/**
 * Sessions list for one assignment: ?assignmentId=<id|unassigned> is required
 * (the unfiltered view is refused; "unassigned" is admin-only). One row per
 * student — their latest attempt — with summary stats.
 *   GET /api/instructor/sessions
 */
router.get('/sessions', requireInstructor, async (req, res) => {
  const filter = typeof req.query.assignmentId === 'string' ? req.query.assignmentId : undefined
  if (!validAssignmentFilter(res, filter, true)) return
  // Scope: a real assignment must be the caller's (or the caller is admin);
  // the all-sessions and unassigned views are admin-only.
  if (filter && filter !== 'unassigned') { if (await denyIfNotOwner(req, res, filter)) return }
  else if (!isAdmin(req.user)) { res.status(403).json({ error: 'admin only' }); return }
  // The unfiltered view aggregates every event in the database (the scan that
  // starved ingest on 2026-08-30); nothing in the UI uses it. Admins get the
  // unassigned bucket, everything else needs an assignment.
  if (!filter) { res.status(400).json({ error: 'assignmentId required (or "unassigned")' }); return }
  const one = filter !== 'unassigned'

  // The assignment itself, read before the list: a coding assignment is
  // answered with 409 (its attempts are not sessions), and its integrity
  // policy and close time ride along with the rows.
  const assignment = one
    ? (await db
        .select({ policy: schema.assignments.policy, mode: schema.assignments.mode, lockAt: schema.assignments.lockAt })
        .from(schema.assignments)
        .where(eq(schema.assignments.id, filter))
        .limit(1))[0] ?? null
    : null
  if (assignment?.mode === 'code') { res.status(409).json(CODE_ASSIGNMENT); return }

  const where = one ? eq(schema.sessions.assignmentId, filter) : isNull(schema.sessions.assignmentId)

  // Sealed attempts' event counts never change (lib/sealedEventCounts.ts), so
  // they come from the cache and the scan below covers only the rest. After a
  // large timed class ends, a refresh then reads almost no events.
  const now = Date.now()
  const heads = await db
    .select({ id: schema.sessions.id, submittedAt: schema.sessions.submittedAt })
    .from(schema.sessions)
    .where(where)
    .limit(10000)
  const fromCache = new Map<string, EventCounts>()
  for (const h of heads) {
    const hit = cachedEventCounts(h.id, h.submittedAt, now)
    if (hit) fromCache.set(h.id, hit)
  }
  const eventCounts = db.$with('event_counts').as(
    listEventCounts(fromCache.size ? and(where, notInArray(schema.sessions.id, [...fromCache.keys()])) : and(where)),
  )

  // Per-session category composition (words per category) so the list can show
  // each submission's color makeup at a glance, straight from the aggregates.
  // Scoped like event_counts: a GROUP BY subquery does not see the outer
  // join's condition, so unscoped it aggregated every attempt on the host.
  const catComp = db.$with('cat_comp').as(
    db
      .select({
        sessionId: schema.sessionCategoryMetrics.sessionId,
        cats: sql<string>`jsonb_object_agg(${schema.sessionCategoryMetrics.category}, ${schema.sessionCategoryMetrics.words})`.as(
          'cats',
        ),
        // Char counts too: the advisory verdict bands on CHARACTER share (same as
        // the detail page's deriveVerdict), while the composition bar uses words.
        catChars: sql<string>`jsonb_object_agg(${schema.sessionCategoryMetrics.category}, ${schema.sessionCategoryMetrics.chars})`.as(
          'cat_chars',
        ),
      })
      .from(schema.sessionCategoryMetrics)
      .innerJoin(schema.sessions, eq(schema.sessions.id, schema.sessionCategoryMetrics.sessionId))
      .where(where)
      .groupBy(schema.sessionCategoryMetrics.sessionId),
  )

  const rawRows = await db
    .with(eventCounts, catComp)
    .select({
      id: schema.sessions.id,
      title: schema.sessions.title,
      startedAt: schema.sessions.startedAt,
      lastSeenAt: schema.sessions.lastSeenAt,
      submittedAt: schema.sessions.submittedAt,
      /** Timed attempts' hard stop; with submittedAt it gives timeUp. */
      deadlineAt: schema.sessions.deadlineAt,
      userId: schema.sessions.userId,
      assignmentId: schema.sessions.assignmentId,
      userHandle: schema.users.handle,
      userName: schema.users.name,
      eventCount: sql<number>`coalesce(${eventCounts.n}, 0)::int`,
      pasteCount: sql<number>`coalesce(${eventCounts.pasteCount}, 0)::int`,
      lateEvents: sql<number>`coalesce(${eventCounts.lateCount}, 0)::int`,
      lateArrivals: sql<number>`coalesce(${eventCounts.lateArrivedCount}, 0)::int`,
      lateStampedArrived: sql<number>`coalesce(${eventCounts.lateStampedArrivedCount}, 0)::int`,
      detectionScore: schema.submissions.detectionScore,
      /** True when the deadline sweeper sealed this attempt (student never
       *  pressed Submit) — the list marks these so timed-quiz triage is
       *  one glance, not a per-session dig. */
      autoSubmitted: schema.submissions.autoSubmitted,
      /** With autoSubmitted: true means the sweeper sealed this attempt from a
       *  replay that skipped recorded steps, so the sealed text may be missing
       *  edits (see replayFlags.ts). Without it: the submitted text differs
       *  from the replay; null = not compared yet. */
      replayMismatch: schema.submissions.replayMismatch,
      categoryWords: sql<Record<string, number> | null>`${catComp.cats}`,
      categoryChars: sql<Record<string, number> | null>`${catComp.catChars}`,
    })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
    .leftJoin(eventCounts, eq(eventCounts.sessionId, schema.sessions.id))
    .leftJoin(catComp, eq(catComp.sessionId, schema.sessions.id))
    .leftJoin(schema.submissions, eq(schema.submissions.sessionId, schema.sessions.id))
    .where(where)
    .orderBy(desc(schema.sessions.lastSeenAt))
    // Safety bound on the RAW fetch — far above any realistic class size ×
    // attempts. The output is limited to 1,000 GROUPS after collapsing (below);
    // limiting raw rows here would drop attempts before the collapse and
    // corrupt attempt counts / "latest" selection.
    .limit(10000)

  // Merge the cached counts, and remember the ones just read for attempts
  // sealed long enough ago. A row left out of the scan whose cache entry no
  // longer matches (its seal time differs from the one cached) is counted
  // again here rather than shown as zero.
  const recount: string[] = []
  const counted = rawRows.map((r) => {
    if (fromCache.has(r.id)) {
      const hit = cachedEventCounts(r.id, r.submittedAt, now)
      if (hit) return { ...r, ...hit }
      recount.push(r.id)
      return r
    }
    rememberEventCounts(r.id, r.submittedAt, r, now)
    return r
  })
  if (recount.length) {
    const fresh = new Map((await listEventCounts(and(where, inArray(schema.sessions.id, recount)))).map((c) => [c.sessionId, c]))
    for (let i = 0; i < counted.length; i++) {
      const r = counted[i]
      if (!recount.includes(r.id)) continue
      const c = fresh.get(r.id)
      const counts: EventCounts = {
        eventCount: Number(c?.n ?? 0),
        pasteCount: Number(c?.pasteCount ?? 0),
        lateEvents: Number(c?.lateCount ?? 0),
        lateArrivals: Number(c?.lateArrivedCount ?? 0),
        lateStampedArrived: Number(c?.lateStampedArrivedCount ?? 0),
      }
      rememberEventCounts(r.id, r.submittedAt, counts, now)
      counted[i] = { ...r, ...counts }
    }
  }
  // timeUp: handed in by the page as the countdown ended (lib/submitTrigger.ts).
  // assignmentLockAt: the assignment's close, so the list can tell a closed,
  // never-submitted draft from live work.
  const assignmentLockAt = assignment?.lockAt ? new Date(assignment.lockAt).toISOString() : null
  const rows = counted.map((r) => ({ ...r, timeUp: timeUp(r), assignmentLockAt }))

  // Attempt collapsing: the list shows ONE row per (student, assignment) — the
  // latest attempt — with the attempt count, so a resubmitting student doesn't
  // multiply into rows. The detail page links the older attempts.
  const byKey = new Map<string, typeof rows>()
  for (const r of rows) {
    const key = r.assignmentId ? `${r.userId}:${r.assignmentId}` : `solo:${r.id}`
    const list = byKey.get(key) ?? []
    list.push(r)
    byKey.set(key, list)
  }
  // Quiz-link identities that typed the same name in this quiz (a restart
  // under a new identity gets a fresh clock; see lib/sameName.ts). A roster
  // note for the instructor, never a block on the student.
  const sameName = one ? sameNameIdentities(rows) : new Map<string, SameNameInfo>()
  const sessions = [...byKey.values()].map((group) => {
    const ordered = [...group].sort(
      (a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime(),
    )
    const latest = ordered[ordered.length - 1]
    return { ...latest, attempt: ordered.length, attemptCount: ordered.length, sameName: sameName.get(latest.userId) ?? null }
  })
  sessions.sort((a, b) => new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime())

  // When the list is scoped to one real assignment, ship its integrity policy so
  // the client can render the same advisory verdict the detail page shows —
  // triage without opening every row. (No single policy for the unassigned
  // view.) Write access, as the detail route computes it, so the list offers
  // the policy editor only to those who may save it (a course's TAs read only).
  const policy: unknown = assignment?.policy ?? null
  const canEdit = one && req.user?.role === 'instructor' ? await ownsAssignment(req.user, filter, 'write') : false

  // 1,000 collapsed rows: a 300-student class was being cut at 200 (the
  // load test's instructor check flagged it). Pagination is the next step.
  res.json({ sessions: sessions.slice(0, 1000), policy, canEdit })
})

/**
 * Class data export: one CSV row per attempt for
 * an assignment — identity, timing, integrity flags, process metrics, the
 * per-category word composition, and the list's review priority. Everything
 * here is already visible in the instructor UI; the CSV is the same data in a gradebook-friendly shape.
 *   GET /api/instructor/export.csv?assignmentId=…
 */
async function summaryCsvFor(assignmentId: string): Promise<{ csvText: string; title: string; attempts: number } | null> {
  return db.transaction(async tx => {
    await tx.execute(sql`set local statement_timeout = '10000'`)
    const [assignment] = await tx
      .select({ title: schema.assignments.title, blind: schema.assignments.blind, policy: schema.assignments.policy })
      .from(schema.assignments).where(eq(schema.assignments.id, assignmentId)).limit(1)
    if (!assignment) return null

    const eventAgg = tx.$with('event_agg').as(
      tx
        .select({
          sessionId: schema.events.sessionId,
          n: sql<number>`count(*) filter (where ${recordedEventFilter})::int`.as('n'),
          pasteCount: sql<number>`count(*) filter (where ${schema.events.source} = 'paste')::int`.as('paste_count'),
          aiInserts: sql<number>`count(*) filter (where ${schema.events.source} = 'ai')::int`.as('ai_inserts'),
          // Tab hidden (and unmarked legacy events); window-only apart.
          focusLosses: sql<number>`count(*) filter (where ${tabDepartureFilter})::int`.as('focus_losses'),
          attentionEvents: sql<number>`count(*) filter (where ${attentionEventFilter})::int`.as('attention_events'),
          attentionMarked: sql<number>`count(*) filter (where ${markedAttentionFilter})::int`.as('attention_marked'),
          // Same definitions as the submissions list (eventCountSql.ts).
          lateCount: sql<number>`count(*) filter (where ${lateStampedEditsFilter})::int`.as('late_count'),
          lateArrivedCount: sql<number>`count(*) filter (where ${lateArrivedFilter})::int`.as('late_arrived_count'),
        })
        .from(schema.events)
        .innerJoin(schema.sessions, eq(schema.sessions.id, schema.events.sessionId))
        .where(eq(schema.sessions.assignmentId, assignmentId))
        .groupBy(schema.events.sessionId),
    )
    const catAgg = tx.$with('cat_agg').as(
      tx
        .select({
          sessionId: schema.sessionCategoryMetrics.sessionId,
          catWords: sql<string>`jsonb_object_agg(${schema.sessionCategoryMetrics.category}, ${schema.sessionCategoryMetrics.words})`.as('cat_words'),
          // Characters: the basis of review_priority, as on the list.
          catChars: sql<string>`jsonb_object_agg(${schema.sessionCategoryMetrics.category}, ${schema.sessionCategoryMetrics.chars})`.as('cat_chars'),
          // The oldest engine among the attempt's rows (see CATEGORY_METRICS_VERSION).
          catEngine: sql<number>`min(${schema.sessionCategoryMetrics.engineVersion})::int`.as('cat_engine'),
        })
        .from(schema.sessionCategoryMetrics)
        // Scoped to the assignment, as event_agg is: unscoped, the GROUP BY
        // aggregated every attempt on the host for each export.
        .innerJoin(schema.sessions, eq(schema.sessions.id, schema.sessionCategoryMetrics.sessionId))
        .where(eq(schema.sessions.assignmentId, assignmentId))
        .groupBy(schema.sessionCategoryMetrics.sessionId),
    )
    const rows = await tx
      .with(eventAgg, catAgg)
      .select({
        sessionId: schema.sessions.id,
        userId: schema.sessions.userId,
        name: schema.users.name,
        startedAt: schema.sessions.startedAt,
        submittedAt: schema.sessions.submittedAt,
        // With submittedAt and autoSubmitted: submit_trigger (lib/submitTrigger.ts).
        deadlineAt: schema.sessions.deadlineAt,
        autoSubmitted: schema.submissions.autoSubmitted,
        replayMismatch: schema.submissions.replayMismatch,
        detectionScore: schema.submissions.detectionScore,
        eventCount: sql<number>`coalesce(${eventAgg.n}, 0)::int`,
        pasteCount: sql<number>`coalesce(${eventAgg.pasteCount}, 0)::int`,
        aiInserts: sql<number>`coalesce(${eventAgg.aiInserts}, 0)::int`,
        focusLosses: sql<number>`coalesce(${eventAgg.focusLosses}, 0)::int`,
        attentionEvents: sql<number>`coalesce(${eventAgg.attentionEvents}, 0)::int`,
        attentionMarked: sql<number>`coalesce(${eventAgg.attentionMarked}, 0)::int`,
        lateEvents: sql<number>`coalesce(${eventAgg.lateCount}, 0)::int`,
        lateArrivals: sql<number>`coalesce(${eventAgg.lateArrivedCount}, 0)::int`,
        typedChars: schema.sessionMetrics.typedChars,
        pasteChars: schema.sessionMetrics.pasteChars,
        typedWords: schema.sessionMetrics.typedWords,
        wpm: schema.sessionMetrics.wpm,
        activeMs: schema.sessionMetrics.activeMs,
        elapsedMs: schema.sessionMetrics.elapsedMs,
        revisions: schema.sessionMetrics.revisions,
        sittings: schema.sessionMetrics.sittings,
        catWords: sql<Record<string, number> | null>`${catAgg.catWords}`,
        catChars: sql<Record<string, number> | null>`${catAgg.catChars}`,
        catEngineVersion: sql<number | null>`${catAgg.catEngine}`,
        aiCondition: schema.sessions.aiCondition,
        noticeVersion: schema.sessions.noticeVersion,
        noticeMode: schema.sessions.noticeMode,
        noticeVariant: schema.sessions.noticeVariant,
      })
      .from(schema.sessions)
      .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
      .leftJoin(schema.submissions, eq(schema.submissions.sessionId, schema.sessions.id))
      .leftJoin(schema.sessionMetrics, eq(schema.sessionMetrics.sessionId, schema.sessions.id))
      .leftJoin(eventAgg, eq(eventAgg.sessionId, schema.sessions.id))
      .leftJoin(catAgg, eq(catAgg.sessionId, schema.sessions.id))
      .where(eq(schema.sessions.assignmentId, assignmentId))
      .orderBy(asc(schema.users.name), asc(schema.sessions.startedAt))
      .limit(MAX_EXPORT_SESSIONS + 1)
    if (rows.length > MAX_EXPORT_SESSIONS) throw new ExportLimitError(`Export exceeds ${MAX_EXPORT_SESSIONS} attempts; no partial export was produced.`)

    // Rendering (attempt numbering per student in start order, the condition
    // columns appended at the end) is pure and tested in exportPackage.ts.
    // window_focus_losses by the report's own rule (a window blur followed
    // by the tab hiding is one departure), not a plain count of window blurs.
    const windowLosses = await windowFocusLossesFor(tx, assignmentId)
    const { summaryCsv } = await import('../lib/exportPackage')
    const csvText = summaryCsv(rows.map((r) => ({ ...r, windowFocusLosses: windowLosses.get(r.sessionId) ?? 0 })), {
      blind: assignment.blind,
      // The stored overrides; summaryCsv merges them onto the defaults as the list does.
      policy: assignment.policy,
    })
    checkExportBytes(Buffer.byteLength(csvText))
    return { csvText, title: assignment.title, attempts: rows.length }
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
}

/** An export's assignment, after the owner check: 404 when it does not
 *  exist, 409 for a coding assignment (its attempts are not in the writing
 *  tables, so the files would be empty). Answers and returns null then; no
 *  export audit is written, since nothing was exported. */
async function exportableAssignment(res: import('express').Response, assignmentId: string): Promise<{ title: string } | null> {
  const [a] = await db
    .select({ title: schema.assignments.title, mode: schema.assignments.mode })
    .from(schema.assignments).where(eq(schema.assignments.id, assignmentId)).limit(1)
  if (!a) { res.status(404).json({ error: 'assignment not found' }); return null }
  if (a.mode === 'code') { res.status(409).json(CODE_ASSIGNMENT); return null }
  return a
}

const exportFilename = (title: string, suffix: string) =>
  `${title.replace(/[^\w.-]+/g, '_').slice(0, 60) || 'assignment'}${suffix}`

router.get('/export.csv', requireInstructor, exportRoute(async (req, res) => {
  const assignmentId = typeof req.query.assignmentId === 'string' ? req.query.assignmentId : ''
  if (!assignmentId) { res.status(400).json({ error: 'assignmentId required' }); return }
  if (!validAssignmentFilter(res, assignmentId, false)) return
  if (await denyIfNotOwner(req, res, assignmentId)) return
  if (!await exportableAssignment(res, assignmentId)) return
  const audit = startExportAudit(res, assignmentId, 'summary_csv')
  const out = await summaryCsvFor(assignmentId)
  if (!out) { res.locals.exportAudit = undefined; res.status(404).json({ error: 'assignment not found' }); return }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="${exportFilename(out.title, '_summary.csv')}"`)
  // BOM so Excel opens it as UTF-8 (student names are not always ASCII).
  const body = '\ufeff' + out.csvText
  res.send(body)
  Object.assign(audit, { outcome: 'ok', attempts: out.attempts, bytes: Buffer.byteLength(body) })
}))

/**
 * The full instructor package: summary.csv + per-student typeflow/timeflow/
 * comparison/askai CSVs, zipped.
 *   GET /api/instructor/export-package.zip?assignmentId=\u2026
 */
router.get('/export-package.zip', requireInstructor, exportRoute(async (req, res) => {
  const assignmentId = typeof req.query.assignmentId === 'string' ? req.query.assignmentId : ''
  if (!assignmentId) { res.status(400).json({ error: 'assignmentId required' }); return }
  if (!validAssignmentFilter(res, assignmentId, false)) return
  if (await denyIfNotOwner(req, res, assignmentId)) return
  if (!await exportableAssignment(res, assignmentId)) return
  const audit = startExportAudit(res, assignmentId, 'package_zip')
  const out = await summaryCsvFor(assignmentId)
  if (!out) { res.locals.exportAudit = undefined; res.status(404).json({ error: 'assignment not found' }); return }
  const { buildAssignmentZip } = await import('../lib/exportPackage')
  const zip = await buildAssignmentZip(assignmentId, out.csvText, res.locals.exportSignal)
  res.setHeader('Content-Type', 'application/zip')
  res.setHeader('Content-Disposition', `attachment; filename="${exportFilename(out.title, '_data.zip')}"`)
  res.send(zip)
  // The data_exported line replaces the old export_package line.
  Object.assign(audit, { outcome: 'ok', attempts: out.attempts, bytes: zip.length })
}))

/**
 * The raw/analysis dump: complete reproducible record (events, snapshots,
 * chat, sources, submissions) as one JSON file, streamed.
 *   GET /api/instructor/export-raw.json?assignmentId=\u2026
 */
router.get('/export-raw.json', requireInstructor, exportRoute(async (req, res) => {
  const assignmentId = typeof req.query.assignmentId === 'string' ? req.query.assignmentId : ''
  if (!assignmentId) { res.status(400).json({ error: 'assignmentId required' }); return }
  if (!validAssignmentFilter(res, assignmentId, false)) return
  if (await denyIfNotOwner(req, res, assignmentId)) return
  const assignment = await exportableAssignment(res, assignmentId)
  if (!assignment) return
  // bytes = what was handed to the response, so a cut-short dump logs how
  // much of it left.
  const audit = startExportAudit(res, assignmentId, 'raw_json')
  audit.bytes = 0
  const { rawExport } = await import('../lib/exportPackage')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="${exportFilename(assignment.title, '_raw.json')}"`)
  // A closed tab must end the walk: without racing 'close' the drain promise
  // never settles, the generator is suspended forever, and everything it has
  // loaded stays retained.
  let aborted = false
  res.once('close', () => { aborted = true })
  try {
    const signal: AbortSignal = res.locals.exportSignal
    for await (const chunk of rawExport(assignmentId, signal)) {
      if (aborted) break
      audit.bytes += Buffer.byteLength(chunk)
      if (!res.write(chunk)) {
        await new Promise<void>((r) => {
          const done = () => { res.off('drain', done); res.off('close', done); signal.removeEventListener('abort', done); r() }
          res.once('drain', done)
          res.once('close', done)
          signal.addEventListener('abort', done, { once: true })
          if (signal.aborted) done()
        })
      }
    }
    if (!aborted) res.end()
    audit.outcome = aborted ? 'aborted' : 'ok'
  } catch (err) {
    log.error('export_raw_failed', { assignment: assignmentId, err })
    if (!res.headersSent) throw err
    res.destroy() // mid-stream failure: kill the download rather than truncate silently
  }
}))

/**
 * Detail view of a single session — session row + every event + every snapshot,
 * plus the submission row (null while in progress; its autoSubmitted flag marks
 * a deadline auto-seal), sources, Ask AI transcript and attempt siblings.
 *   GET /api/instructor/sessions/:id
 */
router.get('/sessions/:id', instructorOrDemoSession, async (req, res) => {
  const sid = String(req.params.id)
  const sessionRows = await db
    .select({
      session: schema.sessions,
      user: { handle: schema.users.handle, name: schema.users.name },
    })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
    .where(eq(schema.sessions.id, sid))
    .limit(1)
  if (!sessionRows[0]) {
    res.status(404).json({ error: 'session not found' })
    return
  }
  if (await denyIfNotOwner(req, res, sessionRows[0].session.assignmentId ?? null)) return

  const [events, snapshotMetas, submission, sources, chatMessages] = await Promise.all([
    // No row cap: this is an instructor-only read bounded by one student's
    // session, and an asc-ordered limit would silently drop the END of long
    // sessions (where late pastes live), corrupting metrics/chapters/elapsed.
    db
      .select()
      .from(schema.events)
      .where(eq(schema.events.sessionId, sid))
      .orderBy(asc(schema.events.ts), asc(schema.events.clientSeq), asc(schema.events.id)),
    // Snapshot sizes and hashes first, content only for the ones the report
    // needs (lib/reportSnapshots.ts): an idle editor stored the same document
    // every 30 s, images included.
    db
      .select({
        id: schema.snapshots.id,
        ts: schema.snapshots.ts,
        hash: sql<string>`md5(${schema.snapshots.content}::text)`,
        bytes: sql<number>`octet_length(${schema.snapshots.content}::text)::bigint`,
      })
      .from(schema.snapshots)
      .where(eq(schema.snapshots.sessionId, sid))
      .orderBy(asc(schema.snapshots.ts)),
    db
      .select()
      .from(schema.submissions)
      .where(eq(schema.submissions.sessionId, sid))
      .limit(1)
      .then((r) => r[0] ?? null),
    db
      .select()
      .from(schema.sources)
      .where(eq(schema.sources.sessionId, sid))
      .orderBy(asc(schema.sources.createdAt)),
    db
      .select()
      .from(schema.chatMessages)
      .where(eq(schema.chatMessages.sessionId, sid))
      // Same order as the chat route: ties on createdAt break by id, so the
      // report's question/answer pairing is deterministic.
      .orderBy(asc(schema.chatMessages.createdAt), asc(schema.chatMessages.id)),
  ])

  const { keep, bytes: snapshotBytes } = snapshotsToKeep(snapshotMetas, events.map((e) => Number(e.ts)))
  if (snapshotBytes > MAX_REPORT_SNAPSHOT_BYTES) {
    log.warn('report_too_large', { sid, snapshots: keep.length, bytes: snapshotBytes })
    res.status(413).json(REPORT_TOO_LARGE)
    return
  }
  const order = new Map(keep.map((m, i) => [m.id, i]))
  const snapshots: Array<{ id: string; ts: number; content: unknown }> = []
  // In slices, so a very long sitting stays under Postgres's parameter limit.
  for (let i = 0; i < keep.length; i += 5000) {
    snapshots.push(...await db
      .select({ id: schema.snapshots.id, ts: schema.snapshots.ts, content: schema.snapshots.content })
      .from(schema.snapshots)
      .where(and(eq(schema.snapshots.sessionId, sid), inArray(schema.snapshots.id, keep.slice(i, i + 5000).map((m) => m.id)))))
  }
  snapshots.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))

  // Attempt context: this student's other sessions on the same assignment, in
  // chronological order — the header shows "Attempt N of M" with links.
  let attempts: Array<{
    sessionId: string
    attempt: number
    startedAt: Date
    submittedAt: Date | null
  }> = []
  const cur = sessionRows[0].session
  if (cur.assignmentId) {
    const siblings = await db
      .select({
        id: schema.sessions.id,
        startedAt: schema.sessions.startedAt,
        submittedAt: schema.sessions.submittedAt,
      })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.userId, cur.userId),
          eq(schema.sessions.assignmentId, cur.assignmentId),
        ),
      )
      .orderBy(asc(schema.sessions.startedAt))
    attempts = siblings.map((s, i) => ({
      sessionId: s.id,
      attempt: i + 1,
      startedAt: s.startedAt,
      submittedAt: s.submittedAt,
    }))
  }

  // The assignment's instructor-set integrity policy (verdict thresholds), so
  // the report computes the verdict under it. null = engine defaults.
  let policy: Record<string, number> | null = null
  // A quiz's question prompts, so the report leaves the tool's own text out
  // of the student's composition (see computeCategoryTotals).
  let quizQuestions: Array<{ prompt: string }> | null = null
  // Whether Ask AI was allowed: an 'ai'-labelled insert on an AI-off
  // assignment cannot have come from the assistant, so the report says so.
  let aiEnabled = true
  // The assignment's Ask AI level. It is fixed once any attempt exists, so for
  // every attempt it is the level that attempt ran under (chat rows also carry
  // their own stamp, chatMessages[].aiLevel).
  let aiLevel: AiLevel = 'coach'
  // The assignment's close (ISO), so the report can tell a closed draft that
  // was never submitted from work still going on.
  let assignmentLockAt: string | null = null
  if (cur.assignmentId) {
    const [a] = await db
      .select({ policy: schema.assignments.policy, mode: schema.assignments.mode, questions: schema.assignments.questions, aiEnabled: schema.assignments.aiEnabled, aiLevel: schema.assignments.aiLevel, lockAt: schema.assignments.lockAt })
      .from(schema.assignments)
      .where(eq(schema.assignments.id, cur.assignmentId))
      .limit(1)
    policy = (a?.policy as Record<string, number> | null) ?? null
    if (a?.mode === 'quiz') quizQuestions = (a.questions as Array<{ prompt: string }> | null) ?? null
    if (a) { aiEnabled = a.aiEnabled; aiLevel = normalizeAiLevel(a.aiLevel) }
    if (a?.lockAt) assignmentLockAt = new Date(a.lockAt).toISOString()
  }

  const payload = {
    session: sessionRows[0].session,
    user: sessionRows[0].user,
    events,
    snapshots,
    // Every stored snapshot, counted: `snapshots` leaves out identical idle
    // copies (snapshotsToKeep), and the raw export keeps them all.
    snapshotsStored: snapshotMetas.length,
    submission,
    sources,
    chatMessages,
    attempts,
    policy,
    quizQuestions,
    aiEnabled,
    aiLevel,
    // Write access (the assignment's instructors or the admin), so the report
    // offers staff controls such as deleting the attempt only to those who
    // may use them. A course's TAs and the demo cookie read only.
    canEdit: req.user?.role === 'instructor'
      ? await ownsAssignment(req.user, cur.assignmentId ?? null, 'write')
      : false,
    // Handed in by the page as the countdown ended (lib/submitTrigger.ts).
    timeUp: timeUp({ deadlineAt: cur.deadlineAt, submittedAt: cur.submittedAt, autoSubmitted: submission?.autoSubmitted ?? null }),
    assignmentLockAt,
  }
  // Events alone can still exceed what one JSON string can hold.
  try {
    res.json(payload)
  } catch (err) {
    if (!(err instanceof RangeError) || res.headersSent) throw err
    log.warn('report_too_large', { sid, events: events.length, snapshots: snapshots.length })
    res.status(413).json(REPORT_TOO_LARGE)
  }
})

// ──────────────────────────────────────────────────────────────────────────
// In-app assignment creation — quizzes and assignments WITHOUT Canvas.
// Until now assignments could only materialize via Canvas sync or an LTI
// launch; the pilot needs the instructor to author a timed, blind quiz with
// its own anonymous entry link, no LMS anywhere in the path.
// ──────────────────────────────────────────────────────────────────────────

type AssignmentBody = {
  title?: unknown
  instructions?: unknown
  mode?: unknown
  questions?: unknown
  timeLimitMin?: unknown
  wordTarget?: unknown
  blind?: unknown
  aiEnabled?: unknown
  aiLevel?: unknown
  published?: unknown
  unlockAt?: unknown
  lockAt?: unknown
  dueAt?: unknown
}

/** Validate + normalize an assignment write. Returns errors instead of
 *  throwing so the route can 400 with something actionable. */
export function parseAssignmentBody(body: AssignmentBody, partial: boolean) {
  const errors: string[] = []
  const out: Record<string, unknown> = {}

  if (body.title !== undefined || !partial) {
    const t = String(body.title ?? '').trim()
    if (!t || t.length > 300) errors.push('title is required (max 300 chars)')
    else out.title = t
  }
  if (body.instructions !== undefined) {
    out.instructions = body.instructions === null ? null : String(body.instructions).slice(0, 20_000)
  }
  if (body.mode !== undefined) {
    const m = body.mode === null ? null : String(body.mode)
    if (m !== null && m !== 'assignment' && m !== 'quiz') errors.push("mode must be 'assignment' | 'quiz'")
    else out.mode = m
  }
  // A quiz without a time limit has no deadline, which means no countdown, no
  // client auto-submit, AND no sweeper backstop — non-submitters would end
  // with no submission row at all. The timer is not optional in quiz mode.
  if (body.questions !== undefined) {
    if (body.questions === null) out.questions = null
    else if (!Array.isArray(body.questions)) errors.push('questions must be an array')
    else {
      // One line per prompt: the template puts it in a single text node, and
      // the report masks it by exact text — a newline would survive neither.
      const qs = body.questions.map((q) => ({ prompt: String((q as { prompt?: unknown })?.prompt ?? '').replace(/\s+/g, ' ').trim() }))
      if (qs.some((q) => !q.prompt || q.prompt.length > 4000)) errors.push('each question needs a prompt (max 4000 chars)')
      else if (qs.length > 20) errors.push('max 20 questions')
      else out.questions = qs
    }
  }
  if (body.timeLimitMin !== undefined) {
    if (body.timeLimitMin === null) out.timeLimitMin = null
    else {
      const n = Number(body.timeLimitMin)
      if (!Number.isInteger(n) || n < 1 || n > 480) errors.push('timeLimitMin must be 1–480')
      else out.timeLimitMin = n
    }
  }
  if (body.wordTarget !== undefined) {
    if (body.wordTarget === null) out.wordTarget = null
    else {
      const n = Number(body.wordTarget)
      if (!Number.isInteger(n) || n < 1 || n > 50_000) errors.push('wordTarget must be 1–50000')
      else out.wordTarget = n
    }
  }
  if (body.blind !== undefined) out.blind = !!body.blind
  if (body.aiEnabled !== undefined) out.aiEnabled = !(body.aiEnabled === false || body.aiEnabled === 'false')
  // Strict, unlike the switch above: a level decides what the assistant may
  // do, so an unknown value is an error, never a silent default.
  if (body.aiLevel !== undefined) {
    if (isAiLevel(body.aiLevel)) out.aiLevel = body.aiLevel
    else errors.push(`aiLevel must be ${AI_LEVELS.map((l) => `'${l}'`).join(' | ')}`)
  }
  if (body.published !== undefined) {
    out.published = body.published === true || body.published === 'true' ? 'true' : 'false'
  }
  for (const k of ['unlockAt', 'lockAt', 'dueAt'] as const) {
    if (body[k] !== undefined) {
      if (body[k] === null) out[k] = null
      else {
        const d = new Date(String(body[k]))
        if (Number.isNaN(d.getTime())) errors.push(`${k} is not a valid date`)
        else out[k] = d
      }
    }
  }
  if (!partial && out.mode === 'quiz' && typeof out.timeLimitMin !== 'number') errors.push('a quiz requires timeLimitMin')
  return { errors, out }
}

/** HTTP status and instructor-facing text for a refused assignment update. */
export function assignmentUpdateError(status: 'questions_locked' | 'ai_level_locked' | 'invalid_config' | 'not_found' | 'code_assignment' | 'instructions_too_long' | 'invalid_window') {
  switch (status) {
    // A coding assignment (updateAssignmentConfig): the same refusals as routes/code.ts.
    case 'code_assignment':
      return { status: 409, error: 'Change a coding assignment from its own page.' }
    case 'instructions_too_long':
      return { status: 400, error: 'Instructions are limited to 20,000 characters.' }
    case 'invalid_window':
      return { status: 400, error: 'Closes must be after Opens.' }
    case 'questions_locked':
      return { status: 409, error: 'Questions, mode, and time limit cannot change after any attempt has started. Create a new quiz.' }
    case 'ai_level_locked':
      return { status: 409, error: 'The Ask AI level is fixed once a student has started, so every attempt runs under the same setting. You can still turn Ask AI off. To use a different level, create a new assignment.' }
    case 'invalid_config':
      return { status: 400, error: 'A quiz requires a time limit between 1 and 480 minutes.' }
    default:
      return { status: 404, error: 'assignment not found' }
  }
}

/** Create an assignment/quiz. A quiz gets its anonymous entry token minted
 *  immediately — the link exists before the class ever sees it.
 *    POST /api/instructor/assignments
 */
router.post('/assignments', requireInstructor, async (req, res) => {
  const { errors, out } = parseAssignmentBody((req.body ?? {}) as AssignmentBody, false)
  if (errors.length) {
    res.status(400).json({ error: errors.join('; ') })
    return
  }
  const entryToken = randomBytes(9).toString('base64url') // 12 URL-safe chars
  const [a] = await db
    .insert(schema.assignments)
    .values({
      ...(out as { title: string }),
      createdBy: req.user!.id,
      published: (out.published as string | undefined) ?? 'false',
      entryToken,
    })
    .returning()
  res.json({ assignment: a })
})

/** Update quiz config / windows / publish state.
 *    PATCH /api/instructor/assignments/:id
 */
router.patch('/assignments/:id', requireInstructor, async (req, res) => {
  if (await denyIfNotOwner(req, res, String(req.params.id))) return
  const { errors, out } = parseAssignmentBody((req.body ?? {}) as AssignmentBody, true)
  if (errors.length) {
    res.status(400).json({ error: errors.join('; ') })
    return
  }
  if (Object.keys(out).length === 0) {
    res.status(400).json({ error: 'nothing to update' })
    return
  }
  // A coding assignment takes only the fields its own route also takes, checked
  // the same way, and the check runs under the row lock (updateAssignmentConfig):
  // its kind, time limit and the rest are routes/code.ts's.
  const rawInstructions = (req.body as AssignmentBody | undefined)?.instructions
  const result = await updateAssignmentConfig(String(req.params.id), out, {
    // This route cuts instructions at 20,000 characters; routes/code.ts refuses longer ones.
    instructionsTooLong: typeof rawInstructions === 'string' && rawInstructions.length > 20_000,
  })
  if (result.status !== 'ok') {
    const { status, error } = assignmentUpdateError(result.status)
    res.status(status).json({ error, code: result.status })
    return
  }
  res.json({ assignment: result.assignment })
})

/** Rotate the anonymous entry link (e.g. the old one leaked before class).
 *    POST /api/instructor/assignments/:id/rotate-token
 */
router.post('/assignments/:id/rotate-token', requireInstructor, async (req, res) => {
  if (await denyIfNotOwner(req, res, String(req.params.id))) return
  const entryToken = randomBytes(9).toString('base64url')
  const [a] = await db
    .update(schema.assignments)
    .set({ entryToken })
    .where(eq(schema.assignments.id, String(req.params.id)))
    .returning()
  if (!a) {
    res.status(404).json({ error: 'assignment not found' })
    return
  }
  res.json({ assignment: a })
})

/**
 * Set (or clear) an assignment's integrity policy — the instructor-tunable
 * verdict thresholds. Sparse: only the provided keys are stored; an empty body
 * clears back to engine defaults. Instructor-only.
 *   PUT /api/instructor/assignments/:id/policy
 */
router.put('/assignments/:id/policy', requireInstructor, async (req, res) => {
  if (await denyIfNotOwner(req, res, String(req.params.id))) return
  const body = (req.body ?? {}) as Record<string, unknown>
  const clean: Record<string, number> = {}
  const frac = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : undefined)
  for (const k of ['borderlineAt', 'likelyAt', 'copiedAt'] as const) {
    const v = frac(body[k])
    if (v !== undefined) clean[k] = v
  }
  if (typeof body.minWords === 'number' && body.minWords >= 0 && body.minWords <= 100000) {
    clean.minWords = Math.trunc(body.minWords)
  }
  // Validate the EFFECTIVE policy (sparse overrides merged onto defaults):
  // borderline <= likely <= copied.
  const eff = { ...DEFAULT_POLICY, ...clean }
  if (eff.borderlineAt > eff.likelyAt || eff.likelyAt > eff.copiedAt) {
    res.status(400).json({ error: 'thresholds must satisfy borderline ≤ likely ≤ copied' })
    return
  }
  const stored = Object.keys(clean).length ? clean : null
  const updated = await db
    .update(schema.assignments)
    .set({ policy: stored })
    .where(eq(schema.assignments.id, String(req.params.id)))
    .returning({ id: schema.assignments.id })
  if (!updated[0]) {
    res.status(404).json({ error: 'assignment not found' })
    return
  }
  res.json({ ok: true, policy: stored })
})

/**
 * Cohort comparison for one session: this student's metrics vs the assignment's
 * class distribution (median + IQR). Reads the precomputed session_metrics table
 * — never the raw event log.
 *   GET /api/instructor/sessions/:id/cohort
 */
router.get('/sessions/:id/cohort', instructorOrDemoSession, async (req, res) => {
  const sid = String(req.params.id)
  const sRows = await db.select().from(schema.sessions).where(eq(schema.sessions.id, sid)).limit(1)
  if (!sRows[0]) {
    res.status(404).json({ error: 'session not found' })
    return
  }
  if (await denyIfNotOwner(req, res, sRows[0].assignmentId ?? null)) return
  const assignmentId = sRows[0].assignmentId
  if (!assignmentId) {
    res.json({ available: false, reason: 'no-assignment' })
    return
  }

  // Lazily ensure this session's metrics exist (so even in-progress sessions
  // show their own value against the class). The aggregate scans every event
  // of the attempt, so it runs on the heavy worker, never on this thread:
  // here it shared the event loop with a class's 2-second ingest flushes.
  let mine = (
    await db.select().from(schema.sessionMetrics).where(eq(schema.sessionMetrics.sessionId, sid)).limit(1)
  )[0]
  if (!mine) {
    try {
      await runHeavy('sessionMetrics', { sessionId: sid, assignmentId, userId: sRows[0].userId })
      mine = (
        await db.select().from(schema.sessionMetrics).where(eq(schema.sessionMetrics.sessionId, sid)).limit(1)
      )[0]
    } catch (err) {
      // Busy or failed worker: say "not yet" rather than plot this student at
      // zero against the class (a missing row used to read as 0 everywhere).
      log.warn('cohort_metrics_unavailable', { sid, err })
    }
    if (!mine) {
      res.json({ available: false, reason: 'metrics-pending' })
      return
    }
  }

  // One voice per student, submitted work only: lazy upserts add in-progress
  // sessions to session_metrics (so the VIEWED session can be plotted), but
  // the class distribution must not include half-finished drafts or count a
  // resubmitting student twice.
  const result = await db.execute(sql`
    with latest as (
      select distinct on (user_id) id
      from sessions
      where assignment_id = ${assignmentId} and submitted_at is not null
      order by user_id, started_at desc
    )
    select
      count(*)::int as n,
      percentile_cont(0.25) within group (order by active_ms)::float as active_p25,
      percentile_cont(0.5)  within group (order by active_ms)::float as active_p50,
      percentile_cont(0.75) within group (order by active_ms)::float as active_p75,
      percentile_cont(0.25) within group (order by typed_words)::float as words_p25,
      percentile_cont(0.5)  within group (order by typed_words)::float as words_p50,
      percentile_cont(0.75) within group (order by typed_words)::float as words_p75,
      percentile_cont(0.25) within group (order by paste_pct)::float as paste_p25,
      percentile_cont(0.5)  within group (order by paste_pct)::float as paste_p50,
      percentile_cont(0.75) within group (order by paste_pct)::float as paste_p75
    from session_metrics
    where assignment_id = ${assignmentId}
      and session_id in (select id from latest)
  `)
  const rows = (result as unknown as { rows?: Record<string, number>[] }).rows ?? (result as unknown as Record<string, number>[])
  const r = rows[0] ?? { n: 0 }
  const n = Number(r.n ?? 0)
  if (n < MIN_COHORT) {
    res.json({ available: false, reason: 'too-few', n })
    return
  }

  res.json({
    available: true,
    n,
    metrics: {
      activeMs: { you: mine?.activeMs ?? 0, p25: r.active_p25 ?? 0, p50: r.active_p50 ?? 0, p75: r.active_p75 ?? 0 },
      typedWords: { you: mine?.typedWords ?? 0, p25: r.words_p25 ?? 0, p50: r.words_p50 ?? 0, p75: r.words_p75 ?? 0 },
      pastePct: { you: mine?.pastePct ?? 0, p25: r.paste_p25 ?? 0, p50: r.paste_p50 ?? 0, p75: r.paste_p75 ?? 0 },
    },
  })
})

/**
 * Versus — per-category comparison data for one session:
 *  (a) this session's category profile (computed lazily if missing),
 *  (b) the class distribution per category (median + IQR over the assignment),
 *  (c) the same student's submissions on their other assignments, in date
 *      order (identity-gated; see server/lib/studentHistory.ts).
 *   GET /api/instructor/sessions/:id/versus
 */
router.get('/sessions/:id/versus', instructorOrDemoSession, async (req, res) => {
  const sid = String(req.params.id)
  const sRows = await db.select().from(schema.sessions).where(eq(schema.sessions.id, sid)).limit(1)
  if (!sRows[0]) {
    res.status(404).json({ error: 'session not found' })
    return
  }
  if (await denyIfNotOwner(req, res, sRows[0].assignmentId ?? null)) return
  const session = sRows[0]

  // Lazily ensure this session's category rows exist (in-progress sessions too).
  let mine = await db
    .select()
    .from(schema.sessionCategoryMetrics)
    .where(eq(schema.sessionCategoryMetrics.sessionId, sid))
  if (!CATEGORY_ORDER.every(category => mine.some(row => row.category === category))) {
    // An attempt auto-sealed from a replay that skipped steps can never get
    // category metrics (heavyWorker refuses an incomplete replay), and the
    // seal is final. Say so once, instead of a full replay on every view
    // followed by "retry shortly", which is false for this record.
    if (session.submittedAt) {
      const [sub] = await db
        .select({ autoSubmitted: schema.submissions.autoSubmitted, replayMismatch: schema.submissions.replayMismatch })
        .from(schema.submissions)
        .where(eq(schema.submissions.sessionId, sid))
        .limit(1)
      if (sealedFromIncompleteReplay(sub)) {
        res.status(409).json({
          error: 'This attempt was auto-sealed from an incomplete replay (some recorded steps could not be replayed), so category metrics cannot be computed. Review the recorded events.',
          code: 'replay_incomplete',
        })
        return
      }
    }
    const result = await runHeavy<{ errors: string[] }>('metrics', {
      sessionId: sid,
      assignmentId: session.assignmentId ?? null,
      userId: session.userId,
      submitted: session.submittedAt?.toISOString() ?? null,
    })
    if (result.errors.length) {
      res.status(503).json({ error: 'Metrics are not available yet. Please retry shortly.', code: 'metrics_incomplete' })
      return
    }
    mine = await db
      .select()
      .from(schema.sessionCategoryMetrics)
      .where(eq(schema.sessionCategoryMetrics.sessionId, sid))
    if (!CATEGORY_ORDER.every(category => mine.some(row => row.category === category))) {
      res.status(503).json({ error: 'Metrics are not available yet. Please retry shortly.', code: 'metrics_incomplete' })
      return
    }
  } else if (mine.some(row => (row.engineVersion ?? 1) < CATEGORY_METRICS_VERSION)) {
    // Complete but written by an older engine: recompute now, as for missing
    // rows, so the viewed attempt matches its report. A failure here must not
    // lock the view: the stale rows are still served, and the Versus note
    // (versusOlderEngineNote) says they come from an older engine. An attempt
    // sealed from an incomplete replay is never replayed again (the worker
    // refuses it), so its stale rows are served as they are.
    let sealedIncomplete = false
    if (session.submittedAt) {
      const [sub] = await db
        .select({ autoSubmitted: schema.submissions.autoSubmitted, replayMismatch: schema.submissions.replayMismatch })
        .from(schema.submissions)
        .where(eq(schema.submissions.sessionId, sid))
        .limit(1)
      sealedIncomplete = sealedFromIncompleteReplay(sub)
    }
    if (!sealedIncomplete) try {
      const result = await runHeavy<{ errors: string[] }>('metrics', {
        sessionId: sid,
        assignmentId: session.assignmentId ?? null,
        userId: session.userId,
        submitted: session.submittedAt?.toISOString() ?? null,
      })
      if (!result.errors.length) {
        const fresh = await db
          .select()
          .from(schema.sessionCategoryMetrics)
          .where(eq(schema.sessionCategoryMetrics.sessionId, sid))
        if (CATEGORY_ORDER.every(category => fresh.some(row => row.category === category))) mine = fresh
      } else {
        log.warn('versus_stale_recompute_failed', { sid, errors: result.errors.slice(0, 3) })
      }
    } catch (err) {
      log.warn('versus_stale_recompute_failed', { sid, err })
    }
  }

  // Class distribution (same assignment), privacy-gated like the cohort view.
  let classStats: Awaited<ReturnType<typeof categoryCohort>> | null = null
  if (session.assignmentId) {
    const stats = await categoryCohort(session.assignmentId)
    const n = stats[0]?.n ?? 0
    if (n >= MIN_COHORT) classStats = stats
  }

  // The same student's other submissions across assignments, in date order
  // (server/lib/studentHistory.ts). Earlier attempts of THIS assignment are
  // attempt history, not a personal baseline; mixing them in made a student
  // look "consistent with their prior work" by comparing them to themselves.
  // A failure here must not take the class comparison down with it.
  let history: StudentHistory | null = null
  try {
    history = await studentHistory(req.user, session)
  } catch (err) {
    log.warn('versus_history_failed', { sid, err })
  }

  res.json({ mine, class: classStats, history })
})

/**
 * Pull assignments from Canvas on demand ("Sync from Canvas").
 *   POST /api/instructor/canvas-sync  body: { courseId? }
 * An instructor syncs the Canvas courses they teach (as recorded by their LTI
 * launches); a courseId in the body must be one of them. The admin may sync
 * any course, falling back to CANVAS_COURSE_ID.
 */
const MAX_SYNC_COURSES = 20
router.post('/canvas-sync', requireInstructor, async (req, res) => {
  if (!canvasSyncConfigured()) {
    res.status(400).json({ error: 'Canvas sync not configured (CANVAS_BASE_URL + CANVAS_API_TOKEN)' })
    return
  }
  const bodyCourse = Number((req.body as { courseId?: number | string } | undefined)?.courseId)
  const requested = Number.isSafeInteger(bodyCourse) && bodyCourse > 0 ? bodyCourse : null
  let courses: number[]
  if (isAdmin(req.user)) {
    const envCourse = Number(process.env.CANVAS_COURSE_ID)
    courses = requested ? [requested] : Number.isSafeInteger(envCourse) && envCourse > 0 ? [envCourse] : []
    if (courses.length === 0) {
      res.status(400).json({ error: 'no courseId (pass one or set CANVAS_COURSE_ID)' })
      return
    }
  } else {
    const taught = await taughtCanvasCourses(req.user!.id)
    if (requested && !taught.includes(requested)) {
      res.status(403).json({ error: 'You can sync only the Canvas courses you teach. Open DraftTrace from that course first.', code: 'not_course_instructor' })
      return
    }
    courses = requested ? [requested] : taught.slice(0, MAX_SYNC_COURSES)
    if (courses.length === 0) {
      res.status(400).json({ error: 'No Canvas course to sync yet. Open DraftTrace from your Canvas course once, then try again.', code: 'no_canvas_course' })
      return
    }
  }
  let synced = 0
  let created = 0
  const failed: number[] = []
  for (const courseId of courses) {
    const result = await syncCourseAssignments(courseId, req.user!.id)
    if ('error' in result) {
      log.warn('canvas_sync_failed', { course: courseId, reason: String(result.error).slice(0, 200) })
      failed.push(courseId)
      continue
    }
    synced += result.synced
    created += result.created
  }
  if (failed.length === courses.length) {
    res.status(502).json({ error: 'Canvas did not respond. Try again in a minute.', courses: courses.length, failed: failed.length })
    return
  }
  res.json({ courses: courses.length, failed: failed.length, synced, created })
})


// ──────────────────────────────────────────────────────────────────────────
// Instructor accounts (admin only). A code is 32 random bytes shown ONCE;
// only its SHA-256 is stored. Sign-in: the same form as the admin token.
//   GET    /api/instructor/accounts              list
//   POST   /api/instructor/accounts {name,email} create user + code → { code }
//   POST   /api/instructor/accounts/:id/reissue  new code (old ones revoked)
//   POST   /api/instructor/accounts/:id/revoke   revoke every code (sign-in off)
/** Raise the account's session epoch: every cookie issued to it stops
 *  working on its next request (lib/sessionCookie.ts). */
async function endSessionsEverywhere(userId: string) {
  await db.update(schema.users).set({ sessionEpoch: sql`${schema.users.sessionEpoch} + 1` })
    .where(and(eq(schema.users.id, userId), eq(schema.users.role, 'instructor'), sql`${schema.users.handle} like 'instr_%'`))
}
function newCode() { const code = randomBytes(32).toString('base64url'); return { code, hash: createHash('sha256').update(code).digest('hex') } }

router.get('/accounts', requireAdmin, async (_req, res) => {
  const rows = await db
    .select({
      id: schema.users.id, name: schema.users.name, email: schema.users.email, handle: schema.users.handle, createdAt: schema.users.createdAt,
      active: sql<number>`count(*) filter (where ${schema.instructorCodes.revokedAt} is null)::int`,
      lastUsedAt: sql<string | null>`max(${schema.instructorCodes.lastUsedAt})`,
      assignments: sql<number>`(select count(*) from ${schema.assignments} a where a.created_by = ${schema.users.id})::int`,
    })
    .from(schema.users)
    .leftJoin(schema.instructorCodes, eq(schema.instructorCodes.userId, schema.users.id))
    .where(and(eq(schema.users.role, 'instructor'), sql`${schema.users.handle} like 'instr_%'`))
    .groupBy(schema.users.id)
    .orderBy(desc(schema.users.createdAt))
  res.json({ accounts: rows.map((r) => ({ ...r, active: r.active > 0 })) })
})

router.post('/accounts', requireAdmin, async (req, res) => {
  const body = (req.body ?? {}) as { name?: unknown; email?: unknown }
  const name = String(body.name ?? '').trim().slice(0, 120)
  const email = String(body.email ?? '').trim().slice(0, 200) || null
  if (name.length < 2) { res.status(400).json({ error: 'name required' }); return }
  const handle = `instr_${randomBytes(6).toString('base64url')}`
  const [user] = await db.insert(schema.users).values({ handle, name, email, role: 'instructor' }).returning()
  const { code, hash } = newCode()
  await db.insert(schema.instructorCodes).values({ userId: user.id, codeHash: hash })
  log.info('instructor_account_created', { uid: user.id, by: req.user!.id })
  res.json({ account: { id: user.id, name: user.name, email: user.email, handle: user.handle, createdAt: user.createdAt, active: true, lastUsedAt: null, assignments: 0 }, code })
})

router.post('/accounts/:id/reissue', requireAdmin, async (req, res) => {
  const id = String(req.params.id)
  const [user] = await db.select().from(schema.users).where(and(eq(schema.users.id, id), eq(schema.users.role, 'instructor'))).limit(1)
  if (!user || !user.handle.startsWith('instr_')) { res.status(404).json({ error: 'not found' }); return }
  await db.update(schema.instructorCodes).set({ revokedAt: new Date() }).where(and(eq(schema.instructorCodes.userId, id), isNull(schema.instructorCodes.revokedAt)))
  const { code, hash } = newCode()
  await db.insert(schema.instructorCodes).values({ userId: id, codeHash: hash })
  // A reissue usually means the old code got out: end the sessions it opened
  // too (the new code is still active, so the per-request code check alone
  // would let them continue).
  await endSessionsEverywhere(id)
  log.info('instructor_code_reissued', { uid: id, by: req.user!.id })
  res.json({ ok: true, code })
})

router.post('/accounts/:id/revoke', requireAdmin, async (req, res) => {
  const id = String(req.params.id)
  const r = await db.update(schema.instructorCodes).set({ revokedAt: new Date() }).where(and(eq(schema.instructorCodes.userId, id), isNull(schema.instructorCodes.revokedAt))).returning({ id: schema.instructorCodes.id })
  await endSessionsEverywhere(id)
  log.info('instructor_code_revoked', { uid: id, by: req.user!.id, revoked: r.length })
  res.json({ ok: true, revoked: r.length })
})

export default router

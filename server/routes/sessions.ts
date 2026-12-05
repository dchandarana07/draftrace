import { Router } from 'express'
import { eq, and, count, desc, inArray, isNull, lte, sql } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { requireUser } from '../middleware/currentUser'
import { enqueueMetrics } from '../lib/metricsQueue'
import { assignmentWriteBlock, deadlineBlock, DEADLINE_WRITE_GRACE_MS, lateCounts } from '../lib/assignmentGate'
import { log } from '../lib/log'
import { askAiSetting } from '../../src/lib/aiLevel'
import { eventShapeProblem, INVALID_EVENT_CODE } from '../../src/lib/recorderQuarantine'
import { runHeavy } from '../lib/heavy'
import { noticeColumnsForNewSession } from '../lib/noticeRecord'
import { parseDocument, parseSnapshot } from '../lib/snapshotValidation'
import { canReadSession } from '../lib/assignmentAccess'
import { WRITING_ATTEMPT_DELETED, writingSessionDeleted } from '../lib/writingDeletion'
import { hasCourseKey, isDetachedCourseRow, isLinkOnlyIdentity, isLmsLinked, LINK_IDENTITY_REFUSAL, newAttemptRefusal, NOT_IN_COURSE } from '../lib/courseAccess'
import { coursesOf } from '../lib/courseMembership'
import {
  attemptControlLimiter, guestCapacityGuard, maxSessionsFor, recorderWriteLimiter, replayLimiter,
  MAX_EVENT_BYTES, MAX_SESSION_EVENTS, SESSION_EVENT_LIMIT, SessionEventCounts,
} from '../lib/ingestQuota'
import { omitOversizedImages, type ImageOmission } from '../lib/oversizeImages'
import { isSafeCount, isUuid, requireUuidParams, storableJson, storableText } from '../lib/requestValidation'

const router = Router()
/** Refusal for a new session on a detached course row (lib/courseAccess.ts isDetachedCourseRow). */
const DETACHED = { error: 'This assignment has moved. Open it from your course in Canvas.', code: 'assignment_moved' }
/** A coding assignment (routes/code.ts) takes no writing: no new session, and nothing more in one
 *  opened before setup made it one (setup keeps such sessions, unchanged). */
const CODE_ASSIGNMENT = { error: 'This is a coding assignment. Open it from your course or its link.', code: 'code_assignment' }
// A non-UUID id used to reach PostgreSQL and come back as a 500.
requireUuidParams(router, 'id', 'sourceId', 'assignmentId')
const eventCounts = new SessionEventCounts()

/**
 * Refuses (403 not_in_course) a NEW attempt in a course's assignment by
 * someone a launch never showed to be in that course: an anonymous demo
 * guest, a quiz/code-link identity with no LMS account, or a member of
 * other courses only (lib/courseAccess.ts
 * newAttemptRefusal has the full rule and why it never refuses an honest
 * student). Resuming a draft never comes here. Rows without LMS ids, and
 * course rows without a course key, run no extra query. Returns true when
 * it replied.
 */
async function refuseNewAttempt(
  tx: Pick<typeof db, 'select'>,
  a: typeof schema.assignments.$inferSelect,
  user: { id: string; handle?: string | null; ltiUserId?: string | null },
  res: import('express').Response,
): Promise<boolean> {
  if (!isLmsLinked(a)) return false
  const handle = String(user.handle ?? '')
  // A demo guest or a quiz/code-link identity: no launch can have placed it
  // in a course, so it is refused even on a row with no course key, and its
  // (always empty) memberships are not looked up.
  const guest = isLinkOnlyIdentity({ handle, ltiUserId: user.ltiUserId })
  if (!guest && !hasCourseKey(a)) return false
  // Any earlier attempt, submitted or not, writing or coding (a row can be
  // set up as a coding assignment and back): a launch binds a person to a
  // row they have work in, and their next attempt starts here.
  const prior = await tx.select({ id: schema.sessions.id }).from(schema.sessions)
    .where(and(eq(schema.sessions.userId, user.id), eq(schema.sessions.assignmentId, a.id))).limit(1)
  if (prior.length > 0) return false
  const priorCode = await tx.select({ id: schema.codeAttempts.id }).from(schema.codeAttempts)
    .where(and(eq(schema.codeAttempts.userId, user.id), eq(schema.codeAttempts.assignmentId, a.id))).limit(1)
  if (priorCode.length > 0) return false
  const memberships = guest ? null : await coursesOf(user.id, tx)
  const refusal = newAttemptRefusal(a, { handle, ltiUserId: user.ltiUserId }, memberships, false)
  if (!refusal) return false
  log.warn('new_attempt_refused', { aid: a.id, reason: refusal })
  res.status(403).json(refusal === 'not_in_course' ? NOT_IN_COURSE : LINK_IDENTITY_REFUSAL)
  return true
}

/**
 * A submitted session is a sealed record: no more events, snapshots, sources,
 * or re-submission. Further work on the assignment is a NEW session (attempt).
 * For assignment-bound sessions the availability window is enforced HERE, on
 * every write — previously it was only checked when the session was created,
 * so events/snapshots/sources were accepted before unlock and after lock.
 * Returns the session row when writable, otherwise responds and returns null.
 */
async function requireWritableSession(
  sid: string,
  userId: string,
  res: import('express').Response,
  // 'grace' preserves in-flight work after lock (events/snapshots/submit of an
  // existing session); 'ingest' additionally widens the DEADLINE grace for
  // event/snapshot arrival (late drains of pre-deadline work); 'strict' is for
  // anything that starts or extends work.
  mode: 'strict' | 'grace' | 'ingest' = 'strict',
  // Pass the transaction + lock=true from inside db.transaction() to take the
  // session's row lock (FOR UPDATE) for the duration: the evidence writes
  // (events, snapshots) then serialize against submit's own row lock, so a
  // batch admitted a millisecond before the seal can no longer land after it.
  dbx: Pick<typeof db, 'select'> = db,
  lock = false,
) {
  // One round-trip: the availability check runs on EVERY write (event batches
  // arrive every ~2s per active student), so the assignment comes back in the
  // same query instead of a second SELECT per batch.
  const q = dbx
    .select({ session: schema.sessions, assignment: schema.assignments })
    .from(schema.sessions)
    .leftJoin(schema.assignments, eq(schema.sessions.assignmentId, schema.assignments.id))
    .where(and(eq(schema.sessions.id, sid), eq(schema.sessions.userId, userId)))
    .limit(1)
  const rows = lock ? await q.for('update', { of: schema.sessions }) : await q
  if (!rows[0]) {
    res.status(404).json({ error: 'session not found' })
    return null
  }
  const { session, assignment } = rows[0]
  // A session opened before its assignment was set up as code is kept and takes nothing more.
  // Under the lock, the mode is read again in a statement of its own: a writer that waited for
  // setup's locks read the assignment before setup committed, and this read sees the change.
  if (session.assignmentId && (assignment?.mode === 'code' || (lock && (await dbx
    .select({ mode: schema.assignments.mode }).from(schema.assignments)
    .where(eq(schema.assignments.id, session.assignmentId)).limit(1))[0]?.mode === 'code'))) {
    res.status(403).json(CODE_ASSIGNMENT)
    return null
  }
  if (session.submittedAt) {
    res.status(409).json({
      error: 'session already submitted — this attempt is locked. Start a new attempt to keep working.',
      code: 'session_locked',
    })
    return null
  }
  // A missing assignment row (deleted out from under live sessions) does not
  // strand the student's recording — the session simply behaves as unbound.
  if (assignment) {
    const block = assignmentWriteBlock(assignment, mode === 'ingest' ? 'grace' : mode)
    if (block) {
      res.status(block.status).json(block.body)
      return null
    }
  }
  // Timed attempts additionally stop at their own server-computed deadline —
  // the assignment window alone would let a late starter run past the bell.
  const dl = deadlineBlock(session.deadlineAt, mode)
  if (dl) {
    res.status(dl.status).json(dl.body)
    return null
  }
  return session
}

/**
 * The hard stop for a timed attempt, fixed at creation: startedAt + limit,
 * capped at lockAt (a quiz started 5 minutes before the window closes does
 * not overrun the window). Null for untimed assignments.
 */
export function deadlineFor(a: {
  timeLimitMin: number | null
  lockAt: Date | null
}): Date | null {
  if (!a.timeLimitMin) return null
  const byLimit = Date.now() + a.timeLimitMin * 60_000
  const cap = a.lockAt?.getTime() ?? Infinity
  return new Date(Math.min(byLimit, cap))
}

/**
 * Create a new writing session for the current user.
 *   POST /api/sessions  body: { assignmentId?: string, title?: string }
 */
router.post('/', requireUser, attemptControlLimiter, guestCapacityGuard, async (req, res) => {
  const { assignmentId, title } = (req.body ?? {}) as {
    assignmentId?: string
    title?: string
  }
  if (assignmentId != null && !isUuid(assignmentId)) {
    res.status(400).json({ error: 'invalid assignmentId', code: 'invalid_id' })
    return
  }
  const [{ n: owned }] = await db.select({ n: count() }).from(schema.sessions).where(eq(schema.sessions.userId, req.user!.id))
  if (owned >= maxSessionsFor(req)) {
    res.status(429).json({ error: 'Document limit reached for this account.', code: 'session_limit' })
    return
  }
  const session = await db.transaction(async (tx) => {
    let boundAssignment: typeof schema.assignments.$inferSelect | null = null
    if (assignmentId) {
      const [a] = await tx.select().from(schema.assignments)
        .where(eq(schema.assignments.id, assignmentId)).for('update').limit(1)
      if (!a) { res.status(404).json({ error: 'assignment not found' }); return null }
      if (a.mode === 'code') {
        res.status(403).json({ error: 'This is a coding assignment. Open it from your course or its link.', code: 'code_assignment' })
        return null
      }
      if (a.mode === 'quiz' || a.entryToken) {
        res.status(403).json({ error: 'Start or resume this quiz through its quiz link.', code: 'quiz_start_required' })
        return null
      }
      // A course row the Canvas assignment moved away from: no new work in it.
      if (isDetachedCourseRow(a)) {
        res.status(403).json(DETACHED)
        return null
      }
      const block = assignmentWriteBlock(a, 'strict')
      if (block) { res.status(block.status).json(block.body); return null }
      // This route always starts a new attempt.
      if (await refuseNewAttempt(tx, a, req.user!, res)) return null
      boundAssignment = a
    }
    const [row] = await tx.insert(schema.sessions).values({
      userId: req.user!.id,
      assignmentId: assignmentId ?? null,
      title: typeof title === 'string' ? storableText(title).slice(0, 200) : 'Untitled document',
      deadlineAt: boundAssignment ? deadlineFor(boundAssignment) : null,
      // The Ask AI condition the attempt starts under (null: no assignment).
      aiCondition: boundAssignment ? askAiSetting(boundAssignment.aiEnabled, boundAssignment.aiLevel) : null,
      // The editor always shows the notice (it has no blind mode), so the
      // stamp is whatever this identity has acknowledged on the server.
      ...await noticeColumnsForNewSession(tx, req.user!, { blind: false }),
    }).returning()
    return row
  })
  if (session) res.json({ session, serverNow: Date.now() })
})

/**
 * List the current user's sessions (their own work).
 *   GET /api/sessions
 */
router.get('/', requireUser, async (req, res) => {
  const rows = await db
    .select()
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, req.user!.id))
    .orderBy(desc(schema.sessions.lastSeenAt))
    .limit(50)
  res.json({ sessions: rows })
})

/** Get a single session — only the owner or an instructor may read it. */
router.get('/:id', requireUser, async (req, res) => {
  const rows = await db
    .select()
    .from(schema.sessions)
    .where(eq(schema.sessions.id, String(req.params.id)))
    .limit(1)
  const session = rows[0]
  if (!session) {
    // A browser reopening its own deleted attempt is told so (410 `deleted`),
    // not "not found". Only on this miss path; reads only.
    if (await writingSessionDeleted(String(req.params.id))) { res.status(410).json(WRITING_ATTEMPT_DELETED); return }
    res.status(404).json({ error: 'session not found' })
    return
  }
  if (!await canReadSession(req.user!, session)) {
    res.status(403).json({ error: 'forbidden' })
    return
  }
  res.json({ session })
})

/**
 * Update the title (the editor's rename) and lastSeenAt.
 *   PATCH /api/sessions/:id  body: { title?: string }
 * The open-editor heartbeat is the periodic snapshot below, not this route.
 */
router.patch('/:id', requireUser, recorderWriteLimiter, async (req, res) => {
  // Same gate as every other write (a sealed record keeps its title AND its
  // last-activity time — both are part of what the instructor reviews), and
  // strict on the availability window: touching lastSeenAt outside the window
  // would corrupt the instructor-visible activity record.
  const sid = String(req.params.id)
  const patch: { lastSeenAt: Date; title?: string } = { lastSeenAt: new Date() }
  const { title } = (req.body ?? {}) as { title?: string }
  if (typeof title === 'string') patch.title = storableText(title).slice(0, 200)
  const updated = await db.transaction(async (tx) => {
    if (!await requireWritableSession(sid, req.user!.id, res, 'strict', tx, true)) return null
    const [row] = await tx.update(schema.sessions).set(patch).where(eq(schema.sessions.id, sid)).returning()
    return row
  })
  if (updated) res.json({ session: updated })
})

type EventInput = {
  ts: number
  source: string
  delta: number
  steps: unknown[]
  pastedTextLen?: number
  /** Client-assigned per-session sequence number (idempotency key). */
  clientSeq?: number
  /** For a history event: whether the editor's undo history ran it as an
   *  undo or a redo (tr.getMeta('history$').redo). See storedEventMeta. */
  historyDir?: unknown
  /** For an attention event (blur/focus): what produced it. See storedEventMeta. */
  attention?: unknown
  /** For a blur: true when it happened as the page was reloaded or closed.
   *  See storedEventMeta. */
  unload?: unknown
}

/**
 * Per-event metadata kept in events.detection_payload, an existing jsonb
 * column that ingestion never wrote (it held a retired per-paste detection
 * result), so no migration is needed. It holds:
 *  - `historyDir`: 'undo' | 'redo' for a history event, which lets the
 *    provenance replay tell "undo the edit" from "redo the undone paste" when
 *    both record identical steps.
 *  - `attention` on a blur/focus event from a build that records the two
 *    channels apart (2026-11-18 on): 'visibility' = the writing tab hidden /
 *    visible again; 'window' = the browser window losing / regaining OS
 *    focus while the tab stayed visible (weaker; counted separately, never
 *    as "left the tab"). NULL on a blur/focus event means an older build,
 *    which recorded either signal as one stream, or a client that did not
 *    say. A tab opened before a deploy keeps the old build, so this
 *    per-event marker, not the date, is what separates the definitions
 *    (src/lib/sessionMetrics.ts attentionSummary).
 *  - `unload: true` on a blur the recorder recorded as the page being
 *    reloaded or closed (pagehide / beforeunload). Its time away is unknown,
 *    so the report counts it as a reload, not as 0 ms away
 *    (src/lib/sessionMetrics.ts isUnloadDeparture).
 * Readers get it on every full event row as `detectionPayload.<field>`; old
 * rows and other events carry null. Any other value is dropped, never
 * refused: a 400 here would be retried at the head of the student's queue
 * forever.
 */
export function storedEventMeta(e: { source?: unknown; historyDir?: unknown; attention?: unknown; unload?: unknown }):
  { historyDir?: 'undo' | 'redo'; attention?: 'visibility' | 'window'; unload?: true } | null {
  const meta: { historyDir?: 'undo' | 'redo'; attention?: 'visibility' | 'window'; unload?: true } = {}
  if (e.historyDir === 'undo' || e.historyDir === 'redo') meta.historyDir = e.historyDir
  if ((e.source === 'blur' || e.source === 'focus') && (e.attention === 'visibility' || e.attention === 'window')) meta.attention = e.attention
  if (e.source === 'blur' && e.unload === true) meta.unload = true
  return Object.keys(meta).length ? meta : null
}

/**
 * Ingest a batch of keystroke events.
 *   POST /api/sessions/:id/events  body: { events: EventInput[] }
 */
router.post('/:id/events', requireUser, recorderWriteLimiter, guestCapacityGuard, async (req, res) => {
  const sid = String(req.params.id)
  const { events } = (req.body ?? {}) as { events?: EventInput[] }
  if (!Array.isArray(events) || events.length === 0) {
    res.status(400).json({ error: 'events array required' })
    return
  }
  if (events.length > 1000) {
    res.status(400).json({ error: 'batch too large (max 1000)' })
    return
  }

  // Validate each event before it touches the DB. A malformed batch (missing/
  // non-numeric ts, non-array steps) previously NaN'd into the insert and
  // surfaced a raw Postgres error as a 500 — poisoning the session's recording
  // and leaking DB internals. Reject the whole batch with a clean 400 instead,
  // coded invalid_event: the recorder splits the batch down to the refused
  // event and sets that one aside in the browser, so the rest of the
  // recording keeps flowing (src/lib/recorderQuarantine.ts; the check is
  // shared with the client).
  const values: Array<{
    sessionId: string
    ts: number
    source: string
    delta: number
    steps: object
    pastedTextLen: number | null
    clientSeq: number | null
    detectionPayload: ReturnType<typeof storedEventMeta>
  }> = []
  const reduced: Array<ImageOmission & { clientSeq: number | null; eventTs: number }> = []
  for (const e of events) {
    const problem = eventShapeProblem(e)
    if (problem) {
      res.status(400).json({ error: problem, code: INVALID_EVENT_CODE })
      return
    }
    const ts = e.ts
    const clientSeq = e.clientSeq ?? null
    // Postgres jsonb rejects U+0000 (some PDF viewers put NULs on the
    // clipboard). A 500 here is NOT terminal for the recorder, so one such
    // paste would wedge that student's whole queue behind it forever. The
    // character is REPLACED, never dropped: see storableText.
    const steps = storableJson(e.steps)
    // Never refused for size once the body parser admitted it: a 409 would
    // stop this student's recording for good, and a retryable refusal would
    // be sent again on every tick. Every event the old 8 MiB body limit
    // admitted is stored byte for byte; a larger one keeps its steps and text
    // but has its biggest embedded images replaced by a visible placeholder.
    // The rest of the batch is stored as usual. (An event over the 16 MiB
    // body limit never gets here: the recorder sends it as a stand-in with
    // the same placeholder, or sets it aside; recorderQuarantine.ts.)
    const omission = omitOversizedImages(steps, MAX_EVENT_BYTES)
    if (omission.imagesOmitted) reduced.push({ clientSeq, eventTs: ts, ...omission })
    values.push({
      sessionId: sid,
      ts: Math.trunc(ts),
      source: storableText(String(e.source ?? 'unknown')).slice(0, 32),
      delta: Number(e.delta) | 0,
      steps: steps as object,
      pastedTextLen: typeof e.pastedTextLen === 'number' ? (e.pastedTextLen | 0) : null,
      clientSeq,
      detectionPayload: storedEventMeta(e),
    })
  }

  // Admission + insert + heartbeat in ONE transaction under the session's row
  // lock. Submit seals under the same lock, so the two serialize: either this
  // batch lands before the seal (and is in the record), or it sees
  // submittedAt and is refused (409; the client keeps its durable copy).
  // Previously the check ran outside any transaction and a batch admitted a
  // moment before the seal could still insert after it — evidence the
  // submission, the metrics and the export never saw.
  //
  // Verify ownership AND that this attempt hasn't been sealed by submission.
  // 'ingest': buffered batches from a student who typed until the bell arrive
  // after lockAt — even minutes after (lid closed at the bell, reopened
  // later) — and must not be destroyed.
  //
  // ON CONFLICT DO NOTHING on (session_id, client_seq): the recorder retries a
  // batch whenever it never saw the response. If the server had committed that
  // batch, a plain insert would duplicate every event in it — doubled text in
  // the replay, silently. With the conflict clause a retry inserts zero rows
  // and reports how many were duplicates. Events without a clientSeq (old
  // clients) never conflict — Postgres treats NULLs as distinct.
  const result = await db.transaction(async (tx) => {
    const session = await requireWritableSession(sid, req.user!.id, res, 'ingest', tx, true)
    if (!session) return null
    // Per-session cap, read under the row lock so concurrent batches cannot
    // both pass it. Counted once per session per process, then kept in step.
    let held = eventCounts.get(sid)
    if (held === undefined) {
      const [{ n }] = await tx.select({ n: count() }).from(schema.events).where(eq(schema.events.sessionId, sid))
      held = Number(n)
    }
    if (held + values.length > MAX_SESSION_EVENTS) {
      eventCounts.set(sid, held)
      log.warn('ingest_session_event_limit', { sid, held, n: values.length })
      res.status(409).json(SESSION_EVENT_LIMIT)
      return null
    }
    const inserted = await tx
      .insert(schema.events)
      .values(values)
      .onConflictDoNothing({ target: [schema.events.sessionId, schema.events.clientSeq] })
      .returning({ id: schema.events.id })
    // Published before the commit so the next batch (queued on this row lock)
    // never reads a stale count; a rollback discards it below.
    eventCounts.set(sid, held + inserted.length)
    // A tab departure the recorder marked as the page's own unload AFTER a
    // beacon had already sent it unmarked (visibilitychange fires first,
    // then pagehide): the marked copy arrives as a duplicate. The flag is
    // carried over to the stored row, so the reload is not reported as a
    // real departure. Only ever adds the flag, only on blur rows of this
    // session, and only for a batch that had duplicates.
    if (inserted.length < values.length) {
      const unloadSeqs = values
        .filter((v) => v.clientSeq != null && v.source === 'blur' && v.detectionPayload?.unload === true)
        .map((v) => v.clientSeq as number)
      if (unloadSeqs.length > 0) {
        await tx
          .update(schema.events)
          .set({ detectionPayload: sql`coalesce(${schema.events.detectionPayload}, '{}'::jsonb) || '{"unload":true}'::jsonb` })
          .where(and(
            eq(schema.events.sessionId, sid),
            inArray(schema.events.clientSeq, unloadSeqs),
            eq(schema.events.source, 'blur'),
            sql`(${schema.events.detectionPayload}->>'unload') is distinct from 'true'`,
          ))
      }
    }
    await tx
      .update(schema.sessions)
      .set({ lastSeenAt: new Date() })
      .where(eq(schema.sessions.id, sid))
    return { session, inserted }
  }).catch((err) => {
    // The transaction rolled back; forget the count rather than trust it.
    eventCounts.delete(sid)
    throw err
  })
  if (!result) {
    // Refused (sealed / outside the window). requireWritableSession already
    // replied; record HOW MUCH was turned away so a "lost tail" can be sized
    // from the logs instead of guessed at. The client keeps its durable copy.
    log.warn('ingest_refused', { sid, n: values.length, firstTs: values[0].ts, lastTs: values[values.length - 1].ts })
    return
  }
  const { session, inserted } = result
  // The client deletes its own copy on this 200, so the stored placeholder
  // and this line are the whole trace of what was not kept.
  for (const r of reduced) log.warn('ingest_event_images_not_stored', { sid, ...r })

  // Timed attempts, two counts (lateCounts in assignmentGate.ts).
  // lateStamped: edits stamped after the deadline + auto-submit grace that
  // also ARRIVED after it (stamped and arrived after the cutoff). That is
  // what writing after time was up looks like, and also what a device clock
  // running ahead plus a late upload looks like. An event stamped late that arrived in time only shows a device
  // clock running ahead, so it is logged as that, never as late writing.
  // lateArrived: the batch REACHED the server after the cutoff — a closed-lid
  // drain of work typed in time looks exactly like a back-dated batch from
  // here. Both are stored (received_at is the server's word on when),
  // recomputed per session for the instructor list, and logged. What to do
  // with them is an analysis-time decision, not an ingestion-time one.
  const now = Date.now()
  const { lateStamped, lateArrived, clockAheadMs } = lateCounts(session.deadlineAt, values, inserted.length, now)
  if (session.deadlineAt) {
    const cutoff = session.deadlineAt.getTime() + DEADLINE_WRITE_GRACE_MS
    if (lateStamped > 0) log.warn('ingest_late_stamped', { sid, n: lateStamped })
    if (lateArrived > 0) log.warn('ingest_late_arrived', { sid, n: lateArrived, afterGraceS: Math.round((now - cutoff) / 1000) })
    // A whole minute ahead of the server: not network lag, the device clock.
    // Debug level: a fast-clock student sends one batch every 2 s.
    if (clockAheadMs > 60_000) log.debug('ingest_clock_ahead', { sid, aheadS: Math.round(clockAheadMs / 1000) })
  }

  log.debug('ingest', { sid, received: values.length, ingested: inserted.length, lateStamped, lateArrived })
  res.json({
    ok: true,
    ingested: inserted.length,
    duplicates: values.length - inserted.length,
    ids: inserted.map((r) => r.id),
    // clientSeq (or ts, for a client without one) of each event stored with
    // a placeholder in place of an image too large to keep, and how many
    // images that was in all (one event can lose several). Reported for a
    // retried batch's duplicates too: the recorder's sendBeacon copies are
    // never read, so the next normal flush or the next visit's recovery drain
    // of the same events is the first answer the client sees.
    ...(reduced.length ? {
      imagesNotStored: reduced.map((r) => r.clientSeq ?? r.eventTs),
      imagesNotStoredCount: reduced.reduce((n, r) => n + r.imagesOmitted, 0),
    } : {}),
    ...(lateStamped > 0 ? { lateStamped } : {}),
    ...(lateArrived > 0 ? { lateArrived } : {}),
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Sources — student-attributed paste attributions.
// ──────────────────────────────────────────────────────────────────────────

const SOURCE_TYPES = new Set([
  'url',
  'book',
  'paper',
  'ai_assistant',
  'conversation',
  'personal_notes',
  'self_work',
  'other',
])

const SOURCE_USAGES = new Set(['quoted', 'paraphrased', 'idea', 'ai_edited', 'ai_asis', 'other'])

/**
 * Attach a source attribution to a paste (or add a manual one).
 *   POST /api/sessions/:id/sources
 *   body: { pasteTs?: number, sourceType, title?, authors?, url?, locator?,
 *           publishedAt?, note? }
 */
router.post('/:id/sources', requireUser, recorderWriteLimiter, guestCapacityGuard, async (req, res) => {
  const sid = String(req.params.id)
  const body = (req.body ?? {}) as Record<string, unknown>
  const sourceType = String(body.sourceType ?? '').trim()
  if (!SOURCE_TYPES.has(sourceType)) {
    res.status(400).json({ error: 'invalid sourceType' })
    return
  }

  const trim = (v: unknown, max = 500): string | null => {
    if (typeof v !== 'string') return null
    const t = storableText(v).trim()
    return t ? t.slice(0, max) : null
  }

  // Light-core mandatory fields (soft-prompt: the popover is skippable, but IF a
  // student attributes, these are required — the productive-friction nudge).
  const url = trim(body.url, 2000)
  const title = trim(body.title)
  const usage = trim(body.usage, 32)
  const whereFrom = sourceType === 'url' ? url : title
  if (!whereFrom) {
    res.status(400).json({ error: 'missing required field: where the source is from' })
    return
  }
  if (!usage || !SOURCE_USAGES.has(usage)) {
    res.status(400).json({ error: 'missing required field: how you used this source' })
    return
  }
  // paste_ts is a bigint: a fractional or out-of-range number is a bad request.
  if (body.pasteTs != null && !isSafeCount(body.pasteTs)) {
    res.status(400).json({ error: 'pasteTs must be a nonnegative safe integer when provided' })
    return
  }

  const source = await db.transaction(async (tx) => {
    if (!await requireWritableSession(sid, req.user!.id, res, 'strict', tx, true)) return null
    const [row] = await tx
      .insert(schema.sources)
      .values({
        sessionId: sid,
        pasteTs: isSafeCount(body.pasteTs) ? body.pasteTs : null,
        sourceType,
        title,
        authors: trim(body.authors),
        url,
        locator: trim(body.locator),
        publishedAt: trim(body.publishedAt, 64),
        note: trim(body.note, 2000),
        usage,
      })
      .returning()

    return row
  })
  if (source) res.json({ source })
})

/** List sources for a session (owner or instructor). */
router.get('/:id/sources', requireUser, async (req, res) => {
  const sid = String(req.params.id)
  const rows = await db
    .select()
    .from(schema.sessions)
    .where(eq(schema.sessions.id, sid))
    .limit(1)
  const session = rows[0]
  if (!session) {
    res.status(404).json({ error: 'session not found' })
    return
  }
  if (!await canReadSession(req.user!, session)) {
    res.status(403).json({ error: 'forbidden' })
    return
  }
  const sources = await db
    .select()
    .from(schema.sources)
    .where(eq(schema.sources.sessionId, sid))
    .orderBy(desc(schema.sources.createdAt))
  res.json({ sources })
})

router.delete('/:id/sources/:sourceId', requireUser, async (req, res) => {
  const sid = String(req.params.id)
  const sourceId = String(req.params.sourceId)
  // Seal check matters here most of all: deleting a citation AFTER submission
  // would silently flip orange (cited) text to red (uncited) in the record
  // the instructor is grading.
  const ok = await db.transaction(async (tx) => {
    if (!await requireWritableSession(sid, req.user!.id, res, 'strict', tx, true)) return false
    await tx.delete(schema.sources).where(and(eq(schema.sources.id, sourceId), eq(schema.sources.sessionId, sid)))
    return true
  })
  if (ok) res.json({ ok: true })
})

/**
 * Periodic snapshot of the full doc. The recorder posts this every ~30s
 * while the editor is open, typing or not, so it is also the heartbeat:
 * it advances lastSeenAt. A student reading sources for twenty minutes
 * with the editor open is still writing, and staff deletion
 * (lib/dataDeletion.ts deletionBlock) must see that. lastSeenAt therefore
 * means "last open or active", not "last keystroke".
 *   POST /api/sessions/:id/snapshots  body: { ts: number, content: JSONContent }
 *
 * Two ways a heartbeat stores nothing new (it still advances lastSeenAt):
 *  - `{ ts, unchanged: true }` with no content: the recorder saw no edit
 *    since its last accepted snapshot, so it does not resend the document
 *    (with an embedded image that is megabytes every 30 s).
 *  - a full document equal to the latest stored snapshot at or before its
 *    ts (an older client, a reload, a second tab). Readers keep the first of
 *    a run of identical snapshots, so skipping a repeat changes no replay.
 *    Compared in PostgreSQL (md5 of the jsonb text), so key order and
 *    spacing cannot make two equal documents look different.
 */
router.post('/:id/snapshots', requireUser, recorderWriteLimiter, guestCapacityGuard, async (req, res) => {
  const sid = String(req.params.id)
  const { ts, content, unchanged } = (req.body ?? {}) as { ts?: number; content?: unknown; unchanged?: unknown }
  const heartbeatOnly = unchanged === true && content === undefined
  let snapshot: ReturnType<typeof parseSnapshot> | null = null
  if (heartbeatOnly) {
    if (!isSafeCount(ts)) {
      res.status(400).json({ error: 'a nonnegative safe-integer timestamp is required' })
      return
    }
  } else {
    try {
      // Same replacement as the recorded steps, so a document holding a NUL is
      // stored (and later replayed) identically on every path.
      snapshot = parseSnapshot(ts, storableJson(content))
    } catch {
      res.status(400).json({ error: 'a valid document and nonnegative safe-integer timestamp are required' })
      return
    }
  }
  // 'ingest': the last snapshot of a session that ran to the bell arrives late.
  // Same row lock as events: a snapshot must not land after the seal.
  const stored = await db.transaction(async (tx) => {
    const session = await requireWritableSession(sid, req.user!.id, res, 'ingest', tx, true)
    if (!session) return null
    let inserted = false
    if (snapshot) {
      // Under the row lock, so two copies racing cannot both pass.
      const [previous] = await tx
        .select({
          same: sql<boolean>`md5(${schema.snapshots.content}::text) = md5(${JSON.stringify(snapshot.content)}::jsonb::text)`,
        })
        .from(schema.snapshots)
        .where(and(eq(schema.snapshots.sessionId, sid), lte(schema.snapshots.ts, snapshot.ts)))
        .orderBy(desc(schema.snapshots.ts))
        .limit(1)
      if (previous?.same !== true) {
        await tx.insert(schema.snapshots).values({ sessionId: sid, ...snapshot })
        inserted = true
      }
    }
    // Same row the gate above locked; a sealed or deleted attempt never gets here.
    await tx.update(schema.sessions).set({ lastSeenAt: new Date() }).where(eq(schema.sessions.id, sid))
    return { inserted }
  })
  if (!stored) return
  if (heartbeatOnly) res.json({ ok: true, unchanged: true })
  else res.json(stored.inserted ? { ok: true } : { ok: true, duplicate: true })
})

/**
 * Submit the session. Stores final content, detection score, marks submitted_at.
 *   POST /api/sessions/:id/submit  body: { content, plainText, detection? }
 */
router.post('/:id/submit', requireUser, attemptControlLimiter, async (req, res) => {
  const sid = String(req.params.id)
  const { content, plainText, detection, disclosure } = (req.body ?? {}) as {
    content?: unknown
    plainText?: string
    detection?: { score?: number; payload?: unknown }
    disclosure?: unknown
  }
  // An EMPTY plainText is a valid submission (a student who wrote nothing and
  // pressed Submit is done, and must be sealed now rather than sit open until
  // the sweeper); a missing one is a malformed request.
  if (!content || typeof plainText !== 'string') {
    res.status(400).json({ error: 'content and plainText required' })
    return
  }
  // detection_score is a real; the two payloads are jsonb objects. Anything
  // else used to reach PostgreSQL and fail the submit with a 500.
  const isRecord = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v)
  if (detection != null && !isRecord(detection)) {
    res.status(400).json({ error: 'detection must be an object when provided' })
    return
  }
  const score = detection?.score ?? null
  if (score !== null && (typeof score !== 'number' || !Number.isFinite(score))) {
    res.status(400).json({ error: 'detection.score must be a finite number when provided' })
    return
  }
  if (detection?.payload != null && !isRecord(detection.payload)) {
    res.status(400).json({ error: 'detection.payload must be an object when provided' })
    return
  }
  if (disclosure != null && !isRecord(disclosure)) {
    res.status(400).json({ error: 'disclosure must be an object when provided' })
    return
  }
  // A document that holds a NUL (pasted from some PDF viewers) must still be
  // submittable: replace it exactly as the recorded steps and snapshots did,
  // so the sealed answer and the server's replay of it agree.
  storableJson(content)
  const sealedText = storableText(plainText)
  // The body limit here is 16 MiB (server/index.ts), twice what it was, so a
  // document holding an image the browser could not downscale can still be
  // submitted. It is sealed whole: the submission is the graded answer and one
  // row per attempt, unlike the event log. If its recorded events had such an
  // image replaced by a placeholder, the texts still agree, so the replay
  // comparison is unaffected.
  try {
    parseDocument(content)
  } catch {
    res.status(400).json({ error: 'content must be a valid document with string or null link/image attributes' })
    return
  }
  // Validation does not replace the submitted JSON: preserve the exact valid
  // answer supplied by the student, rather than normalizing a sealed record
  // (the only rewrite is the unstorable-character replacement above).
  // Seal + record the submission ATOMICALLY under a row lock. A double-click or
  // two concurrent submits previously both passed the "already submitted?" check
  // and both inserted → a unique violation surfaced as a raw 500. The
  // SELECT … FOR UPDATE serializes submits on this session: the first wins and
  // seals it; the loser then sees submittedAt set and gets a clean 409.
  type SubmitOutcome =
    | { kind: 'ok'; submission: typeof schema.submissions.$inferSelect; session: typeof schema.sessions.$inferSelect }
    | { kind: 'error'; status: number; body: Record<string, unknown> }
  let outcome: SubmitOutcome
  try {
    outcome = await db.transaction(async (tx): Promise<SubmitOutcome> => {
      const locked = (
        await tx
          .select()
          .from(schema.sessions)
          .where(and(eq(schema.sessions.id, sid), eq(schema.sessions.userId, req.user!.id)))
          .for('update')
          .limit(1)
      )[0]
      if (!locked) return { kind: 'error', status: 404, body: { error: 'session not found' } }
      if (locked.submittedAt) {
        return {
          kind: 'error',
          status: 409,
          body: {
            error: 'this attempt was already submitted — start a new attempt to submit again.',
            code: 'session_locked',
          },
        }
      }
      if (locked.assignmentId) {
        const a = (
          await tx
            .select()
            .from(schema.assignments)
            .where(eq(schema.assignments.id, locked.assignmentId))
            .limit(1)
        )[0]
        // Read after the session's lock, so a setup that committed meanwhile is seen.
        if (a?.mode === 'code') return { kind: 'error', status: 403, body: CODE_ASSIGNMENT }
        // Timed attempts: allow the submit that the deadline itself triggers
        // (auto-submit at zero plus network time) via the short grace.
        const dl = deadlineBlock(locked.deadlineAt, 'grace')
        if (dl) {
          return { kind: 'error', status: dl.status, body: dl.body }
        }
        // 'grace': a student who clicks Submit moments after the bell must
        // not lose their work. This cannot reopen the window — session
        // CREATION is strict, so any session reaching this code existed
        // before lock.
        if (a) {
          const block = assignmentWriteBlock(a, 'grace')
          if (block) {
            return {
              kind: 'error',
              status: block.status,
              body:
                block.body.code === 'assignment_closed'
                  ? {
                      error: 'this assignment closed and no longer accepts submissions.',
                      code: 'assignment_closed',
                    }
                  : block.body,
            }
          }
        }
      }
      const [submission] = await tx
        .insert(schema.submissions)
        .values({
          sessionId: sid,
          content: content as object,
          plainText: sealedText,
          detectionScore: score,
          detectionPayload: (storableJson(detection?.payload) as object | undefined) ?? null,
          disclosure: (storableJson(disclosure) as object | undefined) ?? null,
        })
        .returning()
      await tx
        .update(schema.sessions)
        .set({ submittedAt: new Date(), lastSeenAt: new Date() })
        .where(eq(schema.sessions.id, sid))
      return { kind: 'ok', submission, session: locked }
    })
  } catch (err) {
    log.error('submit_failed', { sid: String(req.params.id), err })
    res.status(500).json({ error: 'submission failed — please try again' })
    return
  }
  if (outcome.kind === 'error') {
    res.status(outcome.status).json(outcome.body)
    return
  }
  const { submission, session: submittedSession } = outcome

  // The submission is committed; reply now. The aggregates (session metrics +
  // the per-category replay) are computed in the background queue — a whole
  // class submitting inside the same thirty seconds must not turn into 80
  // synchronous provenance replays ahead of the response. Instructor views
  // lazily rebuild any row that is still missing when they open.
  enqueueMetrics({
    sessionId: sid,
    assignmentId: submittedSession.assignmentId ?? null,
    userId: submittedSession.userId,
    submitted: new Date(),
  })

  log.info('submit', { sid: String(req.params.id), submissionId: (submission as { id?: string } | null)?.id })
  res.json({ submission, metricsReady: false, metricsQueued: true })
})

/**
 * Get (or create) THIS user's working session for an assignment — so a student
 * resumes the same instance each time they launch the assignment from Canvas.
 *   POST /api/sessions/assignment/:assignmentId
 */
router.post('/assignment/:assignmentId', requireUser, attemptControlLimiter, guestCapacityGuard, async (req, res) => {
  const aid = String(req.params.assignmentId)
  const outcome = await db.transaction(async (tx) => {
    const [a] = await tx.select().from(schema.assignments)
      .where(eq(schema.assignments.id, aid)).for('update').limit(1)
    if (!a) { res.status(404).json({ error: 'assignment not found' }); return null }
    if (a.mode === 'code') {
      res.status(403).json({ error: 'This is a coding assignment. Open it from your course or its link.', code: 'code_assignment' })
      return null
    }
    if (a.mode === 'quiz' || a.entryToken) {
      res.status(403).json({ error: 'Start or resume this quiz through its quiz link.', code: 'quiz_start_required' })
      return null
    }
    const block = assignmentWriteBlock(a, 'strict')
    if (block) { res.status(block.status).json(block.body); return null }
    const [existing] = await tx.select().from(schema.sessions).where(and(
      eq(schema.sessions.userId, req.user!.id), eq(schema.sessions.assignmentId, aid), isNull(schema.sessions.submittedAt),
    )).orderBy(desc(schema.sessions.lastSeenAt)).limit(1)
    // A course row the Canvas assignment moved away from (isDetachedCourseRow):
    // a draft already in it continues; nothing new starts there.
    if (!existing && isDetachedCourseRow(a)) { res.status(403).json(DETACHED); return null }
    // A draft in progress always resumes; only a new attempt is checked.
    if (!existing && await refuseNewAttempt(tx, a, req.user!, res)) return null
    // Reopening a draft counts as having it open: the deletion guard
    // (lib/dataDeletion.ts) reads lastSeenAt, and the editor's first
    // snapshot heartbeat is still ~30 s away.
    if (existing) await tx.update(schema.sessions).set({ lastSeenAt: new Date() }).where(eq(schema.sessions.id, existing.id))
    const session = existing ?? (await tx.insert(schema.sessions).values({
      userId: req.user!.id, assignmentId: aid, title: a.title, deadlineAt: deadlineFor(a),
      aiCondition: askAiSetting(a.aiEnabled, a.aiLevel),
      ...await noticeColumnsForNewSession(tx, req.user!, { blind: false }),
    }).returning())[0]
    const [attempts] = await tx.select({ n: count() }).from(schema.sessions).where(and(
      eq(schema.sessions.userId, req.user!.id), eq(schema.sessions.assignmentId, aid),
    ))
    return { session, created: !existing, attempt: attempts.n }
  })
  if (outcome) res.json({ ...outcome, serverNow: Date.now() })
})


/**
 * The exact stored submission for a sealed session; otherwise the CURRENT
 * document replayed from events. A client that lost its local copy
 * (cleared storage) must rebuild from THIS, not from a fresh template: any
 * other starting point desynchronizes every subsequent step's positions from
 * the server-side replay and silently corrupts the record.
 *   GET /api/sessions/:id/doc   (owner only)
 */
router.get('/:id/doc', requireUser, replayLimiter, async (req, res) => {
  const sid = String(req.params.id)
  // Read seal state and its record in one database snapshot. Never normalize
  // or replay over a stored answer, including an intentionally empty one.
  const readRecord = async () => (await db
    .select({
      submittedAt: schema.sessions.submittedAt,
      submissionId: schema.submissions.id,
      content: schema.submissions.content,
      plainText: schema.submissions.plainText,
    })
    .from(schema.sessions)
    .leftJoin(schema.submissions, eq(schema.submissions.sessionId, schema.sessions.id))
    .where(and(eq(schema.sessions.id, sid), eq(schema.sessions.userId, req.user!.id)))
    .limit(1))[0]
  const respondIfSealedOrMissing = (record: Awaited<ReturnType<typeof readRecord>> | undefined): boolean => {
    if (!record) {
      res.status(404).json({ error: 'session not found' })
      return true
    }
    if (record.submissionId) {
      res.json({ content: record.content, plainText: record.plainText })
      return true
    }
    if (record.submittedAt) {
      res.status(503).json({ error: 'The sealed submission record is missing. Please contact your instructor.', code: 'sealed_submission_missing' })
      return true
    }
    return false
  }
  if (respondIfSealedOrMissing(await readRecord())) return
  // Replay on the heavy worker like the sweeper and the metrics job do — a
  // handful of students resuming without a local backup after a Wi-Fi blip
  // must not run full replays on the loop that is ingesting everyone else.
  let doc: { content: object; plainText: string; stepsSkipped?: number }
  try {
    doc = await runHeavy<typeof doc>('buildDoc', { sessionId: sid })
  } catch (err) {
    if (respondIfSealedOrMissing(await readRecord())) return
    throw err
  }
  // A manual submission may commit while the worker is replaying. Prefer that
  // immutable answer even when it differs from (or outlives) the replay.
  if (respondIfSealedOrMissing(await readRecord())) return
  if (doc.stepsSkipped) {
    log.warn('resume_doc_steps_skipped', { sid, n: doc.stepsSkipped })
    res.status(503).json({ error: 'The recorded document needs recovery. Please retain your local copy and contact your instructor.', code: 'replay_incomplete' })
    return
  }
  res.json({ content: doc.content, plainText: doc.plainText })
})

/**
 * Download the final document — the pilot's hand-off artifact. The student
 * downloads their answer and uploads it to the Canvas assignment, so the
 * professor grades through Canvas and this tool never touches the LMS.
 * Works after submit (the sealed submission) or before (current replayed
 * state), owner-only.
 *   GET /api/sessions/:id/export?format=docx|txt
 */
router.get('/:id/export', requireUser, replayLimiter, async (req, res) => {
  const sid = String(req.params.id)
  const rows = await db
    .select({ session: schema.sessions, user: schema.users, assignment: schema.assignments })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.sessions.userId, schema.users.id))
    .leftJoin(schema.assignments, eq(schema.sessions.assignmentId, schema.assignments.id))
    .where(and(eq(schema.sessions.id, sid), eq(schema.sessions.userId, req.user!.id)))
    .limit(1)
  if (!rows[0]) {
    res.status(404).json({ error: 'session not found' })
    return
  }
  const { session, user, assignment } = rows[0]
  // Quiz sessions carry the student's NAME as their title (that's what the
  // instructor list shows) — the document header wants the QUIZ title, or the
  // header reads "Jane Doe / Jane Doe".
  const docTitle = assignment?.title ?? session.title

  // Prefer the sealed submission; fall back to a server-side replay of the
  // events so "download before submitting" also works.
  let plainText: string | null = null
  const sub = (
    await db
      .select({ plainText: schema.submissions.plainText })
      .from(schema.submissions)
      .where(eq(schema.submissions.sessionId, sid))
      .limit(1)
  )[0]
  if (sub) plainText = sub.plainText
  // A sealed empty answer is still the student's exact submitted answer.
  if (!sub) {
    const doc = await runHeavy<{ plainText: string; stepsSkipped?: number }>('buildDoc', { sessionId: sid })
    if (doc.stepsSkipped) {
      log.warn('export_doc_steps_skipped', { sid, n: doc.stepsSkipped })
      res.status(503).json({ error: 'The recorded document needs recovery. Please retain your local copy and contact your instructor.', code: 'replay_incomplete' })
      return
    }
    plainText = doc.plainText
  }

  const safeName = (user.name || 'student').replace(/[^\w\s.-]/g, '').trim().replace(/\s+/g, '_') || 'student'
  const format = String(req.query.format ?? 'docx')
  if (format === 'txt') {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}_answers.txt"`)
    res.send(`${user.name}\n${docTitle}\n\n${plainText}`)
    return
  }
  const { renderDocx } = await import('../lib/exportDoc')
  const buf = await renderDocx({ studentName: user.name, title: docTitle, plainText: plainText ?? '' })
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}_answers.docx"`)
  res.send(buf)
})

export default router

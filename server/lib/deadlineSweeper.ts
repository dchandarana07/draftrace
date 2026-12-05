/**
 * Auto-seal for timed attempts. In a 15-minute in-class quiz some students
 * WILL close the laptop at the bell without pressing Submit — in a one-shot
 * pilot that must not mean their session is lost. Once a session's deadline
 * (plus the write grace) has passed, this sweep builds the final document
 * from the recorded events — the same authoritative replay the instructor
 * views use — and seals the session as an automatic submission.
 *
 * The submission row is marked autoSubmitted so deliberate submissions stay
 * distinguishable in the data.
 *
 * A replay that SKIPPED steps is not sealed straight away (a late drain or a
 * repair may complete it). It is retried with backoff, and after
 * INCOMPLETE_ATTEMPTS_BEFORE_SEAL incomplete replays the sweeper seals what
 * the replay produced with replay_mismatch = true. Nothing is deleted: every
 * recorded event and snapshot stays, so the document can be rebuilt by hand.
 * The alternative, retrying forever, left the student with no submission and
 * the instructor looking at "in progress" indefinitely.
 *
 * What "complete" can and cannot mean here: stepsSkipped counts steps that
 * FAILED to apply (malformed, or out of range). A step recorded against a
 * different document state can still apply cleanly at a shifted position;
 * that silent divergence is not counted, and an auto-seal has no submitted
 * text to compare against (a manual submit does: replay_mismatch). So
 * replay_mismatch = null on an auto-seal means "no step failed", not "proven
 * identical to the student's screen".
 */
import { and, asc, eq, gt, isNull, isNotNull, lt, notInArray, sql } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { DEADLINE_INGEST_GRACE_MS } from './assignmentGate'
import { enqueueMetrics, repairMissingMetrics } from './metricsQueue'
import { runHeavy } from './heavy'
import { log } from './log'
import { DeadlineSweepSchedule, type SweepResult } from './deadlineSweepSchedule'

const SWEEP_INTERVAL_MS = 30_000

/** How many snapshots the session holds and the newest one's ts: read once
 *  before the replay and again under the row lock (see sealOne). */
async function snapshotMark(q: Pick<typeof db, 'select'>, sessionId: string): Promise<string> {
  const [row] = await q
    .select({ n: sql<number>`count(*)::int`, ts: sql<number>`coalesce(max(${schema.snapshots.ts}), 0)::bigint` })
    .from(schema.snapshots)
    .where(eq(schema.snapshots.sessionId, sessionId))
  return `${Number(row?.n ?? 0)}:${Number(row?.ts ?? 0)}`
}

async function sealOne(sessionId: string, sealIncomplete: boolean): Promise<SweepResult> {
  // The replay is the expensive part — do it before taking the row lock so a
  // student's concurrent manual submit is never blocked behind it. The shared
  // buildSessionDoc includes the zero-event snapshot fallback, so a student
  // who opened the quiz and typed nothing still seals with their template
  // document rather than an empty one.
  let finalDoc: { content: object; plainText: string; eventCount: number; maxEventId: number; stepsSkipped?: number }
  // Snapshots are part of what the replay read (its base, and the whole
  // answer of a zero-event attempt). The worker does not report which it
  // saw, so take a mark BEFORE the replay and compare it under the lock: a
  // snapshot that landed in between makes this pass 'raced' (conservative:
  // one that landed just before the replay read is also a race, and the
  // next pass seals).
  let snapshotsBefore: string
  try {
    snapshotsBefore = await snapshotMark(db, sessionId)
  } catch (err) {
    log.error('sweeper_replay_failed', { sid: sessionId, err })
    return 'failed'
  }
  try {
    // The seal replay runs on the heavy worker (a class may still be typing
    // while earlier attempts seal); worker errors leave the attempt for a later pass.
    // The replay reports what it SAW (count and max id); both are re-checked
    // under the row lock below — max alone cannot see a lower id that
    // committed after the replay read (sequence values are assigned before
    // commit), count can.
    finalDoc = await runHeavy<{ content: object; plainText: string; eventCount: number; maxEventId: number; stepsSkipped?: number }>('buildDoc', { sessionId })
    // A lossy replay is evidence for review, never an authoritative answer.
    // Leave the attempt unsealed and retry with backoff (including after
    // repair) until the schedule says its retries are used up.
    if (finalDoc.stepsSkipped && !sealIncomplete) {
      log.warn('seal_replay_incomplete', { sid: sessionId, n: finalDoc.stepsSkipped })
      return 'incomplete'
    }
  } catch (err) {
    log.error('sweeper_replay_failed', { sid: sessionId, err })
    return 'failed'
  }

  try {
    const outcome = await db.transaction(async (tx) => {
      const locked = (
        await tx
          .select()
          .from(schema.sessions)
          .where(eq(schema.sessions.id, sessionId))
          .for('update')
          .limit(1)
      )[0]
      // A manual submit can land between the sweep query and this lock —
      // that's the good outcome, not an error.
      if (!locked || locked.submittedAt) return 'raced' as const
      // A session opened before its assignment was set up as code (routes/code.ts setup keeps
      // it) is never sealed: nothing is written to it. Read under the lock, so a setup that
      // committed after the sweep's query is seen.
      if (locked.assignmentId && (await tx.select({ mode: schema.assignments.mode }).from(schema.assignments)
        .where(eq(schema.assignments.id, locked.assignmentId)).limit(1))[0]?.mode === 'code') return 'raced' as const
      // An in-grace event flush can land between the replay above and this
      // lock; sealing now would silently omit it from the final document.
      // Back off — the next sweep replays with the new events included.
      const latest = (
        await tx
          .select({ id: sql<number>`coalesce(max(${schema.events.id}), 0)::bigint`, n: sql<number>`count(*)::int` })
          .from(schema.events)
          .where(eq(schema.events.sessionId, sessionId))
      )[0]
      if (Number(latest.id) !== finalDoc.maxEventId || Number(latest.n) !== finalDoc.eventCount) return 'raced' as const
      if (await snapshotMark(tx, sessionId) !== snapshotsBefore) return 'raced' as const
      await tx.insert(schema.submissions).values({
        sessionId,
        content: finalDoc.content,
        plainText: finalDoc.plainText,
        disclosure: null,
        autoSubmitted: true,
        // Retries used up: seal the replay's best effort and say so. Null
        // (not false) for a complete replay: an auto-seal IS the replay.
        replayMismatch: finalDoc.stepsSkipped ? true : null,
      })
      await tx
        .update(schema.sessions)
        .set({ submittedAt: new Date(), lastSeenAt: new Date() })
        .where(eq(schema.sessions.id, sessionId))
      return 'sealed' as const
    })
    if (outcome === 'raced') return 'raced'
    // error level on purpose: a human should look at this record.
    if (finalDoc.stepsSkipped) log.error('seal_forced_incomplete', { sid: sessionId, n: finalDoc.stepsSkipped })
  } catch (err) {
    log.error('sweeper_seal_failed', { sid: sessionId, err })
    return 'failed'
  }

  // Aggregates through the same bounded background queue as manual submits
  // — the sweep seals dozens of sessions in one pass at the bell, and each
  // replay must not hold up the next seal.
  const session = (
    await db.select().from(schema.sessions).where(eq(schema.sessions.id, sessionId)).limit(1)
  )[0]
  enqueueMetrics({
    sessionId,
    assignmentId: session?.assignmentId ?? null,
    userId: session?.userId ?? null,
    submitted: new Date(),
  })
  return 'sealed'
}

const raceCounts = new Map<string, number>()
const schedule = new DeadlineSweepSchedule()

export async function sweep() {
  // Ingest grace + 15s: late drains of pre-deadline work (lid closed at the
  // bell) must land BEFORE the record seals. The client's own auto-submit
  // happens at deadline+0 — the sweeper is the backstop, not the primary path.
  const cutoff = new Date(Date.now() - DEADLINE_INGEST_GRACE_MS - 15_000)
  const blocked = schedule.blocked(Date.now())
  const due = await db
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(
      and(
        isNotNull(schema.sessions.deadlineAt),
        isNull(schema.sessions.submittedAt),
        lt(schema.sessions.deadlineAt, cutoff),
        // Not a session kept on a coding assignment (see sealOne).
        sql`not exists (select 1 from ${schema.assignments} where ${schema.assignments.id} = ${schema.sessions.assignmentId} and ${schema.assignments.mode} = 'code')`,
        schedule.cursor ? gt(schema.sessions.id, schedule.cursor) : undefined,
        blocked.length ? notInArray(schema.sessions.id, blocked) : undefined,
      ),
    )
    .orderBy(asc(schema.sessions.id))
    .limit(50)
  if (!due.length) schedule.cursor = null
  for (const row of due) {
    let result: SweepResult
    try { result = await sealOne(row.id, schedule.sealIncomplete(row.id)) } catch (err) {
      log.error('sweeper_session_failed', { sid: row.id, err })
      result = 'failed'
    }
    schedule.finish(row.id, result, Date.now())
    if (result === 'raced') {
      // Races are expected occasionally; a session racing EVERY sweep is a bug
      // — surface it instead of failing silently forever.
      const n = (raceCounts.get(row.id) ?? 0) + 1
      raceCounts.set(row.id, n)
      if (n >= 3) log.warn('sweeper_raced_repeatedly', { sid: row.id, sweeps: n })
    } else {
      raceCounts.delete(row.id)
      log.info('sweeper_session', { sid: row.id, result })
    }
  }
}

let timer: ReturnType<typeof setInterval> | null = null
let sweeping = false

/** Start the periodic sweep. Idempotent; call once at server boot. */
export function startDeadlineSweeper() {
  if (timer) return
  let passes = 0
  timer = setInterval(() => {
    // Never two passes at once: at the bell a pass can take longer than the
    // interval, and a second pass would re-queue the same replays.
    if (!sweeping) {
      sweeping = true
      sweep().catch((err) => log.error('sweeper_pass_failed', { err })).finally(() => { sweeping = false })
    }
    // Every ~5 minutes: re-queue any sealed session whose metrics never
    // materialised (a restart mid-queue, a failed job).
    if (++passes % 10 === 0) repairMissingMetrics().catch((err) => log.error('metrics_repair_failed', { err }))
  }, SWEEP_INTERVAL_MS)
  // Node must not stay alive just for the sweeper.
  timer.unref?.()
  log.info('sweeper_armed', { everyMs: 30_000 })
}

/** Stop the periodic sweep (graceful shutdown). */
export function stopDeadlineSweeper() {
  if (timer) clearInterval(timer)
  timer = null
}

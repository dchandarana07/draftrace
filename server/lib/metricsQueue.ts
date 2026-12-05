/**
 * Post-submit metrics, off the request path. Submitting a session used to
 * compute session metrics AND replay the whole event history for the
 * category aggregates before replying — fine for one student, but a timed
 * quiz ends with the whole class pressing Submit inside the same thirty
 * seconds, which put ~80 full provenance replays on one Node event loop while
 * the last event batches were still trying to land. The submission itself is
 * committed before the response; the aggregates are a cache, so they wait
 * their turn here.
 *
 * In-memory, concurrency 2, deduped per session, capped. NOT durable across a
 * restart by itself — durability comes from repairMissingMetrics(), which
 * re-queues every sealed session that has no metrics row (run at boot and by
 * the sweeper), so a crash mid-queue costs a delay, never a hole.
 *
 * The same repair pass also refreshes category rows written by an older
 * provenance engine (engine_version < CATEGORY_METRICS_VERSION), at low
 * priority, so stored history and Versus numbers converge on what the live
 * report shows after an engine fix.
 *
 * The job also records replay_mismatch on the submission: whether the text
 * the student's browser submitted agrees with the text the server replays
 * from the keystroke record. A browser is not a trusted witness; this is the
 * cheapest integrity signal we have, computed once, off the hot path.
 */
import { sql } from 'drizzle-orm'
import { db } from '../db/client'
import { CATEGORY_ORDER } from '../../src/lib/categories'
import { CATEGORY_METRICS_VERSION } from './categoryMetrics'
import { runHeavy } from './heavy'
import { log } from './log'

export type MetricsJob = {
  sessionId: string
  assignmentId: string | null
  userId: string | null
  submitted?: Date | null
  /** Rewrite only the category rows (a stale-engine refresh). */
  categoriesOnly?: boolean
}

const CONCURRENCY = 2
const MAX_QUEUED = 10_000
const MAX_REPAIR_ATTEMPTS = 3
/** repair attempts per session this process lifetime — a persistently failing
 *  session is logged as degraded, not replayed every five minutes forever. */
const repairAttempts = new Map<string, number>()
const queue: MetricsJob[] = []
/** Low priority: sessions whose category rows are complete but were written by
 *  an older engine (engine_version < CATEGORY_METRICS_VERSION). Taken only when
 *  `queue` is empty, one at a time, so a deploy's backlog of old sessions never
 *  delays the metrics of a class that is submitting now. */
const background: MetricsJob[] = []
const queued = new Set<string>()
/** Stale sessions found per repair pass (most recently submitted first). */
const STALE_PER_PASS = 100
/** Recompute attempts per stale session this process lifetime. A session whose
 *  replay is incomplete keeps its old rows (never replaced by a partial replay)
 *  and is left alone after this many tries; it is counted in `staleUnrefreshed`,
 *  not in `degraded`, because its outputs exist, only from an older engine. */
const MAX_STALE_ATTEMPTS = 3
const staleAttempts = new Map<string, number>()
let active = 0
let activeBackground = 0
let stopped = false
let dropped = 0
let reportedDegraded = 0
let reportedStaleUnrefreshed = 0

async function runOne(job: MetricsJob) {
  const t0 = Date.now()
  // Preferred path: the heavy worker thread (own CPU, own pool).
  const off = await runHeavy<{ errors: string[]; mismatch: boolean | null; stepsSkipped?: number }>('metrics', {
    // Belt and braces: a caller that hands us a timestamp STRING (a raw-SQL
    // row) must not take the queue down — this runs unattended during a class.
    sessionId: job.sessionId, assignmentId: job.assignmentId, userId: job.userId, submitted: new Date(job.submitted ?? Date.now()).toISOString(),
    ...(job.categoriesOnly ? { categoriesOnly: true } : {}),
  })
  // `failed` is the worker's own "<stage>: <error class> <code>" label. It was
  // logged under `err`, which the logger reduces to an error class, so every
  // line read {"name":"Error"} and the failing stage was lost.
  for (const e of off.errors) log.error('metrics_failed', { sid: job.sessionId, failed: e })
  if (off.mismatch) log.warn('replay_mismatch', { sid: job.sessionId })
  if (off.stepsSkipped) log.warn('replay_steps_skipped', { sid: job.sessionId, n: off.stepsSkipped })
  if (!off.errors.length && !off.mismatch) repairAttempts.delete(job.sessionId)
  if (!off.errors.length) staleAttempts.delete(job.sessionId)
  const ms = Date.now() - t0
  if (ms > 5000) log.warn('metrics_slow', { sid: job.sessionId, ms, where: 'worker' })
  log.info('metrics_done', { sid: job.sessionId, ms, where: 'worker', mismatch: off.mismatch })
}

function pump() {
  while (!stopped && active < CONCURRENCY) {
    const low = queue.length === 0
    if (low && (background.length === 0 || activeBackground > 0)) break
    const job = low ? background.shift()! : queue.shift()!
    active += 1
    if (low) activeBackground += 1
    runOne(job).catch((err) => log.error('metrics_job_failed', { sid: job.sessionId, err })).finally(() => {
      queued.delete(job.sessionId)
      active -= 1
      if (low) activeBackground -= 1
      pump()
    })
  }
}

/** Schedule the aggregates for a just-sealed session. Returns immediately. */
export function enqueueMetrics(job: MetricsJob) {
  if (stopped || queued.has(job.sessionId)) return false
  if (queue.length >= MAX_QUEUED) {
    // Not silently: repairMissingMetrics() picks these up later.
    dropped += 1
    if (dropped % 100 === 1) log.error('metrics_queue_full', { max: MAX_QUEUED, dropped }) // `— repair will re-queue`)
    return false
  }
  queued.add(job.sessionId)
  queue.push(job)
  pump()
  return true
}

/** Stale sessions out of attempts (and not still running their last one). */
function staleUnrefreshedCount() {
  let n = 0
  for (const [id, tries] of staleAttempts) if (tries >= MAX_STALE_ATTEMPTS && !queued.has(id)) n += 1
  return n
}

function enqueueStale(job: MetricsJob) {
  if (stopped || queued.has(job.sessionId)) return false
  queued.add(job.sessionId)
  background.push(job)
  pump()
  return true
}

/** Re-queue every sealed session whose job outputs are incomplete — the
 *  durability of this queue. A job has THREE outputs (session metrics,
 *  category metrics, replay comparison on manual submissions) and a crash or
 *  failure after the first must not leave the others missing forever. Each
 *  session gets MAX_REPAIR_ATTEMPTS per process lifetime; beyond that it is
 *  logged as degraded and left for a human. */
export async function repairMissingMetrics(): Promise<number> {
  const rows = await db.execute<{
    id: string
    assignment_id: string | null
    user_id: string | null
    submitted_at: Date | null
  }>(sql`
    select s.id, s.assignment_id, s.user_id, s.submitted_at
    from sessions s
    where s.submitted_at is not null
      and (
        not exists (select 1 from session_metrics sm where sm.session_id = s.id)
        or (select count(*) from session_category_metrics cm where cm.session_id = s.id
          and cm.category in (${sql.join(CATEGORY_ORDER.map((c) => sql`${c}`), sql`, `)})) < ${CATEGORY_ORDER.length}
        or exists (select 1 from submissions sub where sub.session_id = s.id and not sub.auto_submitted and sub.replay_mismatch is null)
        -- Re-check sessions already FLAGGED as mismatched. The comparison is
        -- cheap, off the request path, and bounded by MAX_REPAIR_ATTEMPTS —
        -- and a flag left standing after the serializer fix (2026-08-31: the
        -- trial's two "mismatches" were a hardBreak serialization artifact,
        -- not a replay failure) would accuse a student of nothing, loudly.
        or exists (select 1 from submissions sub where sub.session_id = s.id and not sub.auto_submitted and sub.replay_mismatch)
      )
    limit ${MAX_QUEUED}`)
  let added = 0
  let degraded = 0
  for (const r of rows.rows) {
    if (queued.has(r.id)) continue
    const n = (repairAttempts.get(r.id) ?? 0) + 1
    if (n > MAX_REPAIR_ATTEMPTS) { repairAttempts.set(r.id, MAX_REPAIR_ATTEMPTS + 1); degraded += 1; continue }
    // `db.execute` hands back the raw driver row, where a timestamptz is a
    // STRING — not the Date the typing claims. Passing it straight through
    // threw `toISOString is not a function` in runOne and killed the repair
    // pass (seen on prod 2026-09-01). Normalize here.
    const submitted = r.submitted_at ? new Date(r.submitted_at) : null
    if (enqueueMetrics({ sessionId: r.id, assignmentId: r.assignment_id, userId: r.user_id, submitted })) {
      repairAttempts.set(r.id, n)
      added += 1
    }
  }
  if (added) log.info('metrics_repair_queued', { sessions: added })
  // Once per rise, not once per pass: a session that can never complete (for
  // example one sealed from an incomplete replay) would otherwise repeat this
  // error-level line every five minutes for the life of the process.
  if (degraded > reportedDegraded) log.error('metrics_degraded', { sessions: degraded, attempts: MAX_REPAIR_ATTEMPTS })
  reportedDegraded = degraded
  const stale = await requeueStaleCategories(new Set(rows.rows.map((r) => r.id)))
  return added + stale
}

/** Complete category rows written by an older engine disagree with the live
 *  report (which always runs the current engine) and with newer rows in a
 *  student's history. Recompute them in the background, newest first. A new
 *  batch is looked up only once the previous one has drained. */
async function requeueStaleCategories(seen: Set<string>): Promise<number> {
  if (stopped || background.length > 0 || activeBackground > 0) return 0
  const skip = [
    ...[...staleAttempts].filter(([, n]) => n >= MAX_STALE_ATTEMPTS).map(([id]) => id),
    ...[...repairAttempts].filter(([, n]) => n > MAX_REPAIR_ATTEMPTS).map(([id]) => id),
  ]
  const rows = await db.execute<{
    id: string
    assignment_id: string | null
    user_id: string | null
    submitted_at: Date | null
  }>(sql`
    select s.id, s.assignment_id, s.user_id, s.submitted_at
    from sessions s
    where s.submitted_at is not null
      and exists (select 1 from session_category_metrics cm where cm.session_id = s.id
        and cm.category in (${sql.join(CATEGORY_ORDER.map((c) => sql`${c}`), sql`, `)})
        and cm.engine_version < ${CATEGORY_METRICS_VERSION})
      ${skip.length ? sql`and s.id not in (${sql.join(skip.map((id) => sql`${id}`), sql`, `)})` : sql``}
    order by s.submitted_at desc
    limit ${STALE_PER_PASS}`)
  let added = 0
  for (const r of rows.rows) {
    if (seen.has(r.id) || queued.has(r.id)) continue
    const submitted = r.submitted_at ? new Date(r.submitted_at) : null
    if (enqueueStale({ sessionId: r.id, assignmentId: r.assignment_id, userId: r.user_id, submitted, categoriesOnly: true })) {
      staleAttempts.set(r.id, (staleAttempts.get(r.id) ?? 0) + 1)
      added += 1
    }
  }
  if (added) log.info('metrics_stale_queued', { sessions: added, version: CATEGORY_METRICS_VERSION })
  const unrefreshed = staleUnrefreshedCount()
  if (unrefreshed > reportedStaleUnrefreshed) log.warn('metrics_stale_unrefreshed', { sessions: unrefreshed, attempts: MAX_STALE_ATTEMPTS })
  reportedStaleUnrefreshed = unrefreshed
  return added
}

/** Observability: how much is waiting / running (surfaced by /api/readiness). */
export function metricsQueueDepth() {
  const degraded = [...repairAttempts.values()].filter((n) => n > MAX_REPAIR_ATTEMPTS).length
  const staleUnrefreshed = staleUnrefreshedCount()
  return { queued: queue.length, active, dropped, degraded, stale: background.length, staleUnrefreshed }
}

/** Graceful shutdown: stop starting new jobs (running ones finish). */
export function stopMetricsQueue() {
  stopped = true
}


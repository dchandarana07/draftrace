/**
 * The HEAVY thread. Every provenance replay the server performs on its own
 * initiative — post-submit metrics, the replay-vs-submission comparison, the
 * sweeper's seal document — runs here, on a worker thread with its own
 * database pool, so a 100-student ingest burst never shares its event loop
 * with a CPU-bound replay. (Measured before this existed: metrics jobs of
 * 4–15 s wall time and an event-loop lag p99 of 3.4 s while a class was
 * still typing; ingest p99 went from 35 ms to seconds.)
 *
 * One job at a time, in FIFO order so repeated recovery requests cannot
 * starve background metrics. Queued cancellation is acknowledged explicitly.
 * A metrics job replays the session ONCE and feeds that replay to the
 * category aggregates and the submission comparison.
 *
 * Protocol: parentPort messages { id, kind, payload } → { id, ok, result | error }.
 */
import 'dotenv/config'
import { parentPort } from 'node:worker_threads'
import { upsertSessionMetrics } from './cohort'
import { upsertCategoryMetrics } from './categoryMetrics'
import { buildSessionDoc } from './exportDoc'
import { db, schema } from '../db/client'
import { eq } from 'drizzle-orm'
import { errorMetadata } from './log'

type Msg = { id: number; kind: 'metrics' | 'sessionMetrics' | 'buildDoc'; payload: Record<string, unknown> }
const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
/** A stage label plus the allowlisted error class and code. Never the message:
 *  a database error's message embeds the query parameters (student text). */
const failure = (stage: string, err: unknown) => {
  const { name, code } = errorMetadata(err)
  return `${stage}: ${name}${code ? ` ${code}` : ''}`
}

async function metrics(job: { sessionId: string; assignmentId: string | null; userId: string | null; submitted?: string | null; categoriesOnly?: boolean }) {
  const errors: string[] = []
  // categoriesOnly: a background refresh of category rows written by an older
  // engine (metricsQueue requeueStaleCategories). It rewrites those rows only:
  // session_metrics are engine-independent, and a stored replay verdict is
  // never re-decided behind the instructor's back by a maintenance pass.
  if (!job.categoriesOnly) try {
    await upsertSessionMetrics({ sessionId: job.sessionId, assignmentId: job.assignmentId, userId: job.userId, submitted: job.submitted ? new Date(job.submitted) : null })
  } catch (err) { errors.push(failure('session_metrics', err)) }
  let replay: Awaited<ReturnType<typeof buildSessionDoc>> | null = null
  try {
    replay = await buildSessionDoc(job.sessionId)
  } catch (err) { errors.push(failure('replay', err)) }
  // An incomplete reconstruction is not authoritative provenance. Keep the
  // missing outputs visible to repair/degraded accounting; never mark an
  // incomplete replay as matching a locked answer.
  if (!replay || replay.stepsSkipped > 0) {
    errors.push('replay: incomplete reconstruction')
    return { errors, mismatch: null, stepsSkipped: replay?.stepsSkipped ?? 0 }
  }
  try {
    await upsertCategoryMetrics({ sessionId: job.sessionId, assignmentId: job.assignmentId, userId: job.userId, prov: replay?.prov ?? null })
  } catch (err) { errors.push(failure('category_metrics', err)) }
  let mismatch: boolean | null = null
  if (job.categoriesOnly) return { errors, mismatch, stepsSkipped: replay.stepsSkipped }
  const stepsSkipped = replay?.stepsSkipped ?? 0
  try {
    const sub = (
      await db
        .select({ id: schema.submissions.id, plainText: schema.submissions.plainText, auto: schema.submissions.autoSubmitted })
        .from(schema.submissions)
        .where(eq(schema.submissions.sessionId, job.sessionId))
        .limit(1)
    )[0]
    if (sub && !sub.auto && replay) {
      mismatch = norm(replay.plainText) !== norm(sub.plainText)
      await db.update(schema.submissions).set({ replayMismatch: mismatch }).where(eq(schema.submissions.id, sub.id))
    }
  } catch (err) { errors.push(failure('replay_comparison', err)) }
  return { errors, mismatch, stepsSkipped }
}

const queue: Msg[] = []
let busy = false
let currentId: number | null = null
async function pump() {
  if (busy) return
  busy = true
  try {
    while (queue.length) {
      const m = queue.shift()!
      currentId = m.id
      parentPort!.postMessage({ id: m.id, started: true })
      try {
        if (m.kind === 'metrics') {
          const result = await metrics(m.payload as never)
          parentPort!.postMessage({ id: m.id, ok: true, result })
        } else if (m.kind === 'sessionMetrics') {
          // The cohort view's lazy row for an attempt that has none yet: the
          // event scan and aggregate only, no replay. Errors reject the call.
          const p = m.payload as { sessionId: string; assignmentId: string | null; userId: string | null }
          await upsertSessionMetrics({ sessionId: p.sessionId, assignmentId: p.assignmentId, userId: p.userId, submitted: null })
          parentPort!.postMessage({ id: m.id, ok: true, result: { ok: true } })
        } else {
          const r = await buildSessionDoc(String(m.payload.sessionId))
          parentPort!.postMessage({ id: m.id, ok: true, result: { content: r.content, plainText: r.plainText, eventCount: r.eventCount, maxEventId: r.maxEventId, stepsSkipped: r.stepsSkipped } })
        }
      } catch (err) {
        parentPort!.postMessage({ id: m.id, ok: false, error: failure(m.kind, err) })
      } finally { currentId = null }
    }
  } finally { busy = false }
}
parentPort!.on('message', (m: Msg | { cancel: number }) => {
  if ('cancel' in m) {
    const i = queue.findIndex(job => job.id === m.cancel)
    if (i >= 0) queue.splice(i, 1)
    // Executing work cannot be removed; its normal completion (or the
    // parent's execution watchdog) releases the reservation instead.
    if (currentId !== m.cancel) parentPort!.postMessage({ id: m.cancel, cancelled: true })
    return
  }
  // FIFO prevents repeated resume requests from starving metrics indefinitely.
  queue.push(m)
  void pump()
})
parentPort!.postMessage({ id: 0, ok: true, result: 'ready' })

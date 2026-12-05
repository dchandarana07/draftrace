import { asc, eq, sql } from 'drizzle-orm'
import { db, schema } from '../db/client'
import {
  computeSessionMetrics,
  toSessionAggregate,
  type MetricsEvent,
  type SessionAggregate,
} from '../../src/lib/sessionMetrics'

/**
 * Server-side per-session aggregate (the session_metrics row behind the
 * instructor list columns and the class-comparison percentiles).
 *
 * It is computeSessionMetrics, the same function the instructor report runs in
 * the browser, projected onto the stored columns by toSessionAggregate. The
 * server keeps no metric arithmetic of its own, so the list and the report
 * cannot disagree (test/sessionAggregateParity.test.ts guards this).
 */
export type { SessionAggregate }

export function computeAggregate(events: readonly MetricsEvent[]): SessionAggregate {
  return toSessionAggregate(computeSessionMetrics(events))
}

/** Compute a session's metrics from its events and upsert the session_metrics row. */
export async function upsertSessionMetrics(opts: {
  sessionId: string
  assignmentId: string | null
  userId: string | null
  submitted?: Date | null
}): Promise<SessionAggregate> {
  const evRows = await db
    .select({
      ts: schema.events.ts,
      source: schema.events.source,
      delta: schema.events.delta,
      pastedTextLen: schema.events.pastedTextLen,
      steps: schema.events.steps,
    })
    .from(schema.events)
    .where(eq(schema.events.sessionId, opts.sessionId))
    // Recording order, the same order the instructor report reads (GET
    // /instructor/sessions/:id) — two events in one millisecond must not
    // swap which of them takes the gap before them.
    .orderBy(asc(schema.events.ts), asc(schema.events.clientSeq), asc(schema.events.id))

  const agg = computeAggregate(evRows)
  const row = {
    sessionId: opts.sessionId,
    assignmentId: opts.assignmentId,
    userId: opts.userId,
    activeMs: agg.activeMs,
    elapsedMs: agg.elapsedMs,
    typedChars: agg.typedChars,
    pasteChars: agg.pasteChars,
    totalChars: agg.totalChars,
    typedWords: agg.typedWords,
    pastePct: agg.pastePct,
    revisions: agg.revisions,
    sittings: agg.sittings,
    wpm: agg.wpm,
    submitted: opts.submitted ?? null,
    updatedAt: new Date(),
  }
  await db
    .insert(schema.sessionMetrics)
    .values(row)
    .onConflictDoUpdate({
      target: schema.sessionMetrics.sessionId,
      set: {
        ...row,
        // A queued live-session refresh may finish after submission metrics.
        // Preserve the recorded submission when that older job supplies null.
        submitted: sql`coalesce(excluded.submitted, ${schema.sessionMetrics.submitted})`,
      },
    })
  return agg
}

/**
 * window_focus_losses for the class summary CSV, counted by the SAME rule as
 * the report and the per-student exports (src/lib/sessionMetrics.ts
 * attentionCounts), so a window blur followed by the tab hiding is one
 * departure everywhere. A plain SQL count of window blurs disagreed with the
 * report for exactly that case.
 *
 * The rule needs one fact beyond the attention events: whether anything was
 * typed between a window blur and a tab blur. Loading every edit of a class
 * to answer that would be the scan that starved ingest (2026-08-30), so it
 * runs in two cheap steps: load the attention events (a few per attempt),
 * and ask Postgres only about the candidate pairs the rule actually needs,
 * through the (session_id, ts) index. Schema only, no DB client import.
 */
import { and, asc, eq, sql, type SQL } from 'drizzle-orm'
import * as schema from '../db/schema'
import { attentionCounts } from '../../src/lib/sessionMetrics'
import type { db } from '../db/client'

/** `unload`: detection_payload->>'unload' ('true' on a blur recorded as the
 *  page being reloaded or closed; null otherwise). Optional so older callers
 *  and fixtures keep working. */
export type AttentionRow = { sessionId: string; ts: number; source: string; attention: string | null; unload?: string | boolean | null }
type AttentionPayload = { attention?: string; unload?: true }
export type TextCheck = { sessionId: string; a: number; b: number }

const checkKey = (c: TextCheck) => `${c.sessionId}|${c.a}|${c.b}`

function bySession(rows: readonly AttentionRow[]): Map<string, Array<{ ts: number; source: string; detectionPayload: AttentionPayload | null }>> {
  const out = new Map<string, Array<{ ts: number; source: string; detectionPayload: AttentionPayload | null }>>()
  for (const r of rows) {
    let list = out.get(r.sessionId)
    if (!list) out.set(r.sessionId, (list = []))
    // Same payload shape the report reads (sessionMetrics isUnloadDeparture),
    // so the class CSV pairs a reload the way the report does.
    const payload: AttentionPayload = {}
    if (r.attention) payload.attention = r.attention
    if (r.unload === true || r.unload === 'true') payload.unload = true
    list.push({ ts: Number(r.ts), source: r.source, detectionPayload: Object.keys(payload).length ? payload : null })
  }
  return out
}

/** The (window blur, tab blur) pairs whose "typed in between?" answer the
 *  rule needs. Only attempts with a window event are looked at. */
export function textChecksNeeded(rows: readonly AttentionRow[]): TextCheck[] {
  const checks = new Map<string, TextCheck>()
  for (const [sessionId, events] of bySession(rows)) {
    if (!events.some((e) => e.detectionPayload?.attention === 'window')) continue
    attentionCounts(events, (a, b) => {
      const c = { sessionId, a, b }
      checks.set(checkKey(c), c)
      return false
    })
  }
  return [...checks.values()]
}

/** Per attempt, window_focus_losses given the answers (`typed` holds the
 *  checks that found an edit in between). Attempts with no window event are
 *  absent (0). */
export function windowLossesFrom(rows: readonly AttentionRow[], typed: ReadonlySet<string>): Map<string, number> {
  const out = new Map<string, number>()
  for (const [sessionId, events] of bySession(rows)) {
    if (!events.some((e) => e.detectionPayload?.attention === 'window')) continue
    const n = attentionCounts(events, (a, b) => typed.has(checkKey({ sessionId, a, b }))).windowFocusLosses
    if (n) out.set(sessionId, n)
  }
  return out
}

/** For each check (session, a, b): does the session have an edit with
 *  a < ts < b? Returns the indexes into `checks` that do. */
export function textBetweenQuery(checks: readonly TextCheck[]): SQL {
  const values = sql.join(
    checks.map((c, i) => sql`(${c.sessionId}::uuid, ${c.a}::bigint, ${c.b}::bigint, ${i}::int)`),
    sql`, `,
  )
  return sql`select p.i from (values ${values}) as p(sid, a, b, i)
    where exists (
      select 1 from ${schema.events} t
      where t.session_id = p.sid and t.ts > p.a and t.ts < p.b and t.source not in ('blur','focus')
        and t.source not like 'set_aside%'
    )`
}

const CHECKS_PER_QUERY = 1_000

type Tx = Pick<typeof db, 'select' | 'execute'>

/** window_focus_losses per attempt of one assignment. */
export async function windowFocusLossesFor(tx: Tx, assignmentId: string): Promise<Map<string, number>> {
  const rows: AttentionRow[] = await tx
    .select({
      sessionId: schema.events.sessionId,
      ts: schema.events.ts,
      source: schema.events.source,
      attention: sql<string | null>`${schema.events.detectionPayload}->>'attention'`,
      unload: sql<string | null>`${schema.events.detectionPayload}->>'unload'`,
    })
    .from(schema.events)
    .innerJoin(schema.sessions, eq(schema.sessions.id, schema.events.sessionId))
    .where(and(eq(schema.sessions.assignmentId, assignmentId), sql`${schema.events.source} in ('blur','focus')`))
    .orderBy(asc(schema.events.sessionId), asc(schema.events.ts), asc(schema.events.clientSeq), asc(schema.events.id))
  const checks = textChecksNeeded(rows)
  const typed = new Set<string>()
  for (let i = 0; i < checks.length; i += CHECKS_PER_QUERY) {
    const chunk = checks.slice(i, i + CHECKS_PER_QUERY)
    const result = await tx.execute(textBetweenQuery(chunk))
    const found = (result as unknown as { rows?: Array<{ i: number }> }).rows ?? (result as unknown as Array<{ i: number }>)
    for (const r of found) typed.add(checkKey(chunk[Number(r.i)]))
  }
  return windowLossesFrom(rows, typed)
}

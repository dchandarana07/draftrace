/** The class summary CSV's window_focus_losses must count by the report's
 *  rule: a window blur followed by the tab hiding, with nothing typed in
 *  between, is ONE departure (the tab's). A raw SQL count of window blurs
 *  counted the challenger's repro (blur:window@3975, blur:visibility@6475,
 *  focus:visibility@11475, focus:window@11475) as an extra window loss. */
import { describe, expect, it } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import { textBetweenQuery, textChecksNeeded, windowFocusLossesFor, windowLossesFrom, type AttentionRow } from '../server/lib/windowDepartures'
import { attentionSummary } from '../src/lib/sessionMetrics'
import type { ServerEvent } from '../src/lib/api'

const row = (sessionId: string, ts: number, source: 'blur' | 'focus', attention: string | null): AttentionRow => ({ sessionId, ts, source, attention })
const repro = [row('s1', 3975, 'blur', 'window'), row('s1', 6475, 'blur', 'visibility'), row('s1', 11475, 'focus', 'visibility'), row('s1', 11475, 'focus', 'window')]
const sideApp = [row('s2', 0, 'blur', 'window'), row('s2', 60_000, 'focus', 'window')]
const dictation = [row('s3', 0, 'blur', 'window'), row('s3', 20_000, 'blur', 'visibility'), row('s3', 80_000, 'focus', 'visibility'), row('s3', 90_000, 'focus', 'window')]
const legacy = [row('s4', 0, 'blur', null), row('s4', 5_000, 'focus', null)]
const ID = { s1: '00000000-0000-4000-8000-000000000001', s3: '00000000-0000-4000-8000-000000000003' }

describe('window_focus_losses in the summary CSV', () => {
  it('asks only about the pairs the rule needs, and only for attempts with window events', () => {
    expect(textChecksNeeded([...repro, ...sideApp, ...legacy])).toEqual([{ sessionId: 's1', a: 3975, b: 6475 }])
  })
  it('the challenger repro is no window loss; a side app is one; typing in between splits the departure', () => {
    const all = [...repro, ...sideApp, ...dictation, ...legacy]
    expect(Object.fromEntries(windowLossesFrom(all, new Set()))).toEqual({ s2: 1 })
    // s3: dictation text arrived between the window blur and the tab hiding
    expect(Object.fromEntries(windowLossesFrom(all, new Set(['s3|0|20000'])))).toEqual({ s2: 1, s3: 1 })
  })
  it('agrees with the report for the same events', () => {
    const asEvents = (rows: AttentionRow[]) => rows.map((r, i) => ({
      id: i, sessionId: r.sessionId, ts: r.ts, source: r.source, delta: 0, steps: [],
      detectionPayload: r.attention ? { attention: r.attention } : null,
    }) as ServerEvent)
    for (const rows of [repro, sideApp, dictation, legacy]) {
      const report = attentionSummary(asEvents(rows)).windowFocusLosses
      expect(windowLossesFrom(rows, new Set()).get(rows[0].sessionId) ?? 0).toBe(report)
    }
  })
  it('the pair query looks for an edit strictly between the two times, through the session index', () => {
    const q = new PgDialect().sqlToQuery(textBetweenQuery([{ sessionId: ID.s1, a: 1, b: 2 }, { sessionId: ID.s3, a: 3, b: 4 }]))
    expect(q.sql).toContain('from (values ($1::uuid, $2::bigint, $3::bigint, $4::int), ($5::uuid, $6::bigint, $7::bigint, $8::int)) as p(sid, a, b, i)')
    expect(q.sql).toContain(`t.session_id = p.sid and t.ts > p.a and t.ts < p.b and t.source not in ('blur','focus')`)
    expect(q.params).toEqual([ID.s1, 1, 2, 0, ID.s3, 3, 4, 1])
  })
  it('end to end with a stub transaction', async () => {
    const rows = [
      ...repro.map((r) => ({ ...r, sessionId: ID.s1 })),
      ...dictation.map((r) => ({ ...r, sessionId: ID.s3 })),
    ]
    const executed: string[] = []
    const chain = { from: () => chain, innerJoin: () => chain, where: () => chain, orderBy: async () => rows }
    const tx = {
      select: () => chain,
      // only s3 had something typed between its window blur and tab blur
      execute: async (q: unknown) => {
        const { params } = new PgDialect().sqlToQuery(q as never)
        executed.push(String(params[0]))
        const out: Array<{ i: number }> = []
        for (let k = 0; k < params.length; k += 4) if (params[k] === ID.s3) out.push({ i: params[k + 3] as number })
        return { rows: out }
      },
    }
    const losses = await windowFocusLossesFor(tx as never, 'assignment')
    expect(Object.fromEntries(losses)).toEqual({ [ID.s3]: 1 })
    expect(executed).toHaveLength(1)
  })
})

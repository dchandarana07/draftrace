/** Batch 5 integration: the places where two tracks' halves meet.
 *  - The recorder's `unload` flag on a blur reaches detection_payload and the
 *    class CSV's window-departure pairing, as the report reads it (C6).
 *  - Set-aside markers are not edits in the class CSV's "typed between" check
 *    (C5), as in the report's textBetweenOf.
 *  - The student's resume and the heavy worker (buildSessionDoc) load only the
 *    snapshots that change the replay, like the report (C4).
 *  - The per-attempt export names page reloads. */
import { describe, expect, it, vi } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'

const queue: unknown[][] = []
const contentReads: unknown[] = []
vi.mock('../server/db/client', async () => {
  const schema = await vi.importActual<typeof import('../server/db/schema')>('../server/db/schema')
  const chain = (): Record<string, unknown> => {
    let result: unknown[] | undefined
    const take = () => (result ??= queue.shift() ?? [])
    const c: Record<string, unknown> = {
      from: () => c,
      where: (w: unknown) => { contentReads.push(w); return c },
      orderBy: async () => take(),
      then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(take()).then(ok, bad),
    }
    return c
  }
  return { db: { select: () => chain() }, schema }
})

const { storedEventMeta } = await import('../server/routes/sessions')
const { textBetweenQuery, windowLossesFrom } = await import('../server/lib/windowDepartures')
const { buildSessionDoc } = await import('../server/lib/exportDoc')
const { typeflowCsv } = await import('../server/lib/exportPackage')
const { attentionSummary } = await import('../src/lib/sessionMetrics')

describe('the unload flag on a departure', () => {
  it('is kept on a blur only, and only when exactly true', () => {
    expect(storedEventMeta({ source: 'blur', attention: 'visibility', unload: true })).toEqual({ attention: 'visibility', unload: true })
    expect(storedEventMeta({ source: 'blur', unload: true })).toEqual({ unload: true })
    expect(storedEventMeta({ source: 'focus', attention: 'visibility', unload: true })).toEqual({ attention: 'visibility' })
    expect(storedEventMeta({ source: 'input', unload: true })).toBeNull()
    expect(storedEventMeta({ source: 'blur', unload: 'true' })).toBeNull()
  })

  it('the class CSV pairs a reload like the report does', () => {
    // The page reloads (tab blur marked unload, no return); later, on the new
    // page, the window loses focus while the tab stays visible.
    const rows = (unload: string | null) => [
      { sessionId: 's1', ts: 100, source: 'blur', attention: 'visibility', unload },
      { sessionId: 's1', ts: 300, source: 'blur', attention: 'window', unload: null },
      { sessionId: 's1', ts: 400, source: 'focus', attention: 'window', unload: null },
    ]
    const asEvents = (r: ReturnType<typeof rows>) => r.map((x, i) => ({
      id: i, ts: x.ts, source: x.source, delta: 0, steps: [],
      detectionPayload: { attention: x.attention, ...(x.unload === 'true' ? { unload: true } : {}) },
    }))
    const report = attentionSummary(asEvents(rows('true')) as never)
    expect(report.reloads).toBe(1)
    expect(report.windowFocusLosses).toBe(1)
    expect(windowLossesFrom(rows('true'), new Set()).get('s1') ?? 0).toBe(1)
    // Without the flag the old pairing holds on both sides: the tab is
    // "still away", so the window episode is part of it.
    expect(attentionSummary(asEvents(rows(null)) as never).windowFocusLosses).toBe(0)
    expect(windowLossesFrom(rows(null), new Set()).get('s1') ?? 0).toBe(0)
  })

  it('the class CSV reads the flag from detection_payload', async () => {
    const { windowFocusLossesFor } = await import('../server/lib/windowDepartures')
    let selected: Record<string, unknown> = {}
    const chain = { from: () => chain, innerJoin: () => chain, where: () => chain, orderBy: async () => [] }
    await windowFocusLossesFor({ select: (fields: Record<string, unknown>) => { selected = fields; return chain }, execute: async () => ({ rows: [] }) } as never, 'a')
    const q = new PgDialect().sqlToQuery(selected.unload as never)
    expect(q.sql).toContain(`->>'unload'`)
  })
})

describe('set-aside markers in the class CSV', () => {
  it('are not edits in the "typed between" check', () => {
    const q = new PgDialect().sqlToQuery(textBetweenQuery([{ sessionId: '00000000-0000-4000-8000-000000000001', a: 1, b: 2 }]))
    expect(q.sql).toContain(`t.source not like 'set_aside%'`)
  })
})

describe('set-aside markers are never late writing', () => {
  it('in the ingest count and the list SQL', async () => {
    const { lateCounts, DEADLINE_WRITE_GRACE_MS } = await import('../server/lib/assignmentGate')
    const { lateStampedEditsFilter } = await import('../server/lib/eventCountSql')
    const deadline = new Date('2026-11-18T10:00:00Z')
    const late = deadline.getTime() + DEADLINE_WRITE_GRACE_MS + 60_000
    expect(lateCounts(deadline, [{ ts: late, source: 'set_aside:invalid' }], 1, late).lateStamped).toBe(0)
    expect(lateCounts(deadline, [{ ts: late, source: 'input' }], 1, late).lateStamped).toBe(1)
    expect(new PgDialect().sqlToQuery(lateStampedEditsFilter).sql).toContain(`"events"."source" not like 'set_aside%'`)
  })
})

describe('buildSessionDoc snapshots', () => {
  const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
  it('loads only the snapshots that change the replay, in ts order', async () => {
    queue.length = 0
    contentReads.length = 0
    queue.push(
      // events: none, so the zero-event path serves the latest kept snapshot
      [],
      // metas: s2 and s3 repeat s1 with no event between (idle heartbeats)
      [
        { id: 's1', ts: 1000, hash: 'h1', bytes: 10 },
        { id: 's2', ts: 31000, hash: 'h1', bytes: 10 },
        { id: 's3', ts: 61000, hash: 'h1', bytes: 10 },
        { id: 's4', ts: 91000, hash: 'h2', bytes: 12 },
      ],
      // content: only the kept ids, in any order
      [
        { id: 's4', ts: 91000, content: doc('second') },
        { id: 's1', ts: 1000, content: doc('first') },
      ],
    )
    const r = await buildSessionDoc('sid')
    expect(r.snapshots.map((s) => s.id)).toEqual(['s1', 's4'])
    expect(r.plainText).toBe('second')
    // the content read names only the kept ids
    const q = new PgDialect().sqlToQuery(contentReads.at(-1) as never)
    expect(q.params).toEqual(['sid', 's1', 's4'])
  })
})

describe('page_reloads in the per-attempt export', () => {
  it('is the last typeflow row', () => {
    const bundle = {
      session: { id: 's1', startedAt: new Date('2026-11-01T10:00:00Z'), submittedAt: null, aiCondition: null },
      user: { name: 'Ana', handle: 'quiz-a' }, submission: null,
      events: [
        { id: 1, ts: 1000, source: 'blur', delta: 0, steps: [], detectionPayload: { attention: 'visibility', unload: true } },
      ],
      cats: [], chat: [], snapshots: [], sources: [],
    }
    const rows = typeflowCsv(bundle as never).trim().split('\r\n').map((l) => l.split(','))
    expect(rows.at(-1)).toEqual(['page_reloads', '1'])
  })
})

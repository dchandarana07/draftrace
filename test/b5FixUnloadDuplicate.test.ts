/** Review follow-up (item 30): when the tab hides before pagehide, the
 *  recorder beacons the tab departure unmarked, then marks it as the page's
 *  own unload and sends it again. The server keeps the first copy of a
 *  (session, clientSeq), so the mark was lost and the reload read as a real
 *  departure. A duplicate that carries the unload mark now adds the mark to
 *  the stored row. Stub database. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'

const state = vi.hoisted(() => ({
  sid: '00000000-0000-4000-8000-000000000001',
  /** clientSeqs already stored: inserting them again is a duplicate. */
  stored: new Set<number>(),
  updates: [] as Array<{ table: unknown; set: Record<string, unknown>; where: unknown }>,
  submitted: false,
}))
const sid = state.sid

vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const query = (rows: () => unknown[], onWhere?: (w: unknown) => void) => {
    const q: Record<string, unknown> = new Proxy({}, {
      get: (_t, key) => {
        if (key === 'then') return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(rows()).then(ok, bad)
        if (key === 'where') return (w: unknown) => { onWhere?.(w); return q }
        return () => q
      },
    })
    return q
  }
  const session = () => ({ id: state.sid, userId: 'u', assignmentId: null, submittedAt: state.submitted ? new Date() : null, deadlineAt: null })
  const db = {
    select: (fields?: Record<string, unknown>) => query(() => {
      if (fields && 'n' in fields) return [{ n: state.stored.size }]
      return [fields && 'session' in fields ? { session: session(), assignment: null } : session()]
    }),
    insert: (table: unknown) => ({
      values: (rows: Array<{ clientSeq: number | null }>) => query(() => {
        if (table !== schema.events) return [{ id: 'row' }]
        const fresh = rows.filter((r) => r.clientSeq == null || !state.stored.has(r.clientSeq))
        for (const r of fresh) if (r.clientSeq != null) state.stored.add(r.clientSeq)
        return fresh.map((_r, i) => ({ id: i + 1 }))
      }),
    }),
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => {
        const u = { table, set, where: undefined as unknown }
        if (table === schema.events) state.updates.push(u)
        return query(() => [session()], (w) => { u.where = w })
      },
    }),
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
  }
  return { db, schema }
})
vi.mock('../server/lib/heavy', () => ({ runHeavy: vi.fn() }))
vi.mock('../server/lib/metricsQueue', () => ({ enqueueMetrics: vi.fn() }))

async function post(events: unknown[]) {
  const router = (await import('../server/routes/sessions')).default as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }> }
  const route = router.stack.find((l) => l.route?.path === '/:id/events' && l.route.methods.post)!.route!
  const res = { statusCode: 200, body: undefined as unknown,
    status(n: number) { this.statusCode = n; return this }, json(b: unknown) { this.body = b; return this }, setHeader() {} }
  await route.stack.at(-1)!.handle({ body: { events }, params: { id: sid }, user: { id: 'u', handle: 'lti_x', role: 'student' }, query: {} }, res, () => {})
  return res as { statusCode: number; body: Record<string, unknown> }
}
const blur = (clientSeq: number, unload?: true) => ({ ts: 1000 + clientSeq, clientSeq, source: 'blur', delta: 0, steps: [], attention: 'visibility', ...(unload ? { unload } : {}) })
const typed = (clientSeq: number) => ({ ts: 1000 + clientSeq, clientSeq, source: 'input', delta: 1, steps: [] })
const sqlText = (w: unknown) => new PgDialect().sqlToQuery(w as never)

beforeEach(() => { vi.resetModules(); state.stored = new Set(); state.updates = []; state.submitted = false })

describe('an unload mark that arrives on a duplicate', { timeout: 60_000 }, () => {
  it('is added to the stored blur row', async () => {
    // The beacon: the departure, unmarked.
    expect((await post([typed(1), blur(2)])).body).toMatchObject({ ingested: 2 })
    expect(state.updates).toHaveLength(0)
    // The normal flush after pagehide: the same event, now marked.
    const r = await post([typed(1), blur(2, true)])
    expect(r.statusCode).toBe(200)
    expect(r.body).toMatchObject({ ingested: 0, duplicates: 2 })
    expect(state.updates).toHaveLength(1)
    const q = sqlText(state.updates[0].where)
    expect(q.sql).toMatch(/"session_id" = \$1/)
    expect(q.sql).toMatch(/"client_seq" in \(\$2\)/)
    expect(q.sql).toMatch(/"source" = \$3/)
    expect(q.sql).toMatch(/->>'unload'\) is distinct from 'true'/)
    expect(q.params).toEqual([sid, 2, 'blur'])
    expect(sqlText(state.updates[0].set.detectionPayload).sql).toContain(`|| '{"unload":true}'::jsonb`)
  })

  it('does nothing when nothing was a duplicate, or no duplicate carries the mark', async () => {
    await post([typed(1), blur(2, true)])
    expect(state.updates).toHaveLength(0)
    await post([typed(1), blur(2)])
    expect(state.updates).toHaveLength(0)
  })

  it('never touches a sealed attempt', async () => {
    await post([blur(2)])
    state.submitted = true
    const r = await post([blur(2, true)])
    expect(r.statusCode).toBe(409)
    expect(state.updates).toHaveLength(0)
  })
})

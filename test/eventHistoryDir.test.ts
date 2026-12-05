/** historyDir ('undo' | 'redo') on history events is stored in the existing
 *  events.detection_payload jsonb column (no migration), and reaches the
 *  provenance replay on every full event row. Stub database. */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ sid: '00000000-0000-4000-8000-000000000001', stored: 0, counts: 0, inserted: [] as unknown[][], submissions: [] as Array<Record<string, unknown>>, sources: [] as unknown[], dbCalls: 0 }))
const sid = state.sid

vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const query = (rows: (table: unknown) => unknown[]) => {
    let table: unknown
    const q: Record<string, unknown> = new Proxy({}, {
      get: (_t, key) => {
        if (key === 'then') return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(rows(table)).then(ok, bad)
        if (key === 'from') return (t: unknown) => { table = t; return q }
        return () => q
      },
    })
    return q
  }
  const session = { id: state.sid, userId: 'u', assignmentId: null, submittedAt: null, deadlineAt: null }
  const db = {
    select: (fields?: Record<string, unknown>) => {
      state.dbCalls += 1
      return query((table) => {
        if (fields && 'n' in fields) { state.counts += 1; return [{ n: state.stored }] }
        return table === schema.sessions ? [fields && 'session' in fields ? { session, assignment: null } : session] : []
      })
    },
    insert: (table: unknown) => ({
      values: (rows: unknown) => {
        state.dbCalls += 1
        if (table === schema.events) {
          state.inserted.push(rows as unknown[])
          const out = (rows as unknown[]).map((_r, i) => ({ id: state.stored + i + 1 }))
          state.stored += out.length
          return query(() => out)
        }
        if (table === schema.submissions) state.submissions.push(rows as Record<string, unknown>)
        else state.sources.push(rows)
        return query(() => [{ id: 'row', ...(rows as object) }])
      },
    }),
    update: () => { state.dbCalls += 1; return query(() => [session]) },
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
  }
  return { db, schema }
})
vi.mock('../server/lib/heavy', () => ({ runHeavy: vi.fn() }))
vi.mock('../server/lib/metricsQueue', () => ({ enqueueMetrics: vi.fn() }))

import { storedEventMeta } from '../server/routes/sessions'

async function call(method: string, path: string, body: unknown, params: Record<string, string> = { id: sid }) {
  const router = (await import('../server/routes/sessions')).default as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }> }
  const route = router.stack.find((l) => l.route?.path === path && l.route.methods[method])!.route!
  const res = { statusCode: 200, body: undefined as unknown,
    status(n: number) { this.statusCode = n; return this }, json(b: unknown) { this.body = b; return this }, setHeader() {} }
  await route.stack.at(-1)!.handle({ body, params, user: { id: 'u', handle: 'quiz-x', role: 'student' }, query: {} }, res, () => {})
  return res as { statusCode: number; body: Record<string, unknown> }
}
const event = (clientSeq: number, text = 'a') => ({ ts: 1, clientSeq, source: 'input', delta: text.length, steps: [{ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text }] } }] })

beforeEach(() => { vi.resetModules(); state.stored = 0; state.counts = 0; state.inserted = []; state.submissions = []; state.sources = []; state.dbCalls = 0 })

describe('historyDir on recorded events', { timeout: 60_000 }, () => {
  it('stores undo / redo with the event and nothing on any other event', async () => {
    const r = await call('post', '/:id/events', { events: [
      { ...event(1), source: 'history', historyDir: 'undo' },
      { ...event(2), source: 'history', historyDir: 'redo' },
      event(3),
    ] })
    expect(r.statusCode).toBe(200)
    expect(r.body).toMatchObject({ ingested: 3 })
    const rows = state.inserted[0] as Array<Record<string, unknown>>
    expect(rows.map((v) => v.detectionPayload)).toEqual([{ historyDir: 'undo' }, { historyDir: 'redo' }, null])
  })

  it('drops a malformed value instead of refusing the batch (a 400 would wedge the queue)', async () => {
    const r = await call('post', '/:id/events', { events: [
      { ...event(1), source: 'history', historyDir: 'sideways' },
      { ...event(2), source: 'history', historyDir: { evil: true } },
    ] })
    expect(r.statusCode).toBe(200)
    expect((state.inserted[0] as Array<Record<string, unknown>>).map((v) => v.detectionPayload)).toEqual([null, null])
  })

  it('storedEventMeta accepts exactly the two directions', () => {
    expect(storedEventMeta({ historyDir: 'undo' })).toEqual({ historyDir: 'undo' })
    expect(storedEventMeta({ historyDir: 'redo' })).toEqual({ historyDir: 'redo' })
    for (const v of [undefined, null, '', 'UNDO', 1, true, {}]) expect(storedEventMeta({ historyDir: v })).toBeNull()
  })
})

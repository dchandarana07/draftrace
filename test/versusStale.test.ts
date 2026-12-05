/** /versus recomputes this attempt's category rows when they were written by an
 *  older engine (like missing rows), once, and never locks the view when the
 *  recompute fails: the stale rows are served and the note discloses them. */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const sid = '00000000-0000-4000-8000-000000000003'
const state = vi.hoisted(() => ({ cats: [] as Array<Record<string, unknown>>, afterHeavy: null as Array<Record<string, unknown>> | null, submission: null as Record<string, unknown> | null }))
const runHeavy = vi.hoisted(() => vi.fn(async () => ({ errors: [] as string[] })))

vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const session = { id: sid, userId: 'u', assignmentId: null, submittedAt: new Date(), deadlineAt: null }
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
  const db = {
    select: () => query((table) =>
      table === schema.sessions ? [session]
        : table === schema.sessionCategoryMetrics ? (runHeavy.mock.calls.length && state.afterHeavy ? state.afterHeavy : state.cats)
          : table === schema.submissions ? (state.submission ? [state.submission] : [])
            : []),
  }
  return { db, schema, pool: {} }
})
vi.mock('../server/lib/heavy', () => ({ runHeavy }))

const { CATEGORY_ORDER } = await import('../src/lib/categories')
const { CATEGORY_METRICS_VERSION } = await import('../src/lib/categoryEngine')
const rows = (engineVersion: number) => CATEGORY_ORDER.map((category) => ({ sessionId: sid, category, words: 10, chars: 50, pct: 0.2, engineVersion }))

async function versus() {
  const router = (await import('../server/routes/instructor')).default as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }> }
  const route = router.stack.find((l) => l.route?.path === '/sessions/:id/versus' && l.route.methods.get)!.route!
  const res = { statusCode: 200, body: undefined as unknown, status(n: number) { this.statusCode = n; return this }, json(b: unknown) { this.body = b; return this }, setHeader() {} }
  await route.stack.at(-1)!.handle({ params: { id: sid }, user: { id: 'admin', role: 'admin', handle: 'admin' }, query: {} }, res, () => {})
  return res as { statusCode: number; body: { mine: Array<{ engineVersion: number }> } }
}

beforeEach(() => { runHeavy.mockReset(); runHeavy.mockImplementation(async () => ({ errors: [] })); state.afterHeavy = null; state.submission = null })

describe('versus on rows from an older engine', () => {
  it('recomputes them once and serves the fresh rows', async () => {
    state.cats = rows(1)
    state.afterHeavy = rows(CATEGORY_METRICS_VERSION)
    const r = await versus()
    expect(runHeavy).toHaveBeenCalledTimes(1)
    expect(r.statusCode).toBe(200)
    expect(r.body.mine.every((m) => m.engineVersion === CATEGORY_METRICS_VERSION)).toBe(true)
  }, 60_000)

  it('serves the stale rows (200) when the recompute fails, instead of locking the view', async () => {
    state.cats = rows(1)
    runHeavy.mockImplementation(async () => ({ errors: ['replay: incomplete reconstruction'] }))
    const r = await versus()
    expect(runHeavy).toHaveBeenCalledTimes(1)
    expect(r.statusCode).toBe(200)
    expect(r.body.mine).toHaveLength(CATEGORY_ORDER.length)
    expect(r.body.mine[0].engineVersion).toBe(1)
  }, 60_000)

  it('serves the stale rows when the recompute throws', async () => {
    state.cats = rows(1)
    runHeavy.mockImplementation(async () => { throw new Error('worker busy') })
    const r = await versus()
    expect(r.statusCode).toBe(200)
    expect(r.body.mine[0].engineVersion).toBe(1)
  }, 60_000)

  it('serves an auto-sealed incomplete replay’s stale rows without replaying it on every view', async () => {
    state.cats = rows(1)
    state.submission = { autoSubmitted: true, replayMismatch: true }
    const r = await versus()
    expect(runHeavy).not.toHaveBeenCalled()
    expect(r.statusCode).toBe(200)
    expect(r.body.mine[0].engineVersion).toBe(1)
  }, 60_000)

  it('does not recompute current rows', async () => {
    state.cats = rows(CATEGORY_METRICS_VERSION)
    const r = await versus()
    expect(runHeavy).not.toHaveBeenCalled()
    expect(r.statusCode).toBe(200)
  }, 60_000)
})

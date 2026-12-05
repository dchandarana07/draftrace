/** /versus for an attempt auto-sealed from an incomplete replay: a definitive
 *  answer, not "retry shortly" after a full replay on every view. Stub DB. */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ submission: null as Record<string, unknown> | null }))
const runHeavy = vi.hoisted(() => vi.fn(async () => ({ errors: ['replay: incomplete reconstruction'] })))
const sid = '00000000-0000-4000-8000-000000000002'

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
    select: () => query((table) => table === schema.sessions ? [session] : table === schema.submissions ? (state.submission ? [state.submission] : []) : []),
  }
  return { db, schema, pool: {} }
})
vi.mock('../server/lib/heavy', () => ({ runHeavy }))

async function versus() {
  const router = (await import('../server/routes/instructor')).default as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }> }
  const route = router.stack.find((l) => l.route?.path === '/sessions/:id/versus' && l.route.methods.get)!.route!
  const res = { statusCode: 200, body: undefined as unknown, status(n: number) { this.statusCode = n; return this }, json(b: unknown) { this.body = b; return this }, setHeader() {} }
  await route.stack.at(-1)!.handle({ params: { id: sid }, user: { id: 'admin', role: 'admin', handle: 'admin' }, query: {} }, res, () => {})
  return res as { statusCode: number; body: Record<string, unknown> }
}

beforeEach(() => { runHeavy.mockClear() })

describe('versus on a sealed incomplete replay', () => {
  it('says so once, without another full replay', async () => {
    state.submission = { autoSubmitted: true, replayMismatch: true }
    const r = await versus()
    expect(r.statusCode).toBe(409)
    expect(r.body).toMatchObject({ code: 'replay_incomplete' })
    expect(String(r.body.error)).not.toMatch(/retry/i)
    expect(runHeavy).not.toHaveBeenCalled()
  }, 60_000)
  it('still tries to compute metrics for any other attempt', async () => {
    state.submission = { autoSubmitted: false, replayMismatch: true }
    const r = await versus()
    expect(runHeavy).toHaveBeenCalledTimes(1)
    expect(r.statusCode).toBe(503)
  }, 60_000)
})

/** Instructor routes, through the router with a stand-in database:
 *  - the cohort view never aggregates an attempt's events on the request
 *    thread (that thread also takes a class's ingest flushes);
 *  - the roster says when quiz-link identities typed the same name. */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => ({ results: [] as unknown[] }))
const heavy = vi.hoisted(() => ({ runHeavy: vi.fn() }))
const cohort = vi.hoisted(() => ({ upsertSessionMetrics: vi.fn() }))

vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const chain = (): unknown => {
    const c: Record<string | symbol, unknown> = new Proxy(function () {}, {
      get: (_t, key) => {
        if (key === 'then') {
          const next = fake.results.shift()
          return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
            (next instanceof Error ? Promise.reject(next) : Promise.resolve(next ?? [])).then(ok, bad)
        }
        if (typeof key === 'symbol') return undefined
        return () => chain()
      },
      apply: () => chain(),
    }) as never
    return c
  }
  const db = new Proxy({}, { get: (_t, key) => (key === 'execute' ? async () => fake.results.shift() ?? { rows: [] } : () => chain()) })
  return { schema, pool: {}, db }
})
vi.mock('../server/lib/heavy', () => ({
  runHeavy: heavy.runHeavy,
  HeavyUnavailableError: class HeavyUnavailableError extends Error {},
}))
vi.mock('../server/lib/cohort', () => cohort)

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }
async function call(path: string, req: Record<string, unknown>) {
  const router = (await import('../server/routes/instructor')).default as unknown as { stack: Layer[] }
  const route = router.stack.find((l) => l.route?.path === path && l.route.methods.get)!.route!
  const res = {
    statusCode: 200, body: undefined as unknown,
    status(n: number) { this.statusCode = n; return this },
    json(b: unknown) { this.body = b; return this },
    setHeader() {},
  }
  await route.stack.at(-1)!.handle({ method: 'GET', query: {}, params: {}, ...req }, res, () => {})
  return res as { statusCode: number; body: Record<string, unknown> }
}

const ADMIN = { id: 'ad000000-0000-4000-8000-000000000000', handle: 'pilot-instructor', role: 'instructor' }
const SID = '5e550000-0000-4000-8000-000000000001'
const AID = 'a5500000-0000-4000-8000-000000000001'

beforeEach(() => {
  fake.results = []
  heavy.runHeavy.mockReset()
  cohort.upsertSessionMetrics.mockReset()
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})

describe('cohort view', { timeout: 60_000 }, () => {
  const session = { id: SID, assignmentId: AID, userId: 'u1' }
  const mine = { sessionId: SID, activeMs: 60_000, typedWords: 120, pastePct: 0.1 }
  const classRow = { rows: [{ n: 6, active_p25: 1, active_p50: 2, active_p75: 3, words_p25: 1, words_p50: 2, words_p75: 3, paste_p25: 0, paste_p50: 0.1, paste_p75: 0.2 }] }

  it('computes a missing row on the worker, never on this thread', async () => {
    fake.results = [[session], [], [mine], classRow]
    heavy.runHeavy.mockResolvedValue({ ok: true })
    const res = await call('/sessions/:id/cohort', { params: { id: SID }, user: ADMIN })
    expect(heavy.runHeavy).toHaveBeenCalledWith('sessionMetrics', { sessionId: SID, assignmentId: AID, userId: 'u1' })
    expect(cohort.upsertSessionMetrics).not.toHaveBeenCalled()
    expect(res.body).toMatchObject({ available: true, n: 6, metrics: { typedWords: { you: 120 } } })
  })

  it('a busy worker reads as "not yet", never as this student at zero', async () => {
    fake.results = [[session], []]
    heavy.runHeavy.mockRejectedValue(new Error('busy'))
    const res = await call('/sessions/:id/cohort', { params: { id: SID }, user: ADMIN })
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({ available: false, reason: 'metrics-pending' })
    expect(cohort.upsertSessionMetrics).not.toHaveBeenCalled()
  })

  it('an existing row needs no worker at all', async () => {
    fake.results = [[session], [mine], classRow]
    await call('/sessions/:id/cohort', { params: { id: SID }, user: ADMIN })
    expect(heavy.runHeavy).not.toHaveBeenCalled()
  })
})

describe('roster: same typed name', { timeout: 60_000 }, () => {
  const base = { title: 'x', lastSeenAt: new Date(), submittedAt: null, assignmentId: AID, eventCount: 0, pasteCount: 0, lateEvents: 0, lateArrivals: 0, detectionScore: null, autoSubmitted: null, replayMismatch: null, categoryWords: null, categoryChars: null }
  const at = (m: number) => new Date(Date.UTC(2026, 10, 17, 15, m))

  it('marks both quiz-link identities that typed one name, and no one else', async () => {
    // The route reads the assignment first, then the attempts' seal times
    // (for the sealed-count cache), then the list.
    fake.results = [[{ policy: null, mode: 'quiz', lockAt: null }], [], [
      { ...base, id: 's1', userId: 'u1', userHandle: 'quiz-aa', userName: 'Ana Lima', startedAt: at(0) },
      { ...base, id: 's2', userId: 'u2', userHandle: 'quiz-bb', userName: 'ana lima', startedAt: at(25) },
      { ...base, id: 's3', userId: 'u3', userHandle: 'quiz-cc', userName: 'Bo', startedAt: at(1) },
    ]]
    const res = await call('/sessions', { query: { assignmentId: AID }, user: ADMIN })
    const byId = new Map((res.body.sessions as Array<{ id: string; sameName: unknown }>).map((s) => [s.id, s.sameName]))
    expect(byId.get('s1')).toEqual({ others: 1, otherStartedAt: [at(25).toISOString()] })
    expect(byId.get('s2')).toEqual({ others: 1, otherStartedAt: [at(0).toISOString()] })
    expect(byId.get('s3')).toBeNull()
  })
})

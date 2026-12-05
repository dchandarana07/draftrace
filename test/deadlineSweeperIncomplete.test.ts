/** The sweeper's handling of a replay that skipped steps, against a stub
 *  database: it must not seal a lossy document straight away, must not retry
 *  forever, and must never count a transient failure toward the forced seal. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DeadlineSweepSchedule, INCOMPLETE_ATTEMPTS_BEFORE_SEAL } from '../server/lib/deadlineSweepSchedule'

const state = vi.hoisted(() => ({
  submittedAt: null as Date | null,
  submissions: [] as Array<Record<string, unknown>>,
  events: { id: 7, n: 3 },
  snapshots: { n: 1, ts: 100 },
  heavy: null as unknown as ReturnType<typeof import('vitest')['vi']['fn']>,
  enqueued: [] as unknown[],
  errors: [] as string[],
}))
const sid = '00000000-0000-4000-8000-000000000001'

vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  // Every builder method returns the same awaitable; the result depends only on the table.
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
  const select = () => query((table) => table === schema.events ? [state.events]
    : table === schema.snapshots ? [{ ...state.snapshots }]
    : state.submittedAt ? [] : [{ id: sid, submittedAt: null, assignmentId: null, userId: 'u' }])
  const tx = {
    select,
    insert: () => ({ values: async (v: Record<string, unknown>) => { state.submissions.push(v) } }),
    update: () => query(() => { state.submittedAt = new Date(); return [] }),
  }
  return { schema, db: { select, transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) } }
})
vi.mock('../server/lib/heavy', () => ({ runHeavy: (...args: unknown[]) => state.heavy(...args) }))
vi.mock('../server/lib/metricsQueue', () => ({ enqueueMetrics: (job: unknown) => { state.enqueued.push(job) }, repairMissingMetrics: async () => 0 }))
vi.mock('../server/lib/assignmentGate', () => ({ DEADLINE_INGEST_GRACE_MS: 0 }))
vi.mock('../server/lib/log', () => ({ log: { info: () => {}, warn: () => {}, debug: () => {}, error: (event: string) => { state.errors.push(event) } } }))

const partial = { content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'most of the answer' }] }] }, plainText: 'most of the answer', eventCount: 3, maxEventId: 7, stepsSkipped: 2 }
const complete = { ...partial, stepsSkipped: 0 }

async function loadSweep() {
  vi.resetModules()
  return (await import('../server/lib/deadlineSweeper')).sweep
}
beforeEach(() => {
  state.submittedAt = null; state.submissions = []; state.enqueued = []; state.errors = []
  state.events = { id: 7, n: 3 }
  state.snapshots = { n: 1, ts: 100 }
  state.heavy = vi.fn()
})

// Each test re-imports the sweeper and its server modules (vi.resetModules):
// quick alone, past 5 s under a full parallel run.
describe('deadline sweeper and incomplete replays', { timeout: 30_000 }, () => {
  it('retries an incomplete replay a bounded number of times, then seals it flagged as mismatched', async () => {
    const sweep = await loadSweep()
    state.heavy.mockResolvedValue(partial)
    for (let pass = 0; pass < INCOMPLETE_ATTEMPTS_BEFORE_SEAL; pass++) {
      await sweep()
      expect(state.submissions).toEqual([]) // not sealed while retries remain
    }
    await sweep()
    expect(state.submissions).toEqual([{
      sessionId: sid, content: partial.content, plainText: 'most of the answer',
      disclosure: null, autoSubmitted: true, replayMismatch: true,
    }])
    expect(state.submittedAt).toBeInstanceOf(Date)
    expect(state.enqueued).toHaveLength(1)
    expect(state.errors).toContain('seal_forced_incomplete') // error level: a person should review it
    // Sealed means done: later passes neither replay nor write again.
    const calls = state.heavy.mock.calls.length
    await sweep()
    expect(state.heavy.mock.calls.length).toBe(calls)
    expect(state.submissions).toHaveLength(1)
  })

  it('seals normally, unflagged, if the replay becomes complete before the retries run out', async () => {
    const sweep = await loadSweep()
    state.heavy.mockResolvedValueOnce(partial).mockResolvedValueOnce(partial).mockResolvedValue(complete)
    await sweep(); await sweep()
    expect(state.submissions).toEqual([])
    await sweep()
    expect(state.submissions).toMatchObject([{ autoSubmitted: true, replayMismatch: null }])
    expect(state.errors).not.toContain('seal_forced_incomplete')
  })

  it('never counts worker or database failures toward the forced seal', async () => {
    const sweep = await loadSweep()
    state.heavy.mockRejectedValue(new Error('worker unavailable'))
    for (let pass = 0; pass < INCOMPLETE_ATTEMPTS_BEFORE_SEAL * 3; pass++) await sweep()
    state.heavy.mockResolvedValue(partial)
    await sweep()
    expect(state.submissions).toEqual([]) // this was only its FIRST incomplete replay
  })

  it('does not seal over events that arrived after the replay, even when forced', async () => {
    const sweep = await loadSweep()
    state.heavy.mockResolvedValue(partial)
    for (let pass = 0; pass < INCOMPLETE_ATTEMPTS_BEFORE_SEAL; pass++) await sweep()
    state.events = { id: 9, n: 4 } // a late drain landed
    await sweep()
    expect(state.submissions).toEqual([])
  })

  it('does not seal over a snapshot that landed between the replay and the seal', async () => {
    // A zero-event attempt seals its latest snapshot (and snapshots are the
    // replay's base): one that lands after the replay read them would be
    // missing from the sealed answer. The race check used to look at events only.
    const sweep = await loadSweep()
    state.heavy.mockImplementation(async () => {
      state.snapshots = { n: 2, ts: 200 } // lands while the replay runs
      return { ...complete, eventCount: 3, maxEventId: 7 }
    })
    await sweep()
    expect(state.submissions).toEqual([])
    // Next pass replays with it included and seals.
    state.heavy.mockResolvedValue(complete)
    await sweep()
    expect(state.submissions).toHaveLength(1)
  })
})

describe('incomplete-replay schedule', () => {
  it('backs off like a failure but keeps its own count, cleared only by a seal', () => {
    const s = new DeadlineSweepSchedule()
    s.finish('a', 'failed', 0); s.finish('a', 'failed', 0); s.finish('a', 'failed', 0)
    expect(s.sealIncomplete('a')).toBe(false)
    for (let i = 0; i < INCOMPLETE_ATTEMPTS_BEFORE_SEAL; i++) {
      expect(s.sealIncomplete('a')).toBe(false)
      s.finish('a', 'incomplete', 0)
    }
    expect(s.sealIncomplete('a')).toBe(true)
    expect(s.blocked(1)).toEqual(['a'])
    s.finish('a', 'raced', 0)
    expect(s.sealIncomplete('a')).toBe(true)
    s.finish('a', 'sealed', 0)
    expect(s.sealIncomplete('a')).toBe(false)
  })
})

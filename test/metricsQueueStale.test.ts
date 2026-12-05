/**
 * Category rows written by an older engine are recomputed in the background
 * (server/lib/metricsQueue.ts). The instructor report runs the current
 * provenance engine live; history, Versus and the CSV exports read the stored
 * session_category_metrics rows. Without a version on those rows a fix to the
 * engine left every complete pre-fix row in place forever, so the same student
 * read differently depending on the panel.
 *
 * The database is mocked: each repair query is rendered to SQL and answered by
 * the test (no local PostgreSQL is needed).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'

type Row = { id: string; assignment_id: string | null; user_id: string | null; submitted_at: string | null }
const state = vi.hoisted(() => ({
  queries: [] as Array<{ sql: string; params: unknown[] }>,
  missing: [] as Row[],
  stale: [] as Row[],
  calls: [] as string[],
  heavy: null as null | ((sid: string) => Promise<{ errors: string[]; mismatch: boolean | null }>),
  payloads: [] as Array<Record<string, unknown>>,
  logs: [] as Array<[string, string, unknown]>,
}))

vi.mock('../server/db/client', () => ({
  db: {
    execute: async (q: SQL) => {
      const rendered = new PgDialect().sqlToQuery(q)
      state.queries.push(rendered)
      const isStale = rendered.sql.includes('engine_version')
      const skip = new Set(isStale ? rendered.params.filter((p): p is string => typeof p === 'string' && p.startsWith('s-')) : [])
      return { rows: (isStale ? state.stale : state.missing).filter((r) => !skip.has(r.id)) }
    },
  },
  schema: {},
  pool: {},
}))
vi.mock('../server/lib/heavy', () => ({
  runHeavy: async (_kind: string, payload: { sessionId: string }) => {
    state.calls.push(payload.sessionId)
    state.payloads.push(payload)
    return state.heavy ? state.heavy(payload.sessionId) : { errors: [], mismatch: null }
  },
}))
vi.mock('../server/lib/log', () => ({
  log: {
    info: (e: string, m: unknown) => state.logs.push(['info', e, m]),
    warn: (e: string, m: unknown) => state.logs.push(['warn', e, m]),
    error: (e: string, m: unknown) => state.logs.push(['error', e, m]),
  },
  errorMetadata: () => ({ name: 'Error' }),
}))

const row = (id: string): Row => ({ id, assignment_id: 'a', user_id: 'u', submitted_at: '2026-09-01T00:00:00Z' })
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)) }

async function load() {
  vi.resetModules()
  const q = await import('../server/lib/metricsQueue')
  const { CATEGORY_METRICS_VERSION } = await import('../server/lib/categoryMetrics')
  return { ...q, CATEGORY_METRICS_VERSION }
}

beforeEach(() => {
  state.queries = []; state.missing = []; state.stale = []; state.calls = []; state.heavy = null; state.logs = []; state.payloads = []
})
afterEach(() => { vi.restoreAllMocks() })

// Each test re-imports the queue (and categoryMetrics, which loads TipTap).
describe('stale category rows', { timeout: 60_000 }, () => {
  it('re-queues a session whose complete rows are older than the current engine, newest first', async () => {
    const m = await load()
    state.stale = [row('s-1'), row('s-2')]
    expect(await m.repairMissingMetrics()).toBe(2)
    const q = state.queries.find((x) => x.sql.includes('engine_version'))!
    expect(q.sql).toMatch(/"?cm"?\.engine_version < \$\d+/)
    expect(q.params).toContain(m.CATEGORY_METRICS_VERSION)
    expect(q.sql).toMatch(/order by s\.submitted_at desc/)
    await settle()
    expect(state.calls).toEqual(['s-1', 's-2'])
    // A refresh rewrites category rows only; replay verdicts are not re-decided.
    expect(state.payloads.every((p) => p.categoriesOnly === true)).toBe(true)
    expect(state.logs.some(([, e]) => e === 'metrics_stale_queued')).toBe(true)
  })

  it('never delays a just-submitted session: background jobs run one at a time and only when nothing else waits', async () => {
    const m = await load()
    const release = new Map<string, () => void>()
    state.heavy = (sid) => new Promise((resolve) => release.set(sid, () => resolve({ errors: [], mismatch: null })))
    state.stale = [row('s-1'), row('s-2'), row('s-3')]
    await m.repairMissingMetrics()
    await settle()
    expect(state.calls).toEqual(['s-1']) // one background job, the other slot stays free
    m.enqueueMetrics({ sessionId: 'fresh', assignmentId: 'a', userId: 'u' })
    await settle()
    expect(state.calls).toEqual(['s-1', 'fresh'])
    expect(state.payloads[1]).not.toHaveProperty('categoriesOnly')
    m.enqueueMetrics({ sessionId: 'fresh-2', assignmentId: 'a', userId: 'u' })
    release.get('s-1')!()
    await settle()
    // The freed slot goes to the waiting submission, not to the next stale one.
    expect(state.calls).toEqual(['s-1', 'fresh', 'fresh-2'])
    release.get('fresh')!(); release.get('fresh-2')!()
    await settle()
    expect(state.calls).toEqual(['s-1', 'fresh', 'fresh-2', 's-2'])
    release.get('s-2')!(); await settle(); release.get('s-3')!(); await settle()
    expect(m.metricsQueueDepth()).toMatchObject({ active: 0, stale: 0 })
  })

  it('does not look up another batch while the previous one is still draining', async () => {
    const m = await load()
    let finish!: () => void
    state.heavy = () => new Promise((resolve) => { finish = () => resolve({ errors: [], mismatch: null }) })
    state.stale = [row('s-1')]
    await m.repairMissingMetrics()
    const before = state.queries.length
    await m.repairMissingMetrics()
    expect(state.queries.slice(before).some((x) => x.sql.includes('engine_version'))).toBe(false)
    finish(); await settle()
  })

  it('a stale session that cannot be recomputed keeps its rows, stops after three tries, and is not counted as degraded', async () => {
    const m = await load()
    state.heavy = async () => ({ errors: ['replay: incomplete reconstruction'], mismatch: null })
    state.stale = [row('s-broken')]
    for (let i = 0; i < 3; i++) { expect(await m.repairMissingMetrics()).toBe(1); await settle() }
    expect(await m.repairMissingMetrics()).toBe(0)
    const last = state.queries.filter((x) => x.sql.includes('engine_version')).at(-1)!
    expect(last.sql).toMatch(/s\.id not in \(\$\d+\)/)
    expect(last.params).toContain('s-broken')
    expect(state.calls).toEqual(['s-broken', 's-broken', 's-broken'])
    expect(m.metricsQueueDepth()).toMatchObject({ degraded: 0, staleUnrefreshed: 1 })
    expect(state.logs.some(([lvl, e]) => lvl === 'error' && e === 'metrics_degraded')).toBe(false)
    expect(state.logs.some(([lvl, e]) => lvl === 'warn' && e === 'metrics_stale_unrefreshed')).toBe(true)
  })

  it('a session the main repair already handles is not queued twice', async () => {
    const m = await load()
    let finish!: () => void
    state.heavy = () => new Promise((resolve) => { finish = () => resolve({ errors: [], mismatch: null }) })
    state.missing = [row('s-1')]
    state.stale = [row('s-1')]
    expect(await m.repairMissingMetrics()).toBe(1)
    await settle()
    expect(state.calls).toEqual(['s-1'])
    finish(); await settle()
  })
})

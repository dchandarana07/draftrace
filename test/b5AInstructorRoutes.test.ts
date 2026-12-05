/** Instructor routes against a recording stub DB (no Postgres here): each
 *  query chain is captured (table, CTEs, where condition rendered by the real
 *  PgDialect) and answered by the test, so the routes' own logic runs for real.
 *   - coding assignments: the list and the three exports answer 409, no audit
 *   - a non-UUID assignmentId is a 400 before any query
 *   - the dashboard sorts coding labs by their own activity
 *   - list rows and the report carry timeUp and assignmentLockAt
 *   - the report drops redundant snapshots and refuses an enormous one calmly
 *   - sealed attempts' event counts are cached; unsealed never are
 *   - cat_comp is scoped to the assignment */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import { getTableName, is, SQL, Table } from 'drizzle-orm'

const dialect = new PgDialect()
type Q = {
  table?: string
  fields: string[]
  where?: { sql: string; params: unknown[] }
  ctes: Array<{ name: string; q: Q }>
  joins: string[]
}
const state = vi.hoisted(() => ({
  queries: [] as Q[],
  resolve: (_q: Q): unknown[] => [],
  logs: [] as Array<{ msg: string; meta: unknown }>,
}))

vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const { getTableName: tableName, is: isA, SQL: SQLC, Table: TableC } = await import('drizzle-orm')
  const { PgDialect: D } = await import('drizzle-orm/pg-core')
  const d = new D()
  const render = (cond: unknown) => {
    if (!cond || !isA(cond, SQLC)) return undefined
    const r = d.sqlToQuery(cond as never)
    return { sql: r.sql, params: r.params }
  }
  const chain = (q: Q, ctes: Q['ctes'] = []): unknown => {
    q.ctes = ctes
    const p: unknown = new Proxy(function () {}, {
      get: (_t, key) => {
        if (key === 'then') {
          return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => {
            state.queries.push(q)
            return Promise.resolve().then(() => state.resolve(q)).then(ok, bad)
          }
        }
        if (key === '__q') return q
        if (key === 'from') return (t: unknown) => { q.table = isA(t, TableC) ? tableName(t as never) : String((t as { __name?: string }).__name ?? 'cte'); return p }
        if (key === 'innerJoin' || key === 'leftJoin') return (t: unknown) => { q.joins.push(isA(t, TableC) ? tableName(t as never) : String((t as { __name?: string }).__name ?? 'cte')); return p }
        if (key === 'where') return (c: unknown) => { q.where = render(c); return p }
        return () => p
      },
    })
    return p
  }
  const select = (fields?: Record<string, unknown>) => chain({ fields: Object.keys(fields ?? {}), ctes: [], joins: [] })
  const db: Record<string, unknown> = {
    execute: async () => undefined,
    select,
    $with: (name: string) => ({
      as: (qb: { __q: Q }) => new Proxy({ __name: name, __cte: qb.__q }, { get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : { cte: name, col: String(k) }) }),
    }),
    with: (...ctes: Array<{ __name: string; __cte: Q }>) => ({
      select: (fields?: Record<string, unknown>) => chain({ fields: Object.keys(fields ?? {}), ctes: [], joins: [] }, ctes.map((c) => ({ name: c.__name, q: c.__cte }))),
    }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  }
  return { db, schema, pool: {} }
})
vi.mock('../server/lib/assignmentAccess', async () => {
  const { sql } = await import('drizzle-orm')
  return { ownsAssignment: async () => true, accessibleAssignmentsWhere: () => sql`true` }
})
vi.mock('../server/lib/heavy', () => ({ runHeavy: vi.fn() }))
vi.mock('../server/lib/courseMembership', () => ({ taughtCanvasCourses: async () => [] }))
vi.mock('../server/lib/codeAttempts', () => ({
  attemptCounts: async (ids: string[]) => new Map(ids.map((id) => [id, { attempts: 40, submitted: 2, lastActivity: '2026-11-20T10:00:00.000Z' }])),
}))
vi.mock('../server/lib/canvasSync', () => ({
  courseStudentCount: async () => null,
  courseStudentCounts: async (ids: number[]) => new Map(ids.map((id) => [id, null])),
  canvasSyncConfigured: () => false,
  syncCourseAssignments: async () => ({ synced: 0, created: 0 }),
}))
vi.mock('../server/lib/log', () => ({
  log: {
    info: (msg: string, meta: unknown) => state.logs.push({ msg, meta }),
    warn: (msg: string, meta: unknown) => state.logs.push({ msg, meta }),
    error: (msg: string, meta: unknown) => state.logs.push({ msg, meta }),
  },
}))

const AID = '00000000-0000-4000-8000-0000000000a1'
const teacher = { id: 'u-teacher', role: 'instructor', handle: 'teacher' }

class FakeRes extends EventEmitter {
  statusCode = 200; headersSent = false; destroyed = false; writableEnded = false
  locals: Record<string, unknown> = {}
  body: unknown
  setHeader() { return this }
  removeHeader() { return this }
  status(n: number) { this.statusCode = n; return this }
  json(b: unknown) { JSON.stringify(b); this.body = b; this.headersSent = true; this.writableEnded = true; return this }
  send(b: unknown) { this.body = b; this.headersSent = true; this.writableEnded = true; return this }
  write() { this.headersSent = true; return true }
  end() { this.writableEnded = true; return this }
  destroy() { this.destroyed = true; return this }
}

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }
async function call(path: string, opts: { query?: Record<string, string>; params?: Record<string, string>; user?: unknown; res?: FakeRes } = {}) {
  const router = (await import('../server/routes/instructor')).default as unknown as { stack: Layer[] }
  const route = router.stack.find((l) => l.route?.path === path && l.route.methods.get)!.route!
  const res = opts.res ?? new FakeRes()
  const req = Object.assign(new EventEmitter(), { method: 'GET', query: opts.query ?? {}, params: opts.params ?? {}, user: opts.user ?? teacher, ip: '127.0.0.1', get: () => undefined, headers: {} })
  await route.stack.at(-1)!.handle(req, res, () => {})
  return res
}

const assignmentRow = (over: Record<string, unknown> = {}) => ({ title: 'Essay', blind: false, mode: 'assignment', policy: null, lockAt: null, questions: null, aiEnabled: true, aiLevel: 'coach', ...over })

beforeEach(async () => {
  state.queries = []
  state.logs = []
  state.resolve = () => []
  ;(await import('../server/lib/sealedEventCounts')).clearEventCountCache()
})
afterEach(() => { vi.useRealTimers() })

describe('coding assignments on the writing pages (item 3)', { timeout: 60_000 }, () => {
  beforeEach(() => {
    state.resolve = (q) => (q.table === 'assignments' ? [assignmentRow({ mode: 'code' })] : [])
  })

  it('the submissions list answers 409 code_assignment without reading sessions', async () => {
    const res = await call('/sessions', { query: { assignmentId: AID } })
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual({ code: 'code_assignment', error: 'This is a coding assignment. Its attempts are on its own page.' })
    expect(state.queries.some((q) => q.table === 'sessions')).toBe(false)
  })

  it.each(['/export.csv', '/export-package.zip', '/export-raw.json'])('%s answers 409 and writes no export audit', async (path) => {
    const res = await call(path, { query: { assignmentId: AID } })
    expect(res.statusCode).toBe(409)
    expect((res.body as { code: string }).code).toBe('code_assignment')
    expect(state.logs.filter((l) => l.msg === 'data_exported')).toEqual([])
  })

  it('a writing assignment still exports and audits', async () => {
    state.resolve = (q) => (q.table === 'assignments' ? [assignmentRow()] : [])
    const res = await call('/export.csv', { query: { assignmentId: AID } })
    expect(res.statusCode).toBe(200)
    expect(state.logs.filter((l) => l.msg === 'data_exported')).toHaveLength(1)
  })
})

describe('a malformed assignmentId (item 12)', { timeout: 60_000 }, () => {
  it.each(['/sessions', '/export.csv', '/export-package.zip', '/export-raw.json'])('%s answers 400 invalid_id before any query', async (path) => {
    const res = await call(path, { query: { assignmentId: `${AID.slice(0, 20)}` } })
    expect(res.statusCode).toBe(400)
    expect(res.body).toEqual({ error: 'invalid assignmentId', code: 'invalid_id' })
    expect(state.queries).toEqual([])
    expect(state.logs.filter((l) => l.msg === 'data_exported')).toEqual([])
  })

  it('the admin unassigned bucket is still accepted', async () => {
    const res = await call('/sessions', { query: { assignmentId: 'unassigned' }, user: { id: 'adm', role: 'instructor', handle: process.env.ADMIN_HANDLE ?? 'pilot-instructor' } })
    expect(res.statusCode).toBe(200)
  })
})

describe('dashboard order (item 5)', { timeout: 60_000 }, () => {
  it('puts an active coding lab above a writing assignment touched earlier', async () => {
    state.resolve = (q) => q.table === 'assignments'
      ? [
          // SQL order: writing first (its sessions are newer than the lab's creation).
          { id: 'w', title: 'Writing', mode: 'assignment', students: 3, sessions: 3, submitted: 1, lastActivity: '2026-11-19T09:00:00.000Z', createdAt: '2026-09-01T00:00:00.000Z', canvasCourseId: null },
          { id: 'c', title: 'Lab', mode: 'code', students: 0, sessions: 0, submitted: 0, lastActivity: null, createdAt: '2026-08-01T00:00:00.000Z', canvasCourseId: null },
          { id: 'old', title: 'Old', mode: 'assignment', students: 0, sessions: 0, submitted: 0, lastActivity: null, createdAt: '2026-07-01T00:00:00.000Z', canvasCourseId: null },
        ]
      : []
    const res = await call('/assignments')
    const ids = (res.body as { assignments: Array<{ id: string }> }).assignments.map((a) => a.id)
    expect(ids).toEqual(['c', 'w', 'old'])
  })
})

const NOW = new Date('2026-11-20T12:00:00.000Z').getTime()
type FakeSession = { id: string; submittedAt: Date | null; deadlineAt?: Date | null; autoSubmitted?: boolean | null; trueEvents: number }

/** Answers the list route like Postgres would: the event_counts CTE counts
 *  only the sessions its WHERE admits (a `not in` leaves cached ones out). */
function listDb(sessions: FakeSession[], assignment = assignmentRow()) {
  state.resolve = (q) => {
    if (q.table === 'assignments') return [assignment]
    if (q.table === 'sessions' && q.ctes.length === 0) return sessions.map((s) => ({ id: s.id, submittedAt: s.submittedAt }))
    if (q.table === 'sessions' && q.ctes.length) {
      const cte = q.ctes.find((c) => c.name === 'event_counts')!.q
      const excluded = /not in/i.test(cte.where!.sql) ? new Set(cte.where!.params) : new Set()
      return sessions.map((s, i) => {
        const counted = !excluded.has(s.id)
        return {
          id: s.id, title: 't', startedAt: new Date(NOW - 3_600_000), lastSeenAt: new Date(NOW - i * 1000), submittedAt: s.submittedAt,
          deadlineAt: s.deadlineAt ?? null, userId: `u-${s.id}`, assignmentId: AID, userHandle: 'h', userName: 'n',
          eventCount: counted ? s.trueEvents : 0, pasteCount: counted ? 1 : 0, lateEvents: 0, lateArrivals: 0, lateStampedArrived: 0,
          detectionScore: null, autoSubmitted: s.submittedAt ? (s.autoSubmitted ?? false) : null, replayMismatch: null,
          categoryWords: null, categoryChars: null,
        }
      })
    }
    if (q.table === 'events') {
      const ids = new Set(q.where!.params)
      return sessions.filter((s) => ids.has(s.id)).map((s) => ({ sessionId: s.id, n: s.trueEvents, pasteCount: 1, lateCount: 0, lateArrivedCount: 0, lateStampedArrivedCount: 0 }))
    }
    return []
  }
}
const rowsOf = (res: FakeRes) => (res.body as { sessions: Array<Record<string, unknown>> }).sessions
const eventCte = () => state.queries.filter((q) => q.ctes.length).at(-1)!.ctes.find((c) => c.name === 'event_counts')!.q

describe('sealed event counts cache (item 45)', { timeout: 60_000 }, () => {
  beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['Date'] }) })

  it('serves a sealed attempt from the cache on the next load, and never an unsealed one', async () => {
    const sessions: FakeSession[] = [
      { id: '00000000-0000-4000-8000-00000000000a', submittedAt: new Date(NOW - 10 * 60_000), trueEvents: 500 },
      { id: '00000000-0000-4000-8000-00000000000b', submittedAt: null, trueEvents: 20 },
    ]
    listDb(sessions)
    const first = await call('/sessions', { query: { assignmentId: AID } })
    expect(eventCte().where!.sql).not.toMatch(/not in/i)
    expect(rowsOf(first).map((r) => r.eventCount)).toEqual([500, 20])

    // The unsealed student keeps typing; the sealed one cannot.
    sessions[1].trueEvents = 35
    const second = await call('/sessions', { query: { assignmentId: AID } })
    const cte = eventCte()
    expect(cte.where!.sql).toMatch(/not in/i)
    expect(cte.where!.params).toContain(sessions[0].id)
    expect(cte.where!.params).not.toContain(sessions[1].id)
    expect(rowsOf(second).map((r) => [r.id, r.eventCount])).toEqual([[sessions[0].id, 500], [sessions[1].id, 35]])
  })

  it('does not cache an attempt sealed moments ago', async () => {
    const sessions: FakeSession[] = [{ id: '00000000-0000-4000-8000-00000000000c', submittedAt: new Date(NOW - 5_000), trueEvents: 10 }]
    listDb(sessions)
    await call('/sessions', { query: { assignmentId: AID } })
    sessions[0].trueEvents = 11 // a batch that raced the seal
    const res = await call('/sessions', { query: { assignmentId: AID } })
    expect(eventCte().where!.sql).not.toMatch(/not in/i)
    expect(rowsOf(res)[0].eventCount).toBe(11)
  })

  it('a deleted attempt never comes back from the cache', async () => {
    const sessions: FakeSession[] = [
      { id: '00000000-0000-4000-8000-00000000000d', submittedAt: new Date(NOW - 10 * 60_000), trueEvents: 7 },
      { id: '00000000-0000-4000-8000-00000000000e', submittedAt: new Date(NOW - 10 * 60_000), trueEvents: 9 },
    ]
    listDb(sessions)
    await call('/sessions', { query: { assignmentId: AID } })
    sessions.splice(0, 1) // staff deletion: the session row (and its events) are gone
    const res = await call('/sessions', { query: { assignmentId: AID } })
    expect(rowsOf(res).map((r) => r.id)).toEqual([sessions[0].id])
  })

  it('recounts rather than showing zero when the seal time no longer matches the cache', async () => {
    const id = '00000000-0000-4000-8000-00000000000f'
    const sessions: FakeSession[] = [{ id, submittedAt: new Date(NOW - 10 * 60_000), trueEvents: 4 }]
    listDb(sessions)
    await call('/sessions', { query: { assignmentId: AID } })
    // The pre-read sees the old seal (cached, left out of the scan); the
    // list row carries a different one.
    const resolve = state.resolve
    state.resolve = (q) => {
      const rows = resolve(q) as Array<Record<string, unknown>>
      if (q.table === 'sessions' && q.ctes.length) return rows.map((r) => ({ ...r, submittedAt: new Date(NOW - 9 * 60_000) }))
      return rows
    }
    sessions[0].trueEvents = 6
    const res = await call('/sessions', { query: { assignmentId: AID } })
    expect(rowsOf(res)[0].eventCount).toBe(6)
  })
})

describe('list scope and new fields (items 24, 29, 46)', { timeout: 60_000 }, () => {
  beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['Date'] }) })

  it('cat_comp is scoped to the assignment, like event_counts', async () => {
    listDb([])
    await call('/sessions', { query: { assignmentId: AID } })
    const main = state.queries.filter((q) => q.ctes.length).at(-1)!
    const cat = main.ctes.find((c) => c.name === 'cat_comp')!.q
    expect(cat.joins).toContain('sessions')
    expect(cat.where!.sql).toMatch(/"sessions"\."assignment_id" = \$1/)
    expect(cat.where!.params).toEqual([AID])
  })

  it('rows carry timeUp and the assignment close', async () => {
    const deadline = new Date(NOW - 20 * 60_000)
    listDb([
      { id: '00000000-0000-4000-8000-000000000011', submittedAt: new Date(deadline.getTime() + 200), deadlineAt: deadline, trueEvents: 1 },
      { id: '00000000-0000-4000-8000-000000000012', submittedAt: new Date(deadline.getTime() - 60_000), deadlineAt: deadline, trueEvents: 1 },
      { id: '00000000-0000-4000-8000-000000000013', submittedAt: new Date(deadline.getTime() + 90_000), deadlineAt: deadline, autoSubmitted: true, trueEvents: 1 },
      { id: '00000000-0000-4000-8000-000000000014', submittedAt: null, deadlineAt: deadline, trueEvents: 1 },
    ], assignmentRow({ lockAt: new Date('2026-11-20T15:00:00.000Z') }))
    const res = await call('/sessions', { query: { assignmentId: AID } })
    const rows = rowsOf(res)
    expect(rows.map((r) => r.timeUp)).toEqual([true, false, false, false])
    expect(new Set(rows.map((r) => r.assignmentLockAt))).toEqual(new Set(['2026-11-20T15:00:00.000Z']))
  })
})

describe('session report (items 24, 29, 41)', { timeout: 60_000 }, () => {
  const SID = '00000000-0000-4000-8000-0000000000b1'
  const deadline = new Date('2026-11-20T10:00:00.000Z')
  function detailDb(opts: { metas: Array<{ id: string; ts: number; hash: string; bytes: number }>; events: number[]; submission?: Record<string, unknown> | null }) {
    state.resolve = (q) => {
      if (q.table === 'sessions' && q.joins.includes('users')) {
        return [{ session: { id: SID, userId: 'u1', assignmentId: AID, deadlineAt: deadline, submittedAt: new Date(deadline.getTime() + 300) }, user: { handle: 'h', name: 'n' } }]
      }
      if (q.table === 'sessions') return [{ id: SID, startedAt: new Date(deadline.getTime() - 60_000), submittedAt: new Date(deadline.getTime() + 300) }]
      if (q.table === 'events') return opts.events.map((ts, i) => ({ id: i + 1, ts, source: 'input' }))
      if (q.table === 'snapshots' && q.fields.includes('hash')) return opts.metas
      if (q.table === 'snapshots') {
        const ids = new Set(q.where!.params)
        // Postgres returns them in any order; the route restores ts order.
        return opts.metas.filter((m) => ids.has(m.id)).reverse().map((m) => ({ id: m.id, ts: m.ts, content: { type: 'doc', h: m.hash } }))
      }
      if (q.table === 'submissions') return opts.submission === null ? [] : [opts.submission ?? { autoSubmitted: false }]
      if (q.table === 'assignments') return [assignmentRow({ lockAt: new Date('2026-11-20T10:00:00.000Z') })]
      return []
    }
  }
  const id = (n: number) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`

  it('drops identical snapshots with no edit between them, keeps the rest in order', async () => {
    detailDb({
      metas: [
        { id: id(1), ts: 1000, hash: 'empty', bytes: 40 },
        { id: id(2), ts: 31000, hash: 'empty', bytes: 40 }, // idle heartbeat: dropped
        { id: id(3), ts: 61000, hash: 'A', bytes: 90 },
        { id: id(4), ts: 91000, hash: 'A', bytes: 90 }, // idle: dropped
        { id: id(5), ts: 121000, hash: 'A', bytes: 90 }, // an edit (typed then deleted) since: kept
      ],
      events: [50000, 100000],
    })
    const res = await call('/sessions/:id', { params: { id: SID } })
    expect(res.statusCode).toBe(200)
    const body = res.body as { snapshots: Array<{ id: string }>; timeUp: boolean; assignmentLockAt: string | null }
    expect(body.snapshots.map((s) => s.id)).toEqual([id(1), id(3), id(5)])
    expect(body.timeUp).toBe(true)
    expect(body.assignmentLockAt).toBe('2026-11-20T10:00:00.000Z')
  })

  it('answers 413 report_too_large instead of loading hundreds of MB', async () => {
    detailDb({
      metas: Array.from({ length: 240 }, (_v, i) => ({ id: id(i % 100), ts: i * 30_000, hash: `h${i}`, bytes: 1_600_000 })),
      events: Array.from({ length: 240 }, (_v, i) => i * 30_000 + 1),
    })
    const res = await call('/sessions/:id', { params: { id: SID } })
    expect(res.statusCode).toBe(413)
    expect((res.body as { code: string }).code).toBe('report_too_large')
    expect(state.queries.some((q) => q.table === 'snapshots' && q.fields.includes('content'))).toBe(false)
  })

  it('a payload past what one JSON string can hold is a 413, not a 500', async () => {
    detailDb({ metas: [{ id: id(1), ts: 1000, hash: 'a', bytes: 10 }], events: [5] })
    class Huge extends FakeRes {
      calls = 0
      json(b: unknown) {
        // Express's res.json stringifies first: that is where V8 throws.
        if (this.calls++ === 0) throw new RangeError('Invalid string length')
        return super.json(b)
      }
    }
    const res = await call('/sessions/:id', { params: { id: SID }, res: new Huge() })
    expect(res.statusCode).toBe(413)
    expect((res.body as { code: string; error: string })).toEqual({ code: 'report_too_large', error: 'This report is too large to load. The recorded data is kept; nothing was deleted.' })
  })

  it('a sweeper seal is not timeUp', async () => {
    detailDb({ metas: [], events: [], submission: { autoSubmitted: true } })
    const res = await call('/sessions/:id', { params: { id: SID } })
    expect((res.body as { timeUp: boolean }).timeUp).toBe(false)
  })
})

// Silence unused-import lint in editors: these are used inside vi.mock factories.
void dialect; void getTableName; void is; void SQL; void Table

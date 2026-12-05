/** The SQL the instructor routes actually emit, through a real drizzle
 *  instance over a recording client (no Postgres here: each query's text and
 *  parameters are captured and answered with canned rows). This checks the
 *  statements' shape, not their execution; the DB-backed suites run them. */
import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getTableColumns } from 'drizzle-orm'

const rec = vi.hoisted(() => ({
  queries: [] as Array<{ text: string; values: unknown[] }>,
  answer: (_text: string): unknown[][] => [],
}))

vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const { drizzle } = await import('drizzle-orm/node-postgres')
  const client = {
    query: async (cfg: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
      const text = typeof cfg === 'string' ? cfg : cfg.text
      rec.queries.push({ text, values: (typeof cfg === 'string' ? values : cfg.values ?? values) ?? [] })
      const rows = rec.answer(text)
      return { rows, rowCount: rows.length, fields: [], command: 'SELECT' }
    },
  }
  return { db: drizzle(client as never, { schema }), schema, pool: {} }
})
vi.mock('../server/lib/assignmentAccess', async () => {
  const { sql } = await import('drizzle-orm')
  return { ownsAssignment: async () => true, accessibleAssignmentsWhere: () => sql`true` }
})
vi.mock('../server/lib/heavy', () => ({ runHeavy: vi.fn() }))
vi.mock('../server/lib/log', () => ({ log: { info: () => {}, warn: () => {}, error: () => {} } }))

const AID = '00000000-0000-4000-8000-0000000000a1'
const SID = '00000000-0000-4000-8000-0000000000b1'
const teacher = { id: '00000000-0000-4000-8000-0000000000c1', role: 'instructor', handle: 'teacher' }

class FakeRes extends EventEmitter {
  statusCode = 200; headersSent = false; destroyed = false; writableEnded = false
  locals: Record<string, unknown> = {}
  body: unknown
  setHeader() { return this }
  removeHeader() { return this }
  status(n: number) { this.statusCode = n; return this }
  json(b: unknown) { this.body = b; this.headersSent = true; return this }
  send(b: unknown) { this.body = b; this.headersSent = true; return this }
  write() { return true }
  end() { return this }
  destroy() { this.destroyed = true; return this }
}
type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }
async function call(path: string, opts: { query?: Record<string, string>; params?: Record<string, string> } = {}) {
  const router = (await import('../server/routes/instructor')).default as unknown as { stack: Layer[] }
  const route = router.stack.find((l) => l.route?.path === path && l.route.methods.get)!.route!
  const res = new FakeRes()
  const req = Object.assign(new EventEmitter(), { method: 'GET', query: opts.query ?? {}, params: opts.params ?? {}, user: teacher, ip: '127.0.0.1', get: () => undefined, headers: {} })
  await route.stack.at(-1)!.handle(req, res, () => {})
  return res
}
const flat = (s: string) => s.replace(/\s+/g, ' ')
const find = (re: RegExp) => rec.queries.filter((q) => re.test(flat(q.text)))

beforeEach(async () => {
  rec.queries = []
  rec.answer = () => []
  ;(await import('../server/lib/sealedEventCounts')).clearEventCountCache()
})

describe('emitted SQL', { timeout: 60_000 }, () => {
  it('the list scopes cat_comp and event_counts to the assignment', async () => {
    const res = await call('/sessions', { query: { assignmentId: AID } })
    expect(res.statusCode).toBe(200)
    const [main] = find(/^with "event_counts"/)
    expect(main).toBeTruthy()
    const text = flat(main.text)
    const cat = text.slice(text.indexOf('"cat_comp" as ('), text.indexOf(') select'))
    expect(cat).toMatch(/from "session_category_metrics" inner join "sessions" on "sessions"\."id" = "session_category_metrics"\."session_id" where "sessions"\."assignment_id" = \$\d+ group by/)
    const ev = text.slice(text.indexOf('"event_counts" as ('), text.indexOf('"cat_comp" as ('))
    expect(ev).toMatch(/where \(?"sessions"\."assignment_id" = \$\d+\)? group by/)
    expect(ev).not.toMatch(/"sessions"\."id" not in/)
    // The seal times are read first, scoped the same way.
    expect(find(/^select "id", "submitted_at" from "sessions" where "sessions"\."assignment_id" = \$1 limit \$2$/)).toHaveLength(1)
  })

  it('a cached sealed attempt is left out of event_counts with not in', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-20T12:00:00Z'), toFake: ['Date'] })
    try {
      const sealed = '00000000-0000-4000-8000-0000000000d1'
      const at = '2026-11-20 11:00:00.123456+00'
      const cols = ['id', 'title', 'startedAt', 'lastSeenAt', 'submittedAt', 'deadlineAt', 'userId', 'assignmentId', 'userHandle', 'userName', 'eventCount', 'pasteCount', 'lateEvents', 'lateArrivals', 'lateStampedArrived', 'detectionScore', 'autoSubmitted', 'replayMismatch', 'categoryWords', 'categoryChars']
      const row: Record<string, unknown> = { id: sealed, title: 't', startedAt: at, lastSeenAt: at, submittedAt: at, deadlineAt: null, userId: teacher.id, assignmentId: AID, userHandle: 'h', userName: 'n', eventCount: 12, pasteCount: 0, lateEvents: 0, lateArrivals: 0, lateStampedArrived: 0, detectionScore: null, autoSubmitted: false, replayMismatch: null, categoryWords: null, categoryChars: null }
      rec.answer = (text) => {
        if (/^select "id", "submitted_at" from "sessions"/.test(flat(text))) return [[sealed, at]]
        if (/^with "event_counts"/.test(flat(text))) return [cols.map((c) => row[c])]
        return []
      }
      await call('/sessions', { query: { assignmentId: AID } })
      rec.queries = []
      row.eventCount = 0 // what the scan gives a session it left out
      const res = await call('/sessions', { query: { assignmentId: AID } })
      const [main] = find(/^with "event_counts"/)
      const text = flat(main.text)
      const ev = text.slice(text.indexOf('"event_counts" as ('), text.indexOf('"cat_comp" as ('))
      expect(ev).toMatch(/"sessions"\."id" not in \(\$\d+\)/)
      expect(main.values).toContain(sealed)
      expect((res.body as { sessions: Array<{ eventCount: number }> }).sessions[0].eventCount).toBe(12)
    } finally { vi.useRealTimers() }
  })

  it('the report reads snapshot hashes and sizes, then only the kept contents', async () => {
    const sessionCols = Object.keys(getTableColumns((await import('../server/db/schema')).sessions))
    rec.answer = (text) => {
      const t = flat(text)
      if (/from "sessions" inner join "users"/.test(t)) {
        const s: Record<string, unknown> = { id: SID, userId: teacher.id, assignmentId: null, title: 't', startedAt: '2026-11-20 10:00:00+00', lastSeenAt: '2026-11-20 10:00:00+00' }
        return [[...sessionCols.map((c) => s[c] ?? null), 'h', 'n']]
      }
      if (/md5\(("snapshots"\.)?"content"::text\)/.test(t)) return [['00000000-0000-4000-8000-0000000000e1', 1000, 'abc', 40], ['00000000-0000-4000-8000-0000000000e2', 2000, 'abc', 40]]
      return []
    }
    const res = await call('/sessions/:id', { params: { id: SID } })
    expect(res.statusCode).toBe(200)
    const [meta] = find(/md5\(("snapshots"\.)?"content"::text\)/)
    expect(flat(meta.text)).toMatch(/^select "id", "ts", md5\("content"::text\), octet_length\("content"::text\)::bigint from "snapshots" where "snapshots"\."session_id" = \$1 order by "snapshots"\."ts" asc$/)
    const content = find(/^select "id", "ts", "content" from "snapshots"/)
    expect(content).toHaveLength(1)
    expect(flat(content[0].text)).toMatch(/where \("snapshots"\."session_id" = \$1 and "snapshots"\."id" in \(\$2\)\)$/)
    expect(content[0].values).toEqual([SID, '00000000-0000-4000-8000-0000000000e1'])
  })

  it('the class CSV scopes cat_agg to the assignment and reads the deadline', async () => {
    rec.answer = (text) => {
      const t = flat(text)
      if (/^select "title", "mode" from "assignments"/.test(t)) return [['Essay', 'assignment']]
      if (/^select "title", "blind", "policy" from "assignments"/.test(t)) return [['Essay', false, null]]
      return []
    }
    const res = await call('/export.csv', { query: { assignmentId: AID } })
    expect(res.statusCode).toBe(200)
    const [main] = find(/^with "event_agg"/)
    const text = flat(main.text)
    const cat = text.slice(text.indexOf('"cat_agg" as ('), text.indexOf(') select'))
    expect(cat).toMatch(/from "session_category_metrics" inner join "sessions" on "sessions"\."id" = "session_category_metrics"\."session_id" where "sessions"\."assignment_id" = \$\d+ group by/)
    expect(text).toMatch(/"sessions"\."deadline_at"/)
  })

  it('the class CSV hands summaryCsv the characters and the assignment policy (review_priority)', async () => {
    // One attempt: 98 words, 15% of its characters uncited paste. "Some"
    // under the default policy; "Elevated" under this assignment's policy
    // (likelyAt 0.1). Words alone (8 of 98) would say "Some" either way.
    const row = {
      sessionId: SID, userId: teacher.id, name: 'Ada', startedAt: '2026-09-01T12:00:00Z', submittedAt: '2026-09-01T12:30:00Z',
      deadlineAt: null, autoSubmitted: false, replayMismatch: false, detectionScore: null,
      eventCount: 10, pasteCount: 1, aiInserts: 0, focusLosses: 0, attentionEvents: 0, attentionMarked: 0, lateEvents: 0, lateArrivals: 0,
      typedChars: 850, pasteChars: 150, typedWords: 90, wpm: 30, activeMs: 600000, elapsedMs: 1800000, revisions: 1, sittings: 1,
      catWords: { typed: 90, internal_ai: 0, external_attributed: 0, external_unattributed: 8 },
      catChars: { typed: 850, internal_ai: 0, external_attributed: 0, external_unattributed: 150 },
      catEngineVersion: 3, aiCondition: 'off', noticeVersion: 1, noticeMode: 'acknowledged', noticeVariant: 'off',
    }
    rec.answer = (text) => {
      const t = flat(text)
      if (/^select "title", "mode" from "assignments"/.test(t)) return [['Essay', 'assignment']]
      if (/^select "title", "blind", "policy" from "assignments"/.test(t)) return [['Essay', false, { likelyAt: 0.1 }]]
      if (/^with "event_agg"/.test(t)) return [Object.values(row)]
      return []
    }
    const res = await call('/export.csv', { query: { assignmentId: AID } })
    expect(res.statusCode).toBe(200)
    const [head, line] = String(res.body).replace(/^\ufeff/, '').split('\r\n')
    const cells = Object.fromEntries(head.split(',').map((h, i) => [h, line.split(',')[i]]))
    expect(cells.session_id).toBe(SID)
    expect(cells.words_external_uncited).toBe('8')
    expect(cells.pct_external_uncited).toBe('15.0')
    expect(cells.review_priority).toBe('Elevated uncited paste')
    const cat = flat(find(/^with "event_agg"/)[0].text)
    expect(cat).toContain('jsonb_object_agg("session_category_metrics"."category", "session_category_metrics"."chars")')
  })

  it('the dashboard selects created_at for the in-process sort', async () => {
    await call('/assignments')
    const [q] = find(/from "assignments" left join "sessions"/)
    expect(flat(q.text)).toMatch(/"assignments"\."created_at"/)
  })
})

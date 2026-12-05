/** Summary warm-ups before a seal (server/lib/codeAttempts.ts warmSummary) and the submit route
 *  that asks for them, against a DISPOSABLE local PostgreSQL database of its own,
 *  drafttrace_code_warm_test, made on DRAFTTRACE_CODE_TEST_URL's loopback server (as
 *  codeLaunch.test.ts does), so it never shares a schema with codeServer.test.ts. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import * as schema from '../server/db/schema'
import { WORKSPACE_FACTS } from '../src/lib/code/protocol'
import { ownTestDatabase, type OwnTestDb } from './helpers/ownTestDb'

const sharedUrl = process.env.DRAFTTRACE_CODE_TEST_URL
const DB_NAME = 'drafttrace_code_warm_test'

describe.skipIf(!sharedUrl)('summary warm-ups before a seal / real PostgreSQL', () => {
  let pool: pg.Pool
  let own: OwnTestDb | null = null
  let db: ReturnType<typeof drizzle<typeof schema>>
  let code: any
  let attempts: typeof import('../server/lib/codeAttempts')
  let owner: typeof schema.users.$inferSelect
  let token: string
  let assignmentId: string
  let sweepDefaults: typeof import('../server/lib/codeAttempts').SWEEP
  let n = 0

  async function invoke(method: string, path: string, opts: { body?: unknown; params?: Record<string, string>; user?: unknown; arrivedAt?: number } = {}) {
    const route = code.stack.find((s: any) => s.route?.path === path && s.route.methods[method]).route
    const res: any = {
      statusCode: 200, body: undefined as any,
      status(c: number) { this.statusCode = c; return this },
      json(body: unknown) { this.body = body; return this },
      send(body: unknown) { this.body = body; return this },
      setHeader() {}, cookie() {},
    }
    // Only the handler: the per-student rate limit in front of it is not exercised here.
    await route.stack.at(-1).handle({ body: opts.body ?? {}, params: opts.params ?? {}, user: opts.user, query: {}, secure: false, ip: '127.0.0.1', arrivedAt: opts.arrivedAt }, res, () => {})
    return res
  }
  async function startAndClaim() {
    const [user] = await db.insert(schema.users).values({ handle: `quiz-warm${String(++n).padStart(5, '0')}`, role: 'student', name: `Student ${n}` }).returning()
    const started = await invoke('post', '/entry/:token/start', { params: { token }, user })
    expect(started.statusCode).toBe(200)
    const id = started.body.attemptId as string
    const claim = await invoke('post', '/attempts/:id/claim', { params: { id }, user })
    expect(claim.statusCode).toBe(200)
    return { id, writer: claim.body.writer as string, user }
  }
  /** `typed` one-character inserts at the end of main.py, then an outside paste the workspace noted
   *  ("in-files"), so a warm-up both replays and makes the note checks. Returns the last seq. */
  async function record(ids: string[], typed: number): Promise<number> {
    const f = WORKSPACE_FACTS['in-files']
    await pool.query(`
      insert into code_events (attempt_id, seq, type, ts, data)
      select a, g, 'edit', 1000 + g, jsonb_build_object('file', 'main.py', 'changes', jsonb_build_array(jsonb_build_object('o', g - 1, 'r', '', 't', 'y')), 'cause', '{"kind":"type"}'::jsonb)
        from unnest($1::uuid[]) a, generate_series(1, $2::int) g
      union all select a, $2::int + 1, 'edit', 1001 + $2::int, '{"file":"main.py","changes":[{"o":0,"r":"","t":"yyyyyyyy"}],"cause":{"kind":"paste.external"}}'::jsonb from unnest($1::uuid[]) a
      union all select a, $2::int + 2, 'note', 1002 + $2::int, jsonb_build_object('by', 'workspace', 'fact', 'in-files', 'ref', $2::int + 1, 'kind', $3::text, 'text', $4::text) from unnest($1::uuid[]) a`,
      [ids, typed, f.kind, f.text])
    await pool.query(`update code_attempts set last_seq = $2 where id = any($1::uuid[])`, [ids, typed + 2])
    return typed + 2
  }
  /** Few events (quick to load) that are slow to replay: edits scattered over a large file. */
  async function scattered(ids: string[], edits: number): Promise<number> {
    await pool.query(`update code_attempts set starter = $2::jsonb where id = any($1::uuid[])`, [ids, JSON.stringify({ 'main.py': 'y'.repeat(150_000), 'notes.txt': 'hint\n' })])
    await pool.query(`
      insert into code_events (attempt_id, seq, type, ts, data)
      select a, g, 'edit', 1000 + g, jsonb_build_object('file', 'main.py', 'changes', jsonb_build_array(jsonb_build_object('o', ((g::bigint - 1) * 7919) % 149999, 'r', 'y', 't', 'y')), 'cause', '{"kind":"type"}'::jsonb)
        from unnest($1::uuid[]) a, generate_series(1, $2::int) g`, [ids, edits])
    await pool.query(`update code_attempts set last_seq = $2 where id = any($1::uuid[])`, [ids, edits])
    return edits
  }
  const submit = (a: { id: string; writer: string; user: unknown }, body: Record<string, unknown>, arrivedAt?: number) =>
    invoke('post', '/attempts/:id/submit', { params: { id: a.id }, body: { writer: a.writer, ...body }, user: a.user, arrivedAt })
  const until = async (cond: () => boolean | Promise<boolean>, what: string, ms = 60_000) => {
    const t0 = Date.now()
    while (!(await cond())) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
      await new Promise((r) => setTimeout(r, 1))
    }
  }
  /** `work`, or an error if it has not ended within `ms`: a test that would otherwise wait for ever fails. */
  const within = <T,>(work: Promise<T>, what: string, ms = 30_000) =>
    Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what} did not end within ${ms} ms`)), ms).unref())])
  /** Holds the warm-ups of `ids` in their lanes (once they get one) until each is released.
   *  `started` lists every warm-up's attempt as it gets its lane. */
  let started: string[] = []
  function hold(ids: string[]): (id: string) => void {
    const gates = new Map(ids.map((id) => {
      let open!: () => void
      const shut = new Promise<void>((r) => { open = r })
      return [id, { shut, open }] as const
    }))
    attempts.warmTestHooks.inLane = (id) => { started.push(id); return gates.get(id)?.shut }
    return (id) => gates.get(id)!.open()
  }
  /** Later arrivals that finished first, per entry of `order` (indices in arrival order). */
  const overtakes = (order: number[]) => order.map((i, k) => order.slice(0, k).filter((j) => j > i).length)
  const counts = () => ({
    warmups: attempts.warmStats.runs,
    noteChecks: attempts.noteCheckStats.runs,
    fullReplays: attempts.replayStats.full,
    sealFullReplays: attempts.replayStats.sealFull,
    sealNoteChecks: attempts.replayStats.sealNoteChecks,
  })
  /** The longest the event loop went without running a 5 ms timer, while `work` ran. */
  async function lagDuring<T>(work: Promise<T>): Promise<{ value: T; lagMs: number }> {
    let lag = 0
    let last = performance.now()
    const t = setInterval(() => { const now = performance.now(); lag = Math.max(lag, now - last - 5); last = now }, 5)
    try {
      return { value: await work, lagMs: lag }
    } finally {
      clearInterval(t)
    }
  }

  beforeAll(async () => {
    // This run's own database (helpers/ownTestDb.ts), dropped in afterAll.
    own = await ownTestDatabase(sharedUrl!, DB_NAME)
    pool = new pg.Pool({ connectionString: own.url, max: 10 })
    await pool.query('drop schema public cascade; create schema public')
    for (const file of (await readdir('drizzle')).filter((f) => f.endsWith('.sql')).sort()) await pool.query(await readFile(`drizzle/${file}`, 'utf8'))
    db = drizzle(pool, { schema })
    vi.doMock('../server/db/client', () => ({ db, schema, pool }))
    vi.doMock('../server/lib/heavy', () => ({ runHeavy: vi.fn() }))
    code = (await import('../server/routes/code')).default
    attempts = await import('../server/lib/codeAttempts')
    sweepDefaults = { ...attempts.SWEEP }
  }, 60_000)

  beforeEach(async () => {
    await pool.query('truncate users, assignments, code_configs, code_attempts, code_events, code_runs, code_submissions, course_memberships cascade')
    attempts.resetLiveSummaries()
    Object.assign(attempts.warmStats, { runs: 0, overran: 0, skipped: 0, maxRunning: 0, maxLongRunning: 0 })
    Object.assign(attempts.sweepStats, { warming: 0, maxWarming: 0 })
    Object.assign(attempts.noteCheckStats, { runs: 0, maxRunning: 0 })
    Object.assign(attempts.replayStats, { full: 0, events: 0, sealFull: 0, sealNoteChecks: 0, maxRunning: 0 })
    ;[owner] = await db.insert(schema.users).values({ handle: 'instr_warm', role: 'instructor', name: 'Owner' }).returning()
    const created = await invoke('post', '/assignments', {
      user: owner,
      body: { title: 'Sum two numbers', instructions: 'Read two ints, print the sum.', language: 'python', entry: 'main.py',
        starter: { 'main.py': '', 'notes.txt': 'hint\n' }, published: true, tests: [{ name: 'sample', stdin: '1\n2\n', expected: '3\n' }] },
    })
    expect(created.statusCode).toBe(200)
    token = created.body.assignment.entryToken
    assignmentId = created.body.assignment.id
  }, 30_000)

  afterEach(() => {
    vi.restoreAllMocks()
    Object.assign(attempts.WARM, attempts.WARM_DEFAULTS)
    Object.assign(attempts.SWEEP, sweepDefaults)
    attempts.sweepTestHooks.sealed = undefined
    attempts.warmTestHooks.inLane = undefined
    attempts.warmTestHooks.notePause = undefined
    started = []
  })

  afterAll(async () => {
    await pool?.end()
    await own?.drop()
  })

  it('submits another tab would refuse, or that are not up to date, cost no replay and no note check, however many come at once', async () => {
    const a = await startAndClaim()
    const last = await record([a.id], 3_000)
    const replies = await Promise.all([
      ...Array.from({ length: 8 }, () => submit({ ...a, writer: 'another-tab' }, { lastSeq: last })),
      ...Array.from({ length: 8 }, () => submit(a, { lastSeq: last - 1 })),
    ])
    expect(replies.map((r) => r.body.code)).toEqual([...Array(8).fill('writer_superseded'), ...Array(8).fill('unsent')])
    expect(counts()).toEqual({ warmups: 0, noteChecks: 0, fullReplays: 0, sealFullReplays: 0, sealNoteChecks: 0 })
  })

  it('submits refused for their time (automatic before time is up, after the close) cost no replay either', async () => {
    const a = await startAndClaim()
    const last = await record([a.id], 3_000)
    const early = await Promise.all(Array.from({ length: 6 }, () => submit(a, { lastSeq: last, auto: true })))
    expect(early.map((r) => r.body.code)).toEqual(Array(6).fill('not_due'))
    await db.update(schema.assignments).set({ lockAt: new Date(Date.now() - 16 * 60_000) }).where(eq(schema.assignments.id, assignmentId))
    const closed = await Promise.all(Array.from({ length: 6 }, () => submit(a, { lastSeq: last })))
    expect(closed.map((r) => r.statusCode)).toEqual(Array(6).fill(403))
    expect(counts()).toEqual({ warmups: 0, noteChecks: 0, fullReplays: 0, sealFullReplays: 0, sealNoteChecks: 0 })
  })

  it('the same submit sent many times at once replays and checks the record once, before the lock', async () => {
    const a = await startAndClaim()
    const last = await record([a.id], 20_000)
    const replies = await Promise.all(Array.from({ length: 8 }, () => submit(a, { lastSeq: last, reflection: 'mine' })))
    expect(replies.map((r) => r.statusCode)).toEqual(Array(8).fill(200))
    expect(replies.filter((r) => r.body.already === false)).toHaveLength(1)
    expect(counts()).toEqual({ warmups: 1, noteChecks: 1, fullReplays: 1, sealFullReplays: 0, sealNoteChecks: 0 })
    const [sub] = await db.select().from(schema.codeSubmissions).where(eq(schema.codeSubmissions.attemptId, a.id))
    expect(sub).toMatchObject({ reflection: 'mine', autoSubmitted: false })
    expect((sub.summary as any).workspaceNotes).toEqual({ held: 1, notHeld: 0, unknown: 0 })
  }, 60_000)

  it('a class submitting at once never has more than two warm-ups replaying, and the server keeps answering', async () => {
    const as = []
    for (let i = 0; i < 12; i++) as.push(await startAndClaim())
    const last = await record(as.map((a) => a.id), 15_000)
    const { value: replies, lagMs } = await lagDuring(Promise.all(as.map((a) => submit(a, { lastSeq: last }))))
    expect(replies.map((r) => r.statusCode)).toEqual(Array(12).fill(200))
    expect(counts()).toEqual({ warmups: 12, noteChecks: 12, fullReplays: 12, sealFullReplays: 0, sealNoteChecks: 0 })
    expect(attempts.warmStats.maxRunning).toBe(2)
    expect(attempts.replayStats.maxRunning).toBeLessThanOrEqual(2)
    expect(attempts.noteCheckStats.maxRunning).toBeLessThanOrEqual(2)
    // A few ms on a quiet machine; generous for a slow shared runner.
    expect(lagMs).toBeLessThan(1_000)
  }, 120_000)

  it('a submit that arrived on time is judged on time, however long it waited for its turn', async () => {
    const a = await startAndClaim()
    const last = await record([a.id], 3_000)
    await db.update(schema.codeAttempts).set({ deadlineAt: new Date(Date.now() + 1_000) }).where(eq(schema.codeAttempts.id, a.id))
    const realNow = Date.now
    const pending = submit(a, { lastSeq: last, reflection: 'my reflection' })
    // While it waits, three minutes pass: past the deadline and its two-minute grace.
    const later = realNow() + 3 * 60_000
    vi.spyOn(Date, 'now').mockImplementation(() => later)
    const r = await pending
    expect(r.statusCode).toBe(200)
    expect(r.body).toEqual({ submitted: true, already: false })
    const [sub] = await db.select().from(schema.codeSubmissions).where(eq(schema.codeSubmissions.attemptId, a.id))
    expect(sub).toMatchObject({ reflection: 'my reflection', autoSubmitted: false })
    // And it is kept as submitted when it arrived, before the limit, not when it was sealed.
    const [row] = await db.select({ submittedAt: schema.codeAttempts.submittedAt, deadlineAt: schema.codeAttempts.deadlineAt }).from(schema.codeAttempts).where(eq(schema.codeAttempts.id, a.id))
    expect(row.submittedAt!.getTime()).toBeLessThan(row.deadlineAt!.getTime())
    const view = await invoke('get', '/attempts/:id/record', { params: { id: a.id }, user: a.user })
    expect(new Date(view.body.attempt.submittedAt).getTime()).toBe(row.submittedAt!.getTime())
    // A submit that arrives after the grace is still refused.
    const b = await startAndClaim()
    const lastB = await record([b.id], 10)
    await db.update(schema.codeAttempts).set({ deadlineAt: new Date(realNow() - 1_000) }).where(eq(schema.codeAttempts.id, b.id))
    expect((await submit(b, { lastSeq: lastB })).body.code).toBe('deadline_passed')
  })

  it('a submit that waited its turn is sealed as made when it arrived, and the page\'s own events just after the seal are not refused work', async () => {
    const a = await startAndClaim()
    const last = await record([a.id], 200)
    // Reached the server 15 s ago (it waited behind a class's submits), sealed now.
    const arrived = Date.now() - 15_000
    expect((await submit(a, { lastSeq: last }, arrived)).body).toEqual({ submitted: true, already: false })
    const [row] = await db.select({ submittedAt: schema.codeAttempts.submittedAt }).from(schema.codeAttempts).where(eq(schema.codeAttempts.id, a.id))
    expect(row.submittedAt!.getTime()).toBe(arrived)
    // The window losing focus as the Submitted screen opened: seconds after the seal, 15 s after the arrival.
    const events = await invoke('post', '/attempts/:id/events', { params: { id: a.id }, user: a.user,
      body: { writer: a.writer, events: [{ seq: last + 1, ts: 9_999_999, type: 'attention', state: 'blur' }] } })
    expect(events.statusCode).toBe(409)
    const view = await invoke('get', '/attempts/:id/record', { params: { id: a.id }, user: a.user })
    expect(view.body.refused).toBeNull()
  })

  // A copy sent again while the first still waits: test/codeSubmitTiming.test.ts (each copy is judged
  // at its own arrival; copies of one attempt go in the order they came).

  it('a long record does not hold up the submits behind it: one lane is kept for short records', async () => {
    // Long by event count (not by time): 8,000 events here.
    attempts.WARM.longEvents = 5_000
    const long = [await startAndClaim(), await startAndClaim(), await startAndClaim()]
    const lastLong = await scattered(long.map((a) => a.id), 8_000)
    const short = await startAndClaim()
    const lastShort = await record([short.id], 50)
    // The first long one stays in its lane until the test lets it go.
    const release = hold([long[0].id])
    const order: string[] = []
    // They reach the queue one after another: long0 takes the long lane, long1 and long2 wait.
    const longs: Array<Promise<any>> = []
    for (const [i, a] of long.entries()) {
      longs.push(submit(a, { lastSeq: lastLong }).then((r) => { order.push(`long${i}`); return r }))
      await until(() => attempts.warmStats.longRunning === 1 && attempts.warmStats.waiting === i, `long${i} queued`)
    }
    const s = await within(submit(short, { lastSeq: lastShort }), 'the short submit')
    order.push('short')
    release(long[0].id)
    const done = await Promise.all(longs)
    expect([s, ...done].map((r) => r.statusCode)).toEqual([200, 200, 200, 200])
    // The short one went through while the first long one held its lane; the long ones took the lane in the order they came.
    expect(order[0]).toBe('short')
    expect(started).toEqual([long[0].id, short.id, long[1].id, long[2].id])
    expect(attempts.warmStats.maxLongRunning).toBe(1)
    expect(attempts.warmStats.maxRunning).toBe(2)
    // Every seal still found its summary and note checks made before the lock.
    expect(counts()).toEqual({ warmups: 4, noteChecks: 1, fullReplays: 4, sealFullReplays: 0, sealNoteChecks: 0 })
    expect(attempts.warmStats).toMatchObject({ running: 0, longRunning: 0, waiting: 0 })
  }, 120_000)

  // Round 7 (zzReview7Warm.test.ts): ten records queued one after another, a paused warm-up was
  // overtaken by every later long arrival (order 0,3,4,5,6,7,8,9,1,2). Now they finish in order:
  // no later warm-up finishes before an earlier long one, and at most lanes - 1 before a short one
  // (two equal short ones started together may end either way round). The round-7 sizes (40,000
  // and 80,000 scattered edits) are kept; the second case holds the first in its lane for a while.
  for (const [edits, longEvents] of [[40_000, 50_000], [80_000, 50_000], [40_000, 5_000]] as const) {
    const kind = edits > longEvents ? 'long' : 'short'
    it(`ten equal ${kind} records (${edits.toLocaleString('en-US')} edits) queued one after another finish in the order they came`, async () => {
      attempts.WARM.longEvents = longEvents
      const as = []
      for (let i = 0; i < 10; i++) as.push(await startAndClaim())
      await scattered(as.map((a) => a.id), edits)
      if (edits === 80_000) attempts.warmTestHooks.inLane = (id) => (id === as[0].id ? new Promise((r) => setTimeout(r, 500)) : undefined)
      const order: number[] = []
      await Promise.all(as.map((a, i) => attempts.warmSummary(a.id, edits).then(() => { order.push(i) })))
      const ov = overtakes(order)
      expect(Math.max(...ov)).toBeLessThanOrEqual(kind === 'long' ? 0 : attempts.WARM.lanes - 1)
      expect(attempts.warmStats.maxLongRunning).toBe(kind === 'long' ? 1 : 0)
      expect(counts()).toMatchObject({ warmups: 10, fullReplays: 10 })
    }, 300_000)
  }

  it('mixed long and short records: the short ones never wait for a long replay, the long ones go in turn', async () => {
    attempts.WARM.longEvents = 5_000
    const as = []
    for (let i = 0; i < 8; i++) as.push(await startAndClaim())
    const longIdx = [0, 2, 4, 6]
    await scattered(longIdx.map((i) => as[i].id), 8_000)
    await record([1, 3, 5, 7].map((i) => as[i].id), 100)
    // The first long one stays in its lane until every short one is done: were a short one behind
    // it, this would never end.
    const release = hold([as[0].id])
    const order: number[] = []
    const warms = as.map((a, i) => attempts.warmSummary(a.id, longIdx.includes(i) ? 8_000 : 102).then(() => { order.push(i) }))
    await within(Promise.all([1, 3, 5, 7].map((i) => warms[i])), 'the short ones')
    release(as[0].id)
    await Promise.all(warms)
    // One lane for the short ones while a long one holds the other: one after another, as they came.
    expect(order).toEqual([1, 3, 5, 7, 0, 2, 4, 6])
    expect(attempts.warmStats.maxLongRunning).toBe(1)
  }, 300_000)

  it('the roster does not wait for a warm-up waiting its turn: that attempt is answered as pending', async () => {
    attempts.WARM.longEvents = 5_000
    const long = [await startAndClaim(), await startAndClaim()]
    const last = await scattered(long.map((a) => a.id), 8_000)
    const other = await startAndClaim()
    await record([other.id], 100)
    const release = hold([long[0].id])
    const warms = long.map((a) => attempts.warmSummary(a.id, last))
    // One long warm-up holds the long lane, the other waits for it.
    await until(() => attempts.warmStats.longRunning === 1 && attempts.warmStats.waiting === 1, 'one long running, one waiting')
    const roster = await within(invoke('get', '/assignments/:id/attempts', { params: { id: assignmentId }, user: owner }), 'the roster')
    release(long[0].id)
    await Promise.all(warms)
    const row = (id: string) => roster.body.attempts.find((x: any) => x.id === id)
    for (const a of long) expect(row(a.id)).toMatchObject({ summaryPending: true })
    expect(row(other.id)).toMatchObject({ summaryPending: false, summaryAsOfSeq: 102 })
    // Once warmed, the roster has them in full.
    const after = await invoke('get', '/assignments/:id/attempts', { params: { id: assignmentId }, user: owner })
    for (const a of long) expect(after.body.attempts.find((x: any) => x.id === a.id)).toMatchObject({ summaryPending: false, summaryAsOfSeq: last })
  }, 120_000)

  it('a warm-up of a record the roster is already bringing up to date waits for it without holding a lane', async () => {
    const a = await startAndClaim()
    const last = await record([a.id], 2_000)
    // The roster's refresh of this record (nothing cached yet: it reads the starter files first)
    // waits at that read until the test lets it go.
    const realSelect = db.select.bind(db)
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let held = 0
    vi.spyOn(db, 'select').mockImplementation(((...args: any[]) => {
      const b: any = (realSelect as any)(...args)
      if (Object.keys(args[0] ?? {}).join() !== 'starter') return b
      const from = b.from.bind(b)
      b.from = (...f: any[]) => {
        const q = from(...f)
        held++
        const then = q.then.bind(q)
        q.then = (ok: any, fail: any) => gate.then(() => then(ok, fail))
        return q
      }
      return b
    }) as any)
    // Loads of the whole event list (from the first event), by anyone.
    const realQuery = pg.Client.prototype.query
    let wholeLoads = 0
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: any, ...args: any[]) {
      const text = typeof args[0] === 'string' ? args[0] : args[0]?.text
      if (typeof text === 'string' && /from "code_events"/.test(text) && /order by/.test(text) && !/"seq" >/.test(text)) wholeLoads++
      return (realQuery as any).apply(this, args)
    } as any)
    const roster = invoke('get', '/assignments/:id/attempts', { params: { id: assignmentId }, user: owner })
    await until(() => held === 1, 'the roster refreshing the record')
    const warm = attempts.warmSummary(a.id, last)
    // However long the roster's refresh takes, the warm-up holds no lane and waits in no line.
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 2))
      expect(attempts.warmStats.running + attempts.warmStats.waiting).toBe(0)
    }
    release()
    await Promise.all([roster, warm])
    // The warm-up replayed nothing more: the roster's replay was the one.
    expect(counts()).toMatchObject({ warmups: 1, fullReplays: 1 })
    expect(held).toBe(1)
    // Nor did it keep the roster's event list while it waited: it loaded its own for its note
    // checks once in its lane (a warm-up waiting for a lane holds no record in memory).
    expect(wholeLoads).toBe(2)
  }, 120_000)

  it('a record view that joins a warm-up\'s note check waits for that check alone, not for the warm-ups queued behind it', async () => {
    attempts.WARM.longEvents = 5_000
    const a = await startAndClaim()
    const lastA = await record([a.id], 60_000)
    const queued = [await startAndClaim(), await startAndClaim()]
    const lastQ = await scattered(queued.map((q) => q.id), 8_000)
    // The warm-ups queued behind A stay in their lanes until the end of the test.
    const release = hold(queued.map((q) => q.id))
    // A's note check pauses once, until the view has been sent.
    let inCheck = false
    let viewSent!: () => void
    const sent = new Promise<void>((r) => { viewSent = r })
    attempts.warmTestHooks.notePause = async () => {
      if (!inCheck) { inCheck = true; await sent }
      await new Promise<void>((r) => setImmediate(r))
    }
    const warmA = attempts.warmSummary(a.id, lastA)
    const behind = queued.map((q) => attempts.warmSummary(q.id, lastQ))
    await until(() => inCheck, 'the warm-up checking notes')
    const view = invoke('get', '/attempts/:id/record', { params: { id: a.id }, user: a.user })
    viewSent()
    const v = await within(view, 'the record view')
    expect(v.statusCode).toBe(200)
    await warmA
    // It used the warm-up's check rather than making its own.
    expect(attempts.noteCheckStats.runs).toBe(1)
    for (const q of queued) release(q.id)
    await Promise.all(behind)
  }, 120_000)

  /* ───────── the sweep ───────── */

  it('a sweep pass is not started while one runs; one stuck in a seal past SWEEP.stuckMs does not stop the sweep: the next passes over the row it holds', async () => {
    const x = await startAndClaim()
    const y = await startAndClaim()
    await record([x.id, y.id], 10)
    // X has waited longest: first in every pass's order.
    await db.update(schema.codeAttempts).set({ deadlineAt: new Date(Date.now() - 2 * 3_600_000) }).where(eq(schema.codeAttempts.id, x.id))
    await db.update(schema.codeAttempts).set({ deadlineAt: new Date(Date.now() - 3_600_000) }).where(eq(schema.codeAttempts.id, y.id))
    // The first pass's seal of X stops before its commit, holding X's row lock (a query that never returns).
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let stuck = false
    attempts.sweepTestHooks.sealed = async (id) => {
      if (id !== x.id || stuck) return
      stuck = true
      await gate
    }
    const t0 = Date.now()
    const first = attempts.sweepTick(t0)
    expect(first).not.toBeNull()
    await until(() => stuck, 'the first pass stuck in its seal of X')
    // The timer fires again while it runs: no second pass.
    expect(attempts.sweepTick(t0 + 30_000)).toBeNull()
    expect(attempts.sweepTick(t0 + attempts.SWEEP.stuckMs - 1)).toBeNull()
    // Past SWEEP.stuckMs it is taken to be stuck and another starts beside it. It does not wait for
    // X's lock: it passes over X and seals Y.
    const second = attempts.sweepTick(t0 + attempts.SWEEP.stuckMs)
    expect(second).not.toBeNull()
    expect(await within(second!, 'the second pass')).toBe(1)
    const sealedNow = async (id: string) => (await db.select({ s: schema.codeAttempts.submittedAt }).from(schema.codeAttempts).where(eq(schema.codeAttempts.id, id)))[0].s
    expect(await sealedNow(y.id)).not.toBeNull()
    // Let go, the first commits X and finds Y sealed. Two passes at once are safe.
    release()
    expect(await first).toBe(1)
    expect(await db.select().from(schema.codeSubmissions)).toHaveLength(2)
    // Both over: the next tick starts a pass again.
    const third = attempts.sweepTick(t0 + 2 * attempts.SWEEP.stuckMs)
    expect(third).not.toBeNull()
    expect(await third).toBe(0)
  }, 60_000)

  /* ───────── a warm-up that never ends (round 8: R3, R4) ───────── */

  const sealedAt = async (id: string) => (await db.select({ s: schema.codeAttempts.submittedAt }).from(schema.codeAttempts).where(eq(schema.codeAttempts.id, id)))[0].s

  it('a warm-up that never ends gives its lane up after WARM.laneMs: one sweep pass seals that attempt and the others behind it (R3)', async () => {
    attempts.WARM.laneMs = 400
    const x = await startAndClaim()
    const y = await startAndClaim()
    await record([x.id, y.id], 10)
    await db.update(schema.codeAttempts).set({ deadlineAt: new Date(Date.now() - 2 * 3_600_000) }).where(eq(schema.codeAttempts.id, x.id))
    await db.update(schema.codeAttempts).set({ deadlineAt: new Date(Date.now() - 3_600_000) }).where(eq(schema.codeAttempts.id, y.id))
    // X's warm-up hangs where no timeout reaches it.
    attempts.warmTestHooks.inLane = (id) => (id === x.id ? new Promise<void>(() => {}) : undefined)
    const pass = attempts.sweepTick(Date.now())
    expect(pass).not.toBeNull()
    expect(await within(pass!, 'the pass', 20_000)).toBe(2)
    expect(await sealedAt(x.id)).not.toBeNull()
    expect(await sealedAt(y.id)).not.toBeNull()
    // X was sealed with its own replay under the lock; Y's warm-up was ready.
    expect(attempts.warmStats.overran).toBe(1)
    expect(attempts.replayStats.sealFull).toBe(1)
    expect(attempts.warmStats).toMatchObject({ running: 0, waiting: 0 })
  }, 60_000)

  it('the sweep waits for one attempt\'s warm-up at most SWEEP.warmWaitMs, then seals it anyway and moves on (R3)', async () => {
    // The lane is held far longer than the sweep waits.
    attempts.WARM.laneMs = 8_000
    attempts.SWEEP.warmWaitMs = 300
    const x = await startAndClaim()
    const y = await startAndClaim()
    await record([x.id, y.id], 10)
    await db.update(schema.codeAttempts).set({ deadlineAt: new Date(Date.now() - 2 * 3_600_000) }).where(eq(schema.codeAttempts.id, x.id))
    await db.update(schema.codeAttempts).set({ deadlineAt: new Date(Date.now() - 3_600_000) }).where(eq(schema.codeAttempts.id, y.id))
    attempts.warmTestHooks.inLane = (id) => (id === x.id ? new Promise<void>(() => {}) : undefined)
    const t0 = Date.now()
    expect(await within(attempts.sealExpiredCodeAttempts(), 'the pass', 6_000)).toBe(2)
    expect(Date.now() - t0).toBeLessThan(6_000)
    expect(await sealedAt(x.id)).not.toBeNull()
    expect(await sealedAt(y.id)).not.toBeNull()
    // X's hung warm-up still holds its lane until WARM.laneMs; then the lanes are all free again.
    await until(() => attempts.warmStats.running === 0, 'the hung warm-up giving its lane up', 15_000)
    expect(attempts.warmStats.overran).toBe(1)
  }, 60_000)

  it('two warm-ups that never end hold both lanes only until WARM.laneMs: every submit is answered (R4)', async () => {
    attempts.WARM.laneMs = 500
    const hung = [await startAndClaim(), await startAndClaim()]
    const lastHung = await record(hung.map((h) => h.id), 10)
    const ok = await startAndClaim()
    const lastOk = await record([ok.id], 10)
    attempts.warmTestHooks.inLane = (id) => (hung.some((h) => h.id === id) ? new Promise<void>(() => {}) : undefined)
    const stuck = hung.map((h) => submit(h, { lastSeq: lastHung }))
    await until(() => attempts.warmStats.running === 2, 'both lanes held')
    const r = await within(submit(ok, { lastSeq: lastOk }), 'the third submit', 10_000)
    expect(r.body).toEqual({ submitted: true, already: false })
    // The two whose warm-ups hung are sealed too, each replaying its record under its lock.
    for (const s of await within(Promise.all(stuck), 'the hung submits', 10_000)) expect(s.body).toEqual({ submitted: true, already: false })
    expect(attempts.warmStats.overran).toBe(2)
    expect(attempts.replayStats.sealFull).toBe(2)
    expect(attempts.warmStats).toMatchObject({ running: 0, waiting: 0 })
  }, 60_000)

  it('a replay that overruns its lane stops at its next pause; the seal finishes it and seals the same record as without the bound', async () => {
    const [a, control] = [await startAndClaim(), await startAndClaim()]
    const last = await scattered([a.id, control.id], 20_000)
    const sealedSummary = async (id: string) => {
      const [sub] = await db.select().from(schema.codeSubmissions).where(eq(schema.codeSubmissions.attemptId, id))
      const { basis, ...rest } = sub.summary as any
      return { files: sub.files, summary: rest, basis: { ...basis, at: undefined } }
    }
    expect((await submit(control, { lastSeq: last })).body).toEqual({ submitted: true, already: false })
    const runningBefore = attempts.replayStats.running
    attempts.WARM.laneMs = 30
    expect((await within(submit(a, { lastSeq: last }), 'the submit')).body).toEqual({ submitted: true, already: false })
    expect(attempts.warmStats.overran).toBe(1)
    // The overrun replay did not go on to the end beside the seal.
    await until(() => attempts.replayStats.running === runningBefore, 'the overrun replay stopped', 10_000)
    expect(await sealedSummary(a.id)).toEqual(await sealedSummary(control.id))
  }, 120_000)

  it('a submit waits for its warm-up at most WARM.submitWaitMs; a warm-up nobody waits for any more is skipped when its turn comes', async () => {
    attempts.WARM.submitWaitMs = 300
    const busy = [await startAndClaim(), await startAndClaim()]
    const lastBusy = await record(busy.map((b) => b.id), 10)
    const a = await startAndClaim()
    const last = await record([a.id], 10)
    // Both lanes are held (by warm-ups the test lets go later); A's warm-up waits its turn.
    const release = hold(busy.map((b) => b.id))
    const busyWarms = busy.map((b) => attempts.warmSummary(b.id, lastBusy))
    await until(() => attempts.warmStats.running === 2, 'both lanes held')
    const t0 = Date.now()
    const r = await within(submit(a, { lastSeq: last }), 'the submit', 10_000)
    expect(r.body).toEqual({ submitted: true, already: false })
    expect(Date.now() - t0).toBeLessThan(5_000)
    expect(attempts.replayStats.sealFull).toBe(1)
    expect(attempts.warmStats.waiting).toBe(1)
    for (const b of busy) release(b.id)
    await Promise.all(busyWarms)
    await until(() => attempts.warmStats.waiting === 0 && attempts.warmStats.running === 0, 'the queue empty')
    // A's warm-up got its turn after A was sealed: nobody waited for it, so it did nothing.
    expect(attempts.warmStats.skipped).toBe(1)
    expect(attempts.warmStats.runs).toBe(2)
    expect(started).toEqual(busy.map((b) => b.id))
  }, 60_000)

  it('a warm-up\'s reads have a statement timeout of their own (WARM.queryMs); nothing else on the pool does', async () => {
    attempts.WARM.queryMs = 200
    const inside = await attempts.warmRead((ex) => ex.execute(sql`show statement_timeout`))
    expect((inside as any).rows[0].statement_timeout).toBe('200ms')
    const t0 = Date.now()
    await expect(attempts.warmRead((ex) => ex.execute(sql`select pg_sleep(5)`))).rejects.toMatchObject({ cause: { code: '57014' } })
    expect(Date.now() - t0).toBeLessThan(3_000)
    // Every connection of the pool, after: no timeout set.
    const shows = await Promise.all(Array.from({ length: 10 }, () => pool.query('show statement_timeout')))
    for (const r of shows) expect(r.rows[0].statement_timeout).toBe('0')
    // A warm-up whose query is cancelled ends (and is logged), it never hangs.
    expect(attempts.WARM.queryMs).toBeLessThan(attempts.WARM.laneMs)
  }, 60_000)

  it('a sweep pass seals the short records while a long one is still being summarized, and queues at most two warm-ups', async () => {
    attempts.WARM.longEvents = 5_000
    const long = await startAndClaim()
    await scattered([long.id], 8_000)
    const shorts = [await startAndClaim(), await startAndClaim(), await startAndClaim(), await startAndClaim()]
    await record(shorts.map((s) => s.id), 100)
    // The long one has waited longest: first in the pass's order.
    await db.update(schema.codeAttempts).set({ deadlineAt: new Date(Date.now() - 2 * 3_600_000) }).where(eq(schema.codeAttempts.id, long.id))
    await db.update(schema.codeAttempts).set({ deadlineAt: new Date(Date.now() - 3_600_000) }).where(inArray(schema.codeAttempts.id, shorts.map((s) => s.id)))
    // Its warm-up stays in its lane until the short ones are sealed: a pass that waited for it
    // first would never get to them (the hook gives up after 30 s and the long one fails).
    attempts.warmTestHooks.inLane = async (id) => {
      if (id !== long.id) return
      await until(async () => (await db.select({ n: sql<number>`count(*)::int` }).from(schema.codeAttempts)
        .where(and(inArray(schema.codeAttempts.id, shorts.map((s) => s.id)), isNotNull(schema.codeAttempts.submittedAt))))[0].n === 4, 'the short ones sealed', 30_000)
    }
    expect(await attempts.sealExpiredCodeAttempts()).toBe(5)
    expect(attempts.sweepStats.maxWarming).toBe(2)
    expect(attempts.replayStats.sealFull).toBe(0)
  }, 120_000)
})

/** A copy of a submit that names events the server does not hold when it arrives is refused
 *  then, never left to wait behind an earlier copy while those events arrive after a limit
 *  (server/routes/code.ts submit). Also: what the sweep and the page do around a waiting submit.
 *  Against a DISPOSABLE local PostgreSQL database of its own, drafttrace_code_submit_late,
 *  made on DRAFTTRACE_CODE_TEST_URL's loopback server (as codeWarmQueue.test.ts does). */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import pg from 'pg'
import express from 'express'
import { drizzle } from 'drizzle-orm/node-postgres'
import { eq } from 'drizzle-orm'
import * as schema from '../server/db/schema'
import { WORKSPACE_FACTS } from '../src/lib/code/protocol'
import { DEADLINE_WRITE_GRACE_MS } from '../server/lib/assignmentGate'
import { ownTestDatabase, type OwnTestDb } from './helpers/ownTestDb'

const sharedUrl = process.env.DRAFTTRACE_CODE_TEST_URL
const DB_NAME = 'drafttrace_code_submit_late'

type Student = { id: string; writer: string; user: unknown }

describe.skipIf(!sharedUrl)('copies of a submit and late work', () => {
  let pool: pg.Pool
  let own: OwnTestDb | null = null
  let db: ReturnType<typeof drizzle<typeof schema>>
  let code: any
  let codeRoutes: typeof import('../server/routes/code')
  let attempts: typeof import('../server/lib/codeAttempts')
  let owner: typeof schema.users.$inferSelect
  let token: string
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
    await route.stack.at(-1).handle({ body: opts.body ?? {}, params: opts.params ?? {}, user: opts.user, query: {}, secure: false, ip: '127.0.0.1', arrivedAt: opts.arrivedAt }, res, () => {})
    return res
  }
  async function startAndClaim(): Promise<Student> {
    const [user] = await db.insert(schema.users).values({ handle: `quiz-time${String(++n).padStart(5, '0')}`, role: 'student', name: `Student ${n}` }).returning()
    const started = await invoke('post', '/entry/:token/start', { params: { token }, user })
    expect(started.statusCode).toBe(200)
    const id = started.body.attemptId as string
    const claim = await invoke('post', '/attempts/:id/claim', { params: { id }, user })
    expect(claim.statusCode).toBe(200)
    return { id, writer: claim.body.writer as string, user }
  }
  /** `typed` one-character inserts, then an outside paste the workspace noted. Returns the last seq. */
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
  const submit = (a: Student, body: Record<string, unknown>, arrivedAt?: number) =>
    invoke('post', '/attempts/:id/submit', { params: { id: a.id }, body: { writer: a.writer, ...body }, user: a.user, arrivedAt })
  const edit = (seq: number, t: string) => ({ seq, ts: 1_000 + seq, type: 'edit', file: 'main.py', changes: [{ o: 0, r: '', t }], cause: { kind: 'type' } })
  const sendEvents = (a: Student, events: unknown[]) =>
    invoke('post', '/attempts/:id/events', { params: { id: a.id }, user: a.user, body: { writer: a.writer, events } })
  const setDeadline = (a: Student, at: number) => db.update(schema.codeAttempts).set({ deadlineAt: new Date(at) }).where(eq(schema.codeAttempts.id, a.id))
  const rowOf = async (a: Student) => (await db.select().from(schema.codeAttempts).where(eq(schema.codeAttempts.id, a.id)))[0]
  const submissionOf = async (a: Student) => (await db.select().from(schema.codeSubmissions).where(eq(schema.codeSubmissions.attemptId, a.id)))[0]
  const until = async (cond: () => boolean | Promise<boolean>, what: string, ms = 30_000) => {
    const t0 = Date.now()
    while (!(await cond())) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
      await new Promise((r) => setTimeout(r, 1))
    }
  }
  /** Holds the warm-up of `id` in its lane (once it gets one) until released: a copy that waits its turn. */
  function hold(id: string): () => void {
    let open!: () => void
    const shut = new Promise<void>((r) => { open = r })
    attempts.warmTestHooks.inLane = (x) => (x === id ? shut : undefined)
    return open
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
    codeRoutes = await import('../server/routes/code')
    code = codeRoutes.default
    attempts = await import('../server/lib/codeAttempts')
  }, 60_000)

  beforeEach(async () => {
    await pool.query('truncate users, assignments, code_configs, code_attempts, code_events, code_runs, code_submissions, course_memberships cascade')
    attempts.resetLiveSummaries()
    Object.assign(attempts.warmStats, { runs: 0, overran: 0, skipped: 0, maxRunning: 0, maxLongRunning: 0 })
    Object.assign(attempts.replayStats, { full: 0, events: 0, sealFull: 0, sealNoteChecks: 0, maxRunning: 0 })
    ;[owner] = await db.insert(schema.users).values({ handle: 'instr_time', role: 'instructor', name: 'Owner' }).returning()
    const created = await invoke('post', '/assignments', {
      user: owner,
      body: { title: 'Sum two numbers', instructions: 'Read two ints, print the sum.', language: 'python', entry: 'main.py',
        starter: { 'main.py': '', 'notes.txt': 'hint\n' }, published: true, tests: [{ name: 'sample', stdin: '1\n2\n', expected: '3\n' }] },
    })
    expect(created.statusCode).toBe(200)
    token = created.body.assignment.entryToken
  }, 30_000)

  afterEach(() => {
    vi.restoreAllMocks()
    attempts.warmTestHooks.inLane = undefined
    Object.assign(attempts.WARM, attempts.WARM_DEFAULTS)
  })

  afterAll(async () => {
    await pool?.end()
    await own?.drop()
  })

  /** Holds each lane entry of `id` in turn until released: gates()[k]() releases the k-th. */
  function holdEach(id: string) {
    const opens: Array<() => void> = []
    const shuts: Array<Promise<void>> = []
    let k = 0
    const make = () => { let o!: () => void; shuts.push(new Promise<void>((r) => { o = r })); opens.push(o) }
    for (let i = 0; i < 10; i++) make()
    attempts.warmTestHooks.inLane = (x) => (x === id ? shuts[k++] : undefined)
    return { open: (i: number) => opens[i](), entered: () => k }
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  it('an on-time copy naming events the server does not hold yet is refused as it arrives, though an earlier copy is waiting; work sent after the limit is not sealed under its time', async () => {
    const a = await startAndClaim()
    const last = await record([a.id], 200)
    const deadline = Date.now() - 3 * 60_000 // past the 2-min submit grace; inside the 15-min ingest grace
    await setDeadline(a, deadline)
    const release = hold(a.id)
    const H = submit(a, { lastSeq: last }, deadline - 2_000)
    await until(() => attempts.warmStats.running === 1, 'H in its lane')
    // B: arrived a second before the deadline, claims two events the server does not have.
    const B = submit(a, { lastSeq: last + 2, reflection: 'B' }, deadline - 1_000)
    // Refused now, while H still holds its lane: it does not wait for a turn.
    const b = await B
    expect(b.statusCode).toBe(409)
    expect(b.body.code).toBe('unsent')
    // Three minutes after the deadline, the events are sent (ingest grace).
    expect((await sendEvents(a, [edit(last + 1, 'AFTER_DEADLINE_1'), edit(last + 2, 'AFTER_DEADLINE_2')])).statusCode).toBe(200)
    release()
    const h = await H
    expect(h.body.code).toBe('unsent')
    // Nothing sealed under an on-time stamp; a copy sent now is past the submit grace.
    expect((await rowOf(a)).submittedAt).toBeNull()
    const late = await submit(a, { lastSeq: last + 2 })
    expect(late.statusCode).toBe(403)
    expect((await rowOf(a)).submittedAt).toBeNull()
  }, 60_000)

  it('the same copy with nothing ahead of it is refused at once', async () => {
    const a = await startAndClaim()
    const last = await record([a.id], 200)
    const deadline = Date.now() - 3 * 60_000
    await setDeadline(a, deadline)
    const b = await submit(a, { lastSeq: last + 2 }, deadline - 1_000)
    expect(b.body.code).toBe('unsent')
  }, 60_000)

  it('chained copies cannot stretch the window either: each is refused as it arrives', async () => {
    const a = await startAndClaim()
    const last = await record([a.id], 200)
    const deadline = Date.now() - 3 * 60_000
    await setDeadline(a, deadline)
    const g = holdEach(a.id)
    const H = submit(a, { lastSeq: last }, deadline - 3_000)
    await until(() => g.entered() === 1, 'H in lane')
    const b = await submit(a, { lastSeq: last + 2 }, deadline - 2_000)
    const c = await submit(a, { lastSeq: last + 4 }, deadline - 1_000)
    expect([b.body.code, c.body.code]).toEqual(['unsent', 'unsent'])
    expect((await sendEvents(a, [edit(last + 1, 'LATE_1'), edit(last + 2, 'LATE_2'), edit(last + 3, 'LATE_3'), edit(last + 4, 'LATE_4')])).statusCode).toBe(200)
    g.open(0)
    expect((await H).body.code).toBe('unsent')
    expect((await rowOf(a)).submittedAt).toBeNull()
    expect(g.entered()).toBe(1)
  }, 60_000)

  it('a replay stopped by its lane after some slices: the seal equals a control', async () => {
    const { SummaryBuilder } = await import('../src/lib/code/summary')
    const ctl = await startAndClaim()
    const a = await startAndClaim()
    const last = await record([ctl.id, a.id], 3_000)
    expect((await submit(ctl, { lastSeq: last })).body).toEqual({ submitted: true, already: false })
    attempts.resetLiveSummaries()
    Object.assign(attempts.warmStats, { runs: 0, overran: 0 })
    Object.assign(attempts.replayStats, { full: 0, events: 0, sealFull: 0, sealNoteChecks: 0 })
    attempts.WARM.laneMs = 150
    const orig = SummaryBuilder.prototype.add
    let calls = 0
    let fed = 0
    const seen = new Set<unknown>()
    vi.spyOn(SummaryBuilder.prototype, 'add').mockImplementation(function (this: any, evs: any) {
      calls++
      fed += evs.length
      seen.add(this)
      if (calls === 5 || calls === 7) { const t = performance.now(); while (performance.now() - t < (calls === 5 ? 300 : 20)) { /* past laneMs, then a second pause */ } }
      return orig.call(this, evs)
    })
    const r = await submit(a, { lastSeq: last })
    vi.restoreAllMocks()
    console.log('R9-2', JSON.stringify({ r: r.body, calls, fed, builders: seen.size, overran: attempts.warmStats.overran, sealFull: attempts.replayStats.sealFull, sealNoteChecks: attempts.replayStats.sealNoteChecks }))
    expect(r.body).toEqual({ submitted: true, already: false })
    expect(attempts.warmStats.overran).toBe(1)
    const strip = (s: any) => JSON.parse(JSON.stringify(s, (k, v) => (/At$|^at$|computed/i.test(k) ? undefined : v)))
    const sa = strip((await submissionOf(a)).summary)
    const sc = strip((await submissionOf(ctl)).summary)
    expect(sa).toEqual(sc)
  }, 60_000)

  it('a manual submit in the last seconds of the grace, waiting its turn, is not sealed by the sweep: it seals as the student\'s own, with the reflection', async () => {
    const a = await startAndClaim()
    const last = await record([a.id], 50)
    const lockAt = Date.now() - 15 * 60_000 - 20_000
    const [asg] = await db.select({ id: schema.codeAttempts.assignmentId }).from(schema.codeAttempts).where(eq(schema.codeAttempts.id, a.id))
    await db.update(schema.assignments).set({ lockAt: new Date(lockAt) }).where(eq(schema.assignments.id, asg.id))
    const release = hold(a.id)
    const arrived = lockAt + 14 * 60_000 + 50_000 // inside the 15-min window grace
    const S = submit(a, { lastSeq: last, reflection: 'pressed Submit' }, arrived)
    await until(() => attempts.warmStats.running === 1, 'S in lane')
    attempts.SWEEP.warmWaitMs = 200
    const sealed = await attempts.sealExpiredCodeAttempts()
    attempts.SWEEP.warmWaitMs = 30_000
    release()
    const s = await S
    const sub = await submissionOf(a)
    const row = await rowOf(a)
    expect(sealed).toBe(0)
    expect(s.body).toEqual({ submitted: true, already: false })
    expect(sub.autoSubmitted).toBe(false)
    expect(sub.reflection).toBe('pressed Submit')
    expect(row.submittedAt!.getTime()).toBe(arrived)
  }, 60_000)

  it('statement_timeout set by a warm-up read does not stay on pooled connections', async () => {
    const { sql } = await import('drizzle-orm')
    attempts.WARM.queryMs = 100
    await expect(attempts.warmRead((ex: any) => ex.execute(sql`select pg_sleep(1)`))).rejects.toBeTruthy()
    await attempts.warmRead((ex: any) => ex.execute(sql`select 1`))
    const got = await Promise.all(Array.from({ length: 10 }, async () => {
      const c = await pool.connect()
      try { return (await c.query('show statement_timeout')).rows[0].statement_timeout } finally { c.release() }
    }))
    console.log('R9-3', got)
    expect(new Set(got)).toEqual(new Set(['0']))
  }, 60_000)

  it('a copy that throws in its turn does not block the later ones, and nothing is left held', async () => {
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const order: string[] = []
    let failFirst!: (e: Error) => void
    const first = codeRoutes.inSubmitTurn(id, () => new Promise<string>((_, reject) => { failFirst = reject })).catch((e: Error) => `threw ${e.message}`)
    const second = codeRoutes.inSubmitTurn(id, async () => { order.push('second'); throw new Error('second too') }).catch((e: Error) => `threw ${e.message}`)
    const third = codeRoutes.inSubmitTurn(id, async () => { order.push('third'); return 'third done' })
    await sleep(20)
    // Strictly one at a time, in arrival order: nothing runs while the first holds its turn.
    expect(order).toEqual([])
    expect(codeRoutes.submitTurnsHeld()).toBe(1)
    failFirst(new Error('first'))
    expect(await Promise.all([first, second, third])).toEqual(['threw first', 'threw second too', 'third done'])
    expect(order).toEqual(['second', 'third'])
    expect(codeRoutes.submitTurnsHeld()).toBe(0)
  }, 60_000)

  it('when the wait for a turn runs out, every waiting submit still seals, as the student\'s own', async () => {
    const blockers = [await startAndClaim(), await startAndClaim()]
    const crowd: Student[] = []
    for (let i = 0; i < 8; i++) crowd.push(await startAndClaim())
    const lastB = await record(blockers.map((b) => b.id), 10)
    const last = await record(crowd.map((c) => c.id), 500)
    // Both lanes held by two warm-ups that do not end until released.
    let open!: () => void
    const shut = new Promise<void>((r) => { open = r })
    const ids = new Set(blockers.map((b) => b.id))
    attempts.warmTestHooks.inLane = (x) => (ids.has(x) ? shut : undefined)
    attempts.WARM.submitWaitMs = 300
    attempts.WARM.laneMs = 60_000
    const held = blockers.map((b) => submit(b, { lastSeq: lastB }))
    await until(() => attempts.warmStats.running === 2, 'lanes held')
    const rs = await Promise.all(crowd.map((c) => submit(c, { lastSeq: last })))
    open()
    await Promise.all(held)
    expect(rs.map((r) => r.body)).toEqual(crowd.map(() => ({ submitted: true, already: false })))
    for (const c of crowd) expect((await submissionOf(c)).autoSubmitted).toBe(false)
  }, 120_000)
})

describe('page wording when a submit is answered `already`', () => {
  const steps = (replies: any[]) => ({ flush: async () => true, stopped: () => false, send: async () => replies.shift(), timeIsUp: () => true, retryLater: async () => {} })
  it('an automatic submit that timed out, then told `already` for an automatic seal: worded as time up', async () => {
    const { runSubmit } = await import('../ide/src/session/submitFlow')
    const end = await runSubmit(true, steps([null, { status: 200, body: { submitted: true, already: true, auto: true } }]))
    expect(end).toEqual({ kind: 'sealed', already: true, auto: true, sealedAuto: true })
  })
  it('an automatic submit told `already` for the student\'s own earlier seal: worded as their own', async () => {
    const { runSubmit } = await import('../ide/src/session/submitFlow')
    const end = await runSubmit(true, steps([{ status: 200, body: { submitted: true, already: true, auto: false } }]))
    expect(end).toEqual({ kind: 'sealed', already: true, auto: true, sealedAuto: false })
  })
  it('a submit that seals itself is worded by what it was', async () => {
    const { runSubmit } = await import('../ide/src/session/submitFlow')
    expect(await runSubmit(true, steps([{ status: 200, body: { submitted: true, already: false } }]))).toEqual({ kind: 'sealed', already: false, auto: true, sealedAuto: true })
    expect(await runSubmit(false, steps([{ status: 200, body: { submitted: true, already: false } }]))).toEqual({ kind: 'sealed', already: false, auto: false, sealedAuto: false })
  })
})

/** When a coding attempt's submit is judged, and which copy seals it (server/routes/code.ts
 *  submit, lib/arrival.ts), against a DISPOSABLE local PostgreSQL database of its own,
 *  drafttrace_code_submit_timing, made on DRAFTTRACE_CODE_TEST_URL's loopback server (as
 *  codeWarmQueue.test.ts does), so it never shares a schema with another test file.
 *
 *  Every submit request is judged at its own arrival: once its body has reached the server.
 *  Copies of one attempt's submit are handled in the order they arrived, so an earlier copy that
 *  can seal seals first. The submit grace after a deadline covers a copy sent again after the
 *  workspace's 25 s timeout. (Round 8 review: R1, R2/R5, R6, R7.) */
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
const DB_NAME = 'drafttrace_code_submit_timing'

type Student = { id: string; writer: string; user: unknown }

describe.skipIf(!sharedUrl)('when a submit is judged, and which copy seals / real PostgreSQL', () => {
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

  it('a copy that waited its turn lends its arrival to no other: work sent after the deadline and its grace is not sealed as on time (R1)', async () => {
    const a = await startAndClaim()
    const last = await record([a.id], 200)
    // Time ran out three minutes ago: past the deadline AND its two-minute submit grace (ingest grace is 15 min).
    const deadline = Date.now() - 3 * 60_000
    await setDeadline(a, deadline)
    const release = hold(a.id)
    // Copy 1 reached the server a second before the limit and waits its turn (a class submitting at the bell).
    const first = submit(a, { lastSeq: last }, deadline - 1_000)
    await until(() => attempts.warmStats.running === 1, 'the first copy in its lane')
    // Now, three minutes after the deadline, more work is sent: accepted (ingest grace).
    expect((await sendEvents(a, [edit(last + 1, 'AFTER_DEADLINE_1'), edit(last + 2, 'AFTER_DEADLINE_2')])).statusCode).toBe(200)
    // Copy 2 names the new last event. It is judged when it arrived: after the grace.
    const second = submit(a, { lastSeq: last + 2, reflection: 'second' })
    await new Promise((r) => setTimeout(r, 50))
    release()
    const [r1, r2] = await Promise.all([first, second])
    // Copy 1 does not cover what came after it; copy 2 is too late. Nothing is sealed (the sweep will, as automatic).
    expect(r1.body.code).toBe('unsent')
    expect(r2.statusCode).toBe(403)
    expect(r2.body.code).toBe('deadline_passed')
    expect((await rowOf(a)).submittedAt).toBeNull()
    expect(await submissionOf(a)).toBeUndefined()
  }, 60_000)

  it('the automatic submit at the limit, sent while the student\'s earlier copy still waits, is not refused as early; the student\'s copy seals, on time and not automatic (R6, R7)', async () => {
    const a = await startAndClaim()
    const last = await record([a.id], 200)
    // The limit passed 2 s ago. The student pressed Submit 20 s before it; that copy still waits its turn
    // (the workspace gave up on it after 25 s, or is still waiting for its answer).
    const deadline = Date.now() - 2_000
    await setDeadline(a, deadline)
    const release = hold(a.id)
    const manual = submit(a, { lastSeq: last, reflection: 'mine' }, deadline - 20_000)
    await until(() => attempts.warmStats.running === 1, 'the manual copy in its lane')
    // The workspace's automatic submit, after the limit: judged at its own arrival, so it is due.
    const auto = submit(a, { lastSeq: last, auto: true })
    await new Promise((r) => setTimeout(r, 50))
    release()
    const [m, au] = await Promise.all([manual, auto])
    expect(au.body.code).not.toBe('not_due')
    // The earlier copy goes first and seals; the automatic one is told it is already in.
    expect(m.body).toEqual({ submitted: true, already: false })
    expect(au.body).toEqual({ submitted: true, already: true, auto: false })
    const row = await rowOf(a)
    expect(row.submittedAt!.getTime()).toBe(deadline - 20_000)
    expect(await submissionOf(a)).toMatchObject({ autoSubmitted: false, reflection: 'mine' })
    // One warm-up, no replay under the lock.
    expect(attempts.warmStats.runs).toBe(1)
    expect(attempts.replayStats.sealFull).toBe(0)
  }, 60_000)

  it('a copy sent again after the grace, while the first still waits, goes after it: the first seals as made when it arrived', async () => {
    const a = await startAndClaim()
    const last = await record([a.id], 200)
    const deadline = Date.now() - 3 * 60_000
    await setDeadline(a, deadline)
    const release = hold(a.id)
    const first = submit(a, { lastSeq: last, reflection: 'first' }, deadline - 1_000)
    await until(() => attempts.warmStats.running === 1, 'the first copy in its lane')
    // The workspace gave up waiting and the student pressed Try again: this copy arrives now.
    const again = submit(a, { lastSeq: last, reflection: 'again' })
    await new Promise((r) => setTimeout(r, 50))
    release()
    const [r1, r2] = await Promise.all([first, again])
    expect(r1.body).toEqual({ submitted: true, already: false })
    expect(r2.body).toEqual({ submitted: true, already: true, auto: false })
    expect((await rowOf(a)).submittedAt!.getTime()).toBe(deadline - 1_000)
    expect(await submissionOf(a)).toMatchObject({ reflection: 'first', autoSubmitted: false })
    // With nothing ahead of it, the same late copy is judged at its own arrival: past the grace.
    const b = await startAndClaim()
    const lastB = await record([b.id], 10)
    await setDeadline(b, deadline)
    expect((await submit(b, { lastSeq: lastB })).body.code).toBe('deadline_passed')
    // And a copy within the grace is taken, as made when it arrived (after the limit).
    const c = await startAndClaim()
    const lastC = await record([c.id], 10)
    const deadlineC = Date.now() - 60_000
    await setDeadline(c, deadlineC)
    const arrivedC = Date.now()
    expect((await submit(c, { lastSeq: lastC }, arrivedC)).body).toEqual({ submitted: true, already: false })
    expect((await rowOf(c)).submittedAt!.getTime()).toBe(arrivedC)
  }, 60_000)

  /* ── over real HTTP: a body sent slowly ── */

  /** The app in front of the code router, in the order server/index.ts mounts the parts that matter
   *  here (the body parser and the arrival stamp), then a stand-in for identifying the caller. */
  async function serve(user: unknown) {
    const { smallBodyParser } = await import('../server/lib/recorderBody')
    const { stampArrival } = await import('../server/lib/arrival')
    const src = await readFile('server/index.ts', 'utf8')
    const parts = [
      { at: src.indexOf('app.use(smallBodyParser)'), use: smallBodyParser },
      { at: src.indexOf('app.use(stampArrival)'), use: stampArrival },
    ]
    expect(parts.every((p) => p.at > -1)).toBe(true)
    const app = express()
    for (const p of parts.sort((x, y) => x.at - y.at)) app.use(p.use)
    app.use((req: any, _res: any, next: any) => { req.user = user; next() })
    app.use('/api/code', code)
    const server = createServer(app)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    return server
  }
  /** Sends a submit whose body stops after `"lastSeq":` until `finish` is called with the rest. */
  function slowSubmit(port: number, a: Student) {
    let finish!: (rest: string) => void
    const rest = new Promise<string>((r) => { finish = r })
    const stream = new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(new TextEncoder().encode('{"writer":' + JSON.stringify(a.writer) + ',"lastSeq":'))
        c.enqueue(new TextEncoder().encode(await rest))
        c.close()
      },
    })
    const reply = fetch(`http://127.0.0.1:${port}/api/code/attempts/${a.id}/submit`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: stream, duplex: 'half',
    } as RequestInit).then(async (r) => ({ status: r.status, body: await r.json() as any }))
    return { reply, finish }
  }

  it('a submit whose headers came within the grace and whose body was finished after it is refused (R2, R5)', async () => {
    const a = await startAndClaim()
    const last = await record([a.id], 20)
    // The grace ends 1.5 s from now.
    const deadline = Date.now() - DEADLINE_WRITE_GRACE_MS + 1_500
    await setDeadline(a, deadline)
    const server = await serve(a.user)
    try {
      const { port } = server.address() as AddressInfo
      const { reply, finish } = slowSubmit(port, a)
      // Headers and half the body are in; the rest comes once the grace is over.
      await new Promise((r) => setTimeout(r, deadline + DEADLINE_WRITE_GRACE_MS - Date.now() + 1_000))
      finish(`${last}}`)
      const got = await reply
      expect(got.status).toBe(403)
      expect(got.body.code).toBe('deadline_passed')
      expect((await rowOf(a)).submittedAt).toBeNull()
    } finally {
      server.close()
    }
  }, 60_000)

  it('a submit whose body was finished after the deadline is sealed as made then, with the work sent while it was stalled (R5)', async () => {
    const a = await startAndClaim()
    const last = await record([a.id], 20)
    const deadline = Date.now() + 1_000
    await setDeadline(a, deadline)
    const server = await serve(a.user)
    try {
      const { port } = server.address() as AddressInfo
      const { reply, finish } = slowSubmit(port, a)
      await new Promise((r) => setTimeout(r, deadline - Date.now() + 1_500))
      // While the body is stalled, past the deadline, more work is sent (ingest grace), and the body names it.
      expect((await sendEvents(a, [edit(last + 1, 'TYPED_AFTER_DEADLINE')])).statusCode).toBe(200)
      const finished = Date.now()
      finish(`${last + 1}}`)
      const got = await reply
      expect(got.status).toBe(200)
      const row = await rowOf(a)
      // Judged, and kept, as made when the body came: after the deadline, never before it.
      expect(row.submittedAt!.getTime()).toBeGreaterThanOrEqual(finished)
      expect(row.submittedAt!.getTime()).toBeGreaterThan(deadline)
      expect(JSON.stringify((await submissionOf(a)).files)).toContain('TYPED_AFTER_DEADLINE')
    } finally {
      server.close()
    }
  }, 60_000)

  /* ── the seal's own moment, on one clock ── */

  it('the seal\'s own moment is measured on this server\'s clock alone, and without its note the events count as refused', async () => {
    const blur = (seq: number) => [{ seq, ts: 9_999_999, type: 'attention', state: 'blur' }]
    const refusedOf = async (a: Student) => (await invoke('get', '/attempts/:id/record', { params: { id: a.id }, user: a.user })).body.refused
    // Sealed now; the database's clock says the seal was an hour away (in either direction): it is not read.
    const a = await startAndClaim()
    const lastA = await record([a.id], 10)
    expect((await submit(a, { lastSeq: lastA })).body.already).toBe(false)
    await db.update(schema.codeSubmissions).set({ createdAt: new Date(Date.now() - 3_600_000) }).where(eq(schema.codeSubmissions.attemptId, a.id))
    await db.update(schema.codeAttempts).set({ submittedAt: new Date(Date.now() - 3_600_000) }).where(eq(schema.codeAttempts.id, a.id))
    expect((await sendEvents(a, blur(lastA + 1))).statusCode).toBe(409)
    expect(await refusedOf(a)).toBeNull()
    // Eleven seconds later by this server's clock, whatever the database says: refused work.
    const b = await startAndClaim()
    const lastB = await record([b.id], 10)
    expect((await submit(b, { lastSeq: lastB })).body.already).toBe(false)
    await db.update(schema.codeSubmissions).set({ createdAt: new Date(Date.now() + 3_600_000) }).where(eq(schema.codeSubmissions.attemptId, b.id))
    const real = Date.now
    vi.spyOn(Date, 'now').mockImplementation(() => real() + codeRoutes.OWN_SEAL_MOMENT_MS + 1_000)
    expect((await sendEvents(b, blur(lastB + 1))).statusCode).toBe(409)
    vi.restoreAllMocks()
    expect(await refusedOf(b)).toMatchObject({ events: 1 })
    // No note of the seal (a restart since, another server): refused work.
    const c = await startAndClaim()
    const lastC = await record([c.id], 10)
    expect((await submit(c, { lastSeq: lastC })).body.already).toBe(false)
    codeRoutes.ownSealsForTests.delete(c.id)
    expect((await sendEvents(c, blur(lastC + 1))).statusCode).toBe(409)
    expect(await refusedOf(c)).toMatchObject({ events: 1 })
  }, 60_000)
})

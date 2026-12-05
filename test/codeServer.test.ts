/** Coding-attempt routes against a DISPOSABLE local PostgreSQL database.
 * DRAFTTRACE_CODE_TEST_URL must name drafttrace_code_test on loopback.
 * This suite resets that database's public schema; it never loads dotenv.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import { createHmac, randomUUID } from 'node:crypto'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { eq, isNotNull } from 'drizzle-orm'
import * as schema from '../server/db/schema'
import { WORKSPACE_FACTS, type CodeEvent } from '../src/lib/code/protocol'
import { replay } from '../src/lib/code/replay'

const url = process.env.DRAFTTRACE_CODE_TEST_URL
const heavy = vi.fn()

describe.skipIf(!url)('coding attempts / real PostgreSQL', () => {
  let pool: pg.Pool
  let db: ReturnType<typeof drizzle<typeof schema>>
  let code: any
  let codeMod: typeof import('../server/routes/code')
  let attempts: typeof import('../server/lib/codeAttempts')
  let writingSweeper: typeof import('../server/lib/deadlineSweeper')
  let metrics: typeof import('../server/lib/metricsQueue')
  let owner: typeof schema.users.$inferSelect
  let otherInstructor: typeof schema.users.$inferSelect
  let student: typeof schema.users.$inferSelect
  let stranger: typeof schema.users.$inferSelect
  let token: string
  let assignmentId: string

  async function invoke(method: string, path: string, opts: { body?: unknown; params?: Record<string, string>; user?: typeof schema.users.$inferSelect | null } = {}) {
    const route = code.stack.find((s: any) => s.route?.path === path && s.route.methods[method]).route
    const res: any = {
      statusCode: 200, body: undefined as any, cookies: {} as Record<string, string>,
      status(n: number) { this.statusCode = n; return this },
      json(body: unknown) { this.body = body; return this },
      send(body: unknown) { this.body = body; return this },
      redirect(a: number | string, b?: string) { this.statusCode = typeof a === 'number' ? a : 302; this.location = typeof a === 'number' ? b : a },
      setHeader() {},
      // The identity cookie's value is the id in braces (server/lib/sessionCookie.ts); tests read the id.
      cookie(name: string, value: string, options?: Record<string, unknown>) {
        this.cookies[name] = name === 'asu_uid' ? value.replace(/^\{|\}$/g, '') : value
        this.cookieOptions = { ...this.cookieOptions, [name]: options }
      },
    }
    const user = opts.user === undefined ? student : opts.user ?? undefined
    await route.stack.at(-1).handle({ body: opts.body ?? {}, params: opts.params ?? {}, user, query: {}, secure: false, ip: '127.0.0.1' }, res, () => {})
    return res
  }

  const type = (seq: number, o: number, t: string, file = 'main.py'): CodeEvent =>
    ({ seq, ts: 1_000 + seq, type: 'edit', file, changes: [{ o, r: '', t }], cause: { kind: 'type' } })

  async function startAndClaim(user = student) {
    const started = await invoke('post', '/entry/:token/start', { params: { token }, user })
    expect(started.statusCode).toBe(200)
    const id = started.body.attemptId as string
    const claim = await invoke('post', '/attempts/:id/claim', { params: { id }, user })
    expect(claim.statusCode).toBe(200)
    return { id, writer: claim.body.writer as string }
  }
  const send = (id: string, writer: string, events: CodeEvent[], extra: Record<string, unknown> = {}, user = student) =>
    invoke('post', '/attempts/:id/events', { params: { id }, body: { writer, events, ...extra }, user })

  beforeAll(async () => {
    const target = new URL(url!)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || target.pathname !== '/drafttrace_code_test') {
      throw new Error('Only the disposable loopback code-test database is permitted')
    }
    pool = new pg.Pool({ connectionString: url, max: 10 })
    await pool.query('drop schema public cascade; create schema public')
    for (const file of (await readdir('drizzle')).filter((n) => n.endsWith('.sql')).sort()) {
      await pool.query(await readFile(`drizzle/${file}`, 'utf8'))
    }
    db = drizzle(pool, { schema })
    vi.doMock('../server/db/client', () => ({ db, schema, pool }))
    vi.doMock('../server/lib/heavy', () => ({ runHeavy: heavy }))
    codeMod = await import('../server/routes/code')
    code = codeMod.default
    attempts = await import('../server/lib/codeAttempts')
    writingSweeper = await import('../server/lib/deadlineSweeper')
    metrics = await import('../server/lib/metricsQueue')
  }, 30_000)

  beforeEach(async () => {
    await pool.query('truncate users, assignments, sessions, events, snapshots, submissions, session_metrics, code_configs, code_attempts, code_events, code_runs, code_submissions, course_memberships cascade')
    heavy.mockReset()
    const mk = async (handle: string, role: string, name: string) =>
      (await db.insert(schema.users).values({ handle, role, name }).returning())[0]
    owner = await mk('instr_owner', 'instructor', 'Owner')
    otherInstructor = await mk('instr_other', 'instructor', 'Other')
    student = await mk('quiz-aaaaaa', 'student', 'Ada Student')
    stranger = await mk('quiz-bbbbbb', 'student', 'Sam Stranger')
    const created = await invoke('post', '/assignments', {
      user: owner,
      body: {
        title: 'Sum two numbers', instructions: 'Read two ints, print the sum.', language: 'python', entry: 'main.py',
        starter: { 'main.py': '', 'notes.txt': 'hint\n' }, published: true,
        tests: [
          { name: 'sample', stdin: '1\n2\n', expected: '3\n' },
          { name: 'secret', stdin: '40\n2\n', expected: '42\n', hidden: true },
        ],
      },
    })
    expect(created.statusCode).toBe(200)
    expect(created.body.assignment.mode).toBe('code')
    token = created.body.assignment.entryToken
    assignmentId = created.body.assignment.id
  })

  afterAll(async () => {
    await pool?.end()
  })

  it('records an attempt end to end and the sealed files are the server replay', async () => {
    const { id, writer } = await startAndClaim()
    const ok = await send(id, writer, [type(1, 0, 'a'), type(2, 1, ' = 1'), { seq: 3, ts: 1003, type: 'run', runId: 'r1', language: 'python', entry: 'main.py' }],
      { runs: [{ runId: 'r1', output: { stdout: '', stderr: '' } }] })
    expect(ok.statusCode).toBe(200)
    expect(ok.body.lastSeq).toBe(3)

    const state = await invoke('get', '/attempts/:id', { params: { id } })
    expect(state.body.files).toEqual({ 'main.py': 'a = 1', 'notes.txt': 'hint\n' })
    expect(state.body.config.tests).toEqual([{ name: 'sample', stdin: '1\n2\n', expected: '3\n' }])

    const unsent = await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 9 } })
    expect(unsent.statusCode).toBe(409)
    expect(unsent.body.code).toBe('unsent')

    const done = await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 3, reflection: ' I tested it. ' } })
    expect(done.body).toEqual({ submitted: true, already: false })
    const again = await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 3 } })
    expect(again.body).toEqual({ submitted: true, already: true, auto: false })

    const [sub] = await db.select().from(schema.codeSubmissions)
    expect(sub.files).toEqual({ 'main.py': 'a = 1', 'notes.txt': 'hint\n' })
    expect(sub.reflection).toBe('I tested it.')
    expect((sub.summary as any).origin.typed).toBe(3)
    expect((sub.summary as any).origin.starter).toBe(4)
    expect((sub.summary as any).runs).toBe(1)
    expect((sub.summary as any).replayOk).toBe(true)

    const late = await send(id, writer, [type(4, 0, 'x')])
    expect(late.statusCode).toBe(409)
    expect(late.body.code).toBe('sealed')
  })

  it('takes the workspace’s automatic submit only once the server says time is up, and records it as automatic', async () => {
    const { id, writer } = await startAndClaim()
    expect((await send(id, writer, [type(1, 0, 'x')])).statusCode).toBe(200)
    // A laptop clock that jumped ahead: the workspace thinks time is up, the server does not.
    await pool.query("update code_attempts set deadline_at = now() + interval '20 minutes' where id = $1", [id])
    const early = await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 1, auto: true } })
    expect(early.statusCode).toBe(409)
    expect(early.body.code).toBe('not_due')
    // No deadline at all: an automatic submit is never due.
    await pool.query('update code_attempts set deadline_at = null where id = $1', [id])
    expect((await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 1, auto: true } })).body.code).toBe('not_due')
    await pool.query("update code_attempts set deadline_at = now() - interval '10 seconds' where id = $1", [id])
    const due = await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 1, auto: true } })
    expect(due.body).toEqual({ submitted: true, already: false })
    const sub = (await pool.query('select auto_submitted from code_submissions where attempt_id = $1', [id])).rows[0]
    expect(sub.auto_submitted).toBe(true)
  })

  it('treats a resent batch as a retry, refuses gaps, and refuses edits that do not fit', async () => {
    const { id, writer } = await startAndClaim()
    await send(id, writer, [type(1, 0, 'ab')])
    const retry = await send(id, writer, [type(1, 0, 'ab'), type(2, 2, 'c')])
    expect(retry.body).toEqual({ lastSeq: 2, accepted: 1 })

    const gap = await send(id, writer, [type(4, 3, 'd')])
    expect(gap.statusCode).toBe(409)
    expect(gap.body).toMatchObject({ code: 'gap', lastSeq: 2 })

    const diverged = await send(id, writer, [{ seq: 3, ts: 1, type: 'edit', file: 'main.py', changes: [{ o: 0, r: 'zz', t: '' }], cause: { kind: 'delete' } }])
    expect(diverged.statusCode).toBe(422)
    expect(diverged.body.code).toBe('diverged')

    // A refused batch stores nothing, including its earlier valid events.
    const mixed = await send(id, writer, [type(3, 3, 'd'), type(4, 99, 'e')])
    expect(mixed.statusCode).toBe(422)
    const [row] = await db.select().from(schema.codeAttempts)
    expect(row.lastSeq).toBe(2)
    expect(row.files['main.py']).toBe('abc')
    expect((await pool.query('select count(*)::int n from code_events')).rows[0].n).toBe(2)

    const malformed = await send(id, writer, [{ seq: 3, ts: 1, type: 'edit', file: '../x', changes: [{ o: 0, r: '', t: 'x' }], cause: { kind: 'type' } } as CodeEvent])
    expect(malformed.statusCode).toBe(400)
  })

  it('lets only the latest claiming tab write', async () => {
    const { id, writer: first } = await startAndClaim()
    await send(id, first, [type(1, 0, 'a')])
    const second = await invoke('post', '/attempts/:id/claim', { params: { id } })
    expect(second.body).toMatchObject({ lastSeq: 1, files: { 'main.py': 'a' } })

    const stale = await send(id, first, [type(2, 1, 'b')])
    expect(stale.statusCode).toBe(409)
    expect(stale.body.code).toBe('writer_superseded')
    const staleSubmit = await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer: first, lastSeq: 1 } })
    expect(staleSubmit.body.code).toBe('writer_superseded')

    expect((await send(id, second.body.writer, [type(2, 1, 'b')])).statusCode).toBe(200)
  })

  it('keeps one student out of another student\'s attempt', async () => {
    const { id, writer } = await startAndClaim()
    for (const res of [
      await invoke('get', '/attempts/:id', { params: { id }, user: stranger }),
      await invoke('post', '/attempts/:id/claim', { params: { id }, user: stranger }),
      await send(id, writer, [type(1, 0, 'x')], {}, stranger),
      await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 0 }, user: stranger }),
      await invoke('get', '/attempts/:id/record', { params: { id }, user: stranger }),
      await invoke('get', '/attempts/:id/record', { params: { id }, user: otherInstructor }),
    ]) expect(res.statusCode).toBe(404)
    expect((await db.select().from(schema.codeAttempts))[0].lastSeq).toBe(0)
  })

  it('shows hidden tests to the owning instructor only', async () => {
    const { id, writer } = await startAndClaim()
    await send(id, writer, [type(1, 0, 'a')])
    const mine = await invoke('get', '/attempts/:id/record', { params: { id } })
    expect(mine.body.viewer).toBe('student')
    expect(mine.body.config.tests.map((t: any) => t.name)).toEqual(['sample'])
    expect(JSON.stringify(mine.body)).not.toContain('secret')
    expect(mine.body.events).toHaveLength(1)
    expect(mine.body.receivedAt).toHaveLength(1)

    const theirs = await invoke('get', '/attempts/:id/record', { params: { id }, user: owner })
    expect(theirs.body.viewer).toBe('instructor')
    expect(theirs.body.config.tests.map((t: any) => t.name)).toEqual(['sample', 'secret'])
    expect(theirs.body.studentName).toBe('Ada Student')

    const entry = await invoke('get', '/entry/:token', { params: { token }, user: null })
    expect(JSON.stringify(entry.body)).not.toContain('secret')
  })

  it('resumes the same attempt, and gives a different name on a shared computer its own identity', async () => {
    const first = await invoke('post', '/entry/:token/start', { params: { token } })
    const second = await invoke('post', '/entry/:token/start', { params: { token } })
    expect(second.body).toMatchObject({ attemptId: first.body.attemptId, resumed: true })

    const shared = await invoke('post', '/entry/:token/start', { params: { token }, body: { name: 'Grace Other' } })
    expect(shared.body.attemptId).not.toBe(first.body.attemptId)
    expect(shared.cookies.asu_uid).toBeTruthy()

    const anonymous = await invoke('post', '/entry/:token/start', { params: { token }, user: null })
    expect(anonymous.statusCode).toBe(400)
    expect((await db.select().from(schema.codeAttempts)).length).toBe(2)
  })

  it('refuses new starts outside the window but still opens an existing attempt', async () => {
    const { id } = await startAndClaim()
    await db.update(schema.assignments).set({ lockAt: new Date(Date.now() - 60_000) })
    const mine = await invoke('post', '/entry/:token/start', { params: { token } })
    expect(mine.body).toMatchObject({ attemptId: id, resumed: true })
    const late = await invoke('post', '/entry/:token/start', { params: { token }, user: stranger })
    expect(late.statusCode).toBe(403)
    expect(late.body.code).toBe('closed')
  })

  it('accepts trailing events inside the grace after close and refuses them after it', async () => {
    const { id, writer } = await startAndClaim()
    await db.update(schema.assignments).set({ lockAt: new Date(Date.now() - 60_000) })
    expect((await send(id, writer, [type(1, 0, 'a')])).statusCode).toBe(200)
    await db.update(schema.assignments).set({ lockAt: new Date(Date.now() - 16 * 60_000) })
    const refused = await send(id, writer, [type(2, 1, 'b')])
    expect(refused.statusCode).toBe(403)
    expect(refused.body.code).toBe('assignment_closed')
  })

  it('auto-seals attempts past their deadline or window, and nothing in the writing pipeline touches them', async () => {
    const timed = await startAndClaim()
    await send(timed.id, timed.writer, [type(1, 0, 'x = 1')])
    const open = await startAndClaim(stranger)
    await pool.query('update code_attempts set deadline_at = now() - interval \'20 minutes\' where id = $1', [timed.id])

    expect(await attempts.sealExpiredCodeAttempts()).toBe(1)
    const subs = await db.select().from(schema.codeSubmissions)
    expect(subs).toHaveLength(1)
    expect(subs[0]).toMatchObject({ attemptId: timed.id, autoSubmitted: true, files: { 'main.py': 'x = 1', 'notes.txt': 'hint\n' } })
    expect(await attempts.sealExpiredCodeAttempts()).toBe(0)

    await pool.query('update assignments set lock_at = now() - interval \'20 minutes\'')
    expect(await attempts.sealExpiredCodeAttempts()).toBe(1)
    expect((await db.select().from(schema.codeSubmissions)).map((s) => s.attemptId).sort()).toEqual([timed.id, open.id].sort())

    // The writing sweeper, metrics repair and heavy worker see no work.
    await writingSweeper.sweep()
    expect(await metrics.repairMissingMetrics()).toBe(0)
    expect(heavy).not.toHaveBeenCalled()
    for (const table of ['sessions', 'events', 'snapshots', 'submissions', 'session_metrics']) {
      expect((await pool.query(`select count(*)::int n from ${table}`)).rows[0].n).toBe(0)
    }
  })

  it('locks language, starter, Run file and time limit once a student has started', async () => {
    const before = await invoke('patch', '/assignments/:id', { params: { id: assignmentId }, user: owner, body: { starter: { 'main.py': '# go\n' } } })
    expect(before.statusCode).toBe(200)
    await startAndClaim()
    for (const body of [{ starter: { 'main.py': '' } }, { language: 'javascript' }, { entry: 'notes.txt' }, { timeLimitMin: 30 }]) {
      const res = await invoke('patch', '/assignments/:id', { params: { id: assignmentId }, user: owner, body })
      expect(res.statusCode).toBe(409)
      expect(res.body.code).toBe('attempts_exist')
    }
    const allowed = await invoke('patch', '/assignments/:id', { params: { id: assignmentId }, user: owner, body: { title: 'Renamed', tests: [], published: false } })
    expect(allowed.statusCode).toBe(200)
    expect(allowed.body.assignment.title).toBe('Renamed')

    const foreign = await invoke('patch', '/assignments/:id', { params: { id: assignmentId }, user: otherInstructor, body: { title: 'Mine now' } })
    expect(foreign.statusCode).toBe(404)
    const roster = await invoke('get', '/assignments/:id/attempts', { params: { id: assignmentId }, user: owner })
    expect(roster.body.attempts).toHaveLength(1)
    expect(roster.body.attempts[0].studentName).toBe('Ada Student')
    // Under the limit, nothing says it is partial.
    expect(roster.body.capped).toBeUndefined()
  })

  it('the roster says when it shows only part of the attempts, and how many there are', async () => {
    const { ROSTER_LIMIT } = codeMod
    // ROSTER_LIMIT + 2 attempts by as many link identities, made in two statements.
    await pool.query(`
      with u as (
        insert into users (handle, role, name)
        select 'quiz-cap' || lpad(g::text, 5, '0'), 'student', 'Cap ' || lpad(g::text, 5, '0') from generate_series(1, $2::int) g
        returning id
      )
      insert into code_attempts (assignment_id, user_id, starter, files)
      select $1, u.id, '{}'::jsonb, '{}'::jsonb from u`, [assignmentId, ROSTER_LIMIT + 2])
    const roster = await invoke('get', '/assignments/:id/attempts', { params: { id: assignmentId }, user: owner })
    expect(roster.statusCode).toBe(200)
    expect(roster.body.attempts).toHaveLength(ROSTER_LIMIT)
    expect(roster.body.capped).toEqual({ shown: ROSTER_LIMIT, total: ROSTER_LIMIT + 2 })
    // The first in name order.
    expect(roster.body.attempts[0].studentName).toBe('Cap 00001')
    expect(roster.body.attempts.at(-1).studentName).toBe(`Cap ${String(ROSTER_LIMIT).padStart(5, '0')}`)
  })

  /**
   * Every route, run through its whole handler chain (requireUser,
   * requireInstructor and the limiters included), as each identity that is not
   * the owning instructor. Hidden tests must not appear in any answer: not the
   * name, the input, the expected output, a `hidden` flag, or how many there are.
   */
  it('never sends a hidden test to anyone but the owning instructor, on any route', async () => {
    const H = { name: 'HIDDEN-NAME-q7x', stdin: 'HIDDEN-STDIN-q7x', expected: 'HIDDEN-EXPECTED-q7x' }
    const H2 = { name: 'LATER-NAME-q7x', stdin: 'LATER-STDIN-q7x', expected: 'LATER-EXPECTED-q7x' }
    const created = await invoke('post', '/assignments', {
      user: owner,
      body: {
        title: 'Hidden leak check', language: 'python', entry: 'main.py', starter: { 'main.py': '' }, published: true,
        tests: [{ name: 'shown', stdin: '1\n', expected: '1\n' }, { ...H, hidden: true }],
      },
    })
    expect(created.statusCode).toBe(200)
    const tok = created.body.assignment.entryToken as string
    const aid = created.body.assignment.id as string

    /** Runs every layer of the route in order, stopping where one answers instead of calling next(). */
    async function through(method: string, path: string, opts: { body?: unknown; params?: Record<string, string>; user: typeof schema.users.$inferSelect | null }) {
      const route = code.stack.find((s: any) => s.route?.path === path && s.route.methods[method])?.route
      if (!route) throw new Error(`no route ${method} ${path}`)
      const res: any = {
        statusCode: 200, body: undefined as unknown, headersSent: false,
        status(n: number) { this.statusCode = n; return this },
        json(body: unknown) { this.body = body; this.headersSent = true; return this },
        send(body: unknown) { this.body = body; this.headersSent = true; return this },
        redirect(status: number) { this.statusCode = status; this.headersSent = true },
        setHeader() {}, getHeader() { return undefined }, append() {}, on() {}, cookie() {},
      }
      const req: any = { method: method.toUpperCase(), body: opts.body ?? {}, params: opts.params ?? {}, user: opts.user ?? undefined, query: {}, headers: {}, secure: false, ip: '127.0.0.1', app: { get: () => undefined } }
      for (const layer of route.stack) {
        let next = false
        await layer.handle(req, res, (err?: unknown) => { if (err) throw err; next = true })
        if (!next) break
      }
      return res as { statusCode: number; body: any }
    }

    const seen: Array<{ who: string; route: string; status: number; text: string }> = []
    const covered = new Set<string>()
    const call = async (who: string, user: typeof schema.users.$inferSelect | null, method: string, path: string, opts: { body?: unknown; params?: Record<string, string> } = {}) => {
      covered.add(`${method} ${path}`)
      const res = await through(method, path, { ...opts, user })
      seen.push({ who, route: `${method} ${path}`, status: res.statusCode, text: JSON.stringify(res.body ?? null) })
      return res
    }

    // Before anyone starts: the entry page, signed out and signed in.
    await call('anonymous', null, 'get', '/entry/:token', { params: { token: tok } })
    await call('student', student, 'get', '/entry/:token', { params: { token: tok } })
    // Start, open, claim, write, as the student.
    const started = await call('student', student, 'post', '/entry/:token/start', { params: { token: tok } })
    expect(started.statusCode).toBe(200)
    const id = started.body.attemptId as string
    const opened = await call('student', student, 'get', '/attempts/:id', { params: { id } })
    expect(opened.body.config.tests).toEqual([{ name: 'shown', stdin: '1\n', expected: '1\n' }])
    const claim = await call('student', student, 'post', '/attempts/:id/claim', { params: { id }, body: {} })
    const writer = claim.body.writer as string
    await call('student', student, 'post', '/attempts/:id/events', { params: { id }, body: { writer, events: [type(1, 0, 'print(input())')] } })
    await call('student', student, 'post', '/attempts/:id/events', { params: { id }, body: { writer, events: [type(9, 0, 'x')] } }) // a gap: 409 body
    await call('student', student, 'post', '/attempts/:id/events', { params: { id }, body: { writer: 'not-mine', events: [] } })
    await call('student', student, 'post', '/entry/:token/start', { params: { token: tok } }) // resume
    // The instructor adds another hidden test while the attempt is open.
    const patched = await invoke('patch', '/assignments/:id', { params: { id: aid }, user: owner, body: { tests: [{ name: 'shown', stdin: '1\n', expected: '1\n' }, { ...H, hidden: true }, { ...H2, hidden: true }] } })
    expect(patched.statusCode).toBe(200)
    const reopened = await call('student', student, 'get', '/attempts/:id', { params: { id } })
    expect(reopened.body.config.tests).toHaveLength(1)
    const inProgress = await call('student', student, 'get', '/attempts/:id/record', { params: { id } })
    expect(inProgress.body.viewer).toBe('student')
    expect(inProgress.body.config.tests).toEqual([{ name: 'shown', stdin: '1\n', expected: '1\n' }])
    await call('student', student, 'post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 0 } }) // unsent: 409 body
    const submitted = await call('student', student, 'post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 1 } })
    expect(submitted.body.submitted).toBe(true)
    const sealed = await call('student', student, 'get', '/attempts/:id/record', { params: { id } })
    expect(sealed.body.config.tests).toHaveLength(1)
    await call('student', student, 'get', '/attempts/:id', { params: { id } })
    await call('student', student, 'post', '/attempts/:id/claim', { params: { id }, body: {} }) // sealed: 409 body
    await call('student', student, 'post', '/attempts/:id/open', { params: { id }, body: { writer } }) // sealed: 409 body
    await call('student', student, 'get', '/entry/:token', { params: { token: tok } })
    await db.update(schema.assignments).set({ lockAt: new Date(Date.now() - 60_000) }).where(eq(schema.assignments.id, aid))
    await call('student', student, 'post', '/entry/:token/start', { params: { token: tok } }) // closed, own attempt
    await call('student', student, 'post', '/entry/:token/leave', { params: { token: tok } })

    // Someone else's attempt, and the instructor routes, as every identity that is not the owner.
    for (const [who, user] of [['anonymous', null], ['student', student], ['stranger', stranger], ['other instructor', otherInstructor]] as const) {
      await call(who, user, 'get', '/attempts/:id/record', { params: { id } })
      await call(who, user, 'get', '/assignments/:id', { params: { id: aid } })
      await call(who, user, 'patch', '/assignments/:id', { params: { id: aid }, body: { title: 'x' } })
      await call(who, user, 'get', '/assignments/:id/attempts', { params: { id: aid } })
      await call(who, user, 'post', '/assignments', { body: { title: 'x' } })
      await call(who, user, 'get', '/assignments/:id/setup', { params: { id: aid } })
      await call(who, user, 'post', '/assignments/:id/setup', { params: { id: aid }, body: { title: 'x' } })
      await call(who, user, 'post', '/assignments/:id/keep-writing', { params: { id: aid } })
      await call(who, user, 'post', '/lms/redeem', { body: { ticket: 'a'.repeat(43), assignment: aid } })
      await call(who, user, 'get', '/lms/open/:id', { params: { id: aid } })
      await call(who, user, 'get', '/settings')
      if (who !== 'student') {
        await call(who, user, 'get', '/attempts/:id', { params: { id } })
        await call(who, user, 'post', '/attempts/:id/claim', { params: { id }, body: {} })
        await call(who, user, 'post', '/attempts/:id/open', { params: { id }, body: { writer } })
        await call(who, user, 'post', '/attempts/:id/events', { params: { id }, body: { writer, events: [] } })
        await call(who, user, 'post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 1 } })
        await call(who, user, 'get', '/entry/:token', { params: { token: tok } })
        await call(who, user, 'post', '/entry/:token/start', { params: { token: tok }, body: { name: 'Someone' } })
      }
    }

    // Every route the router has was called above.
    const routes = code.stack.filter((s: any) => s.route).flatMap((s: any) => Object.keys(s.route.methods).map((m) => `${m} ${s.route.path}`))
    expect(routes.filter((r: string) => !covered.has(r))).toEqual([])

    const sentinels = [H.name, H.stdin, H.expected, H2.name, H2.stdin, H2.expected]
    for (const s of seen) {
      for (const word of sentinels) expect(s.text, `${s.who} ${s.route} (${s.status})`).not.toContain(word)
      expect(s.text, `${s.who} ${s.route}`).not.toMatch(/"hidden"\s*:/)
    }
    // Everyone but the owner was refused (so the sentinel check above is not passing on calls that never got far).
    // (The entry page and the settings route are public: the settings route says only whether staff can delete coding records.)
    for (const s of seen.filter((x) => x.who !== 'student' && x.route !== 'get /entry/:token' && x.route !== 'get /settings')) expect(s.status, `${s.who} ${s.route}`).toBeGreaterThanOrEqual(400)
    for (const s of seen.filter((x) => x.route === 'get /settings')) expect(JSON.parse(s.text)).toEqual({ dataDeletion: expect.any(Boolean) })
    // The instructor routes refused the student outright, not just with an empty answer.
    for (const s of seen.filter((x) => x.who === 'student' && /assignments/.test(x.route))) expect(s.status).toBe(403)

    // Sanity: the owner does get them, so the check above can see them when they are there.
    const own = await through('get', '/attempts/:id/record', { params: { id }, user: owner })
    expect(own.body.viewer).toBe('instructor')
    expect(own.body.config.tests.map((t: any) => t.name)).toEqual(['shown', H.name, H2.name])
    expect(JSON.stringify((await through('get', '/assignments/:id', { params: { id: aid }, user: owner })).body)).toContain(H.expected)
  })

  it('rejects a config whose Run file is not among the starter files', async () => {
    const res = await invoke('post', '/assignments', {
      user: owner, body: { title: 'x', language: 'python', entry: 'missing.py', starter: { 'main.py': '' } },
    })
    expect(res.statusCode).toBe(400)
  })
  /* ───────── Review fixes: late arrivals, entry, identity, test claims, paths, run output, roster ───────── */

  it('accepts edits inside the ingest grace after a timed deadline, and says from server time which arrived late', async () => {
    const { id, writer } = await startAndClaim()
    expect((await send(id, writer, [type(1, 0, 'x = 1\n')])).statusCode).toBe(200)
    await pool.query("update code_attempts set deadline_at = now() - interval '10 minutes' where id = $1", [id])
    await pool.query("update code_events set received_at = now() - interval '30 minutes' where attempt_id = $1", [id])
    // The events' own ts claims they are old; only the server's receipt time counts.
    const late = await send(id, writer, [type(2, 6, 'print(x)\n'), type(3, 15, '#')])
    expect(late.statusCode).toBe(200)

    const record = await invoke('get', '/attempts/:id/record', { params: { id }, user: owner })
    expect(record.body.late.afterDeadline).toMatchObject({ events: 2, firstSeq: 2 })
    expect(Date.parse(record.body.late.afterDeadline.firstReceivedAt)).toBeGreaterThan(Date.parse(record.body.late.afterDeadline.limit))
    expect(record.body.late.afterClose).toBeNull()
    const roster = await invoke('get', '/assignments/:id/attempts', { params: { id: assignmentId }, user: owner })
    expect(roster.body.attempts[0].summary.late.afterDeadline).toMatchObject({ events: 2, firstSeq: 2 })

    // Past the ingest grace: the sweeper seals what arrived (the test moves the deadline; event 1 still predates it).
    await pool.query("update code_attempts set deadline_at = now() - interval '20 minutes' where id = $1", [id])
    await pool.query("update code_events set received_at = now() - interval '15 minutes' where attempt_id = $1 and seq > 1", [id])
    expect(await attempts.sealExpiredCodeAttempts()).toBe(1)
    const [sub] = await db.select().from(schema.codeSubmissions)
    expect(sub.files['main.py']).toBe('x = 1\nprint(x)\n#')
    expect((sub.summary as any).late.afterDeadline).toMatchObject({ events: 2, firstSeq: 2 })

    // Untimed, after the assignment closed: the same, against lockAt.
    const other = await startAndClaim(stranger)
    await db.update(schema.assignments).set({ lockAt: new Date(Date.now() - 60_000) })
    expect((await send(other.id, other.writer, [type(1, 0, 'y')], {}, stranger)).statusCode).toBe(200)
    const closed = await invoke('get', '/attempts/:id/record', { params: { id: other.id }, user: owner })
    expect(closed.body.late).toMatchObject({ afterDeadline: null, afterClose: { events: 1, firstSeq: 1 } })
  })

  it('records nothing late for an attempt that was on time', async () => {
    const { id, writer } = await startAndClaim()
    await send(id, writer, [type(1, 0, 'a')])
    expect((await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 1 } })).statusCode).toBe(200)
    const [sub] = await db.select().from(schema.codeSubmissions)
    expect((sub.summary as any).late).toBeUndefined()
    expect((await invoke('get', '/attempts/:id/record', { params: { id }, user: owner })).body.late).toEqual({ afterDeadline: null, afterClose: null })
  })

  it('keeps a timed assignment’s instructions until the attempt starts, and an unpublished assignment’s name from strangers', async () => {
    const words = 'Read two ints, print the sum.'
    await db.update(schema.assignments).set({ timeLimitMin: 30 }).where(eq(schema.assignments.id, assignmentId))
    for (const user of [null, student]) {
      const before = await invoke('get', '/entry/:token', { params: { token }, user })
      expect(before.body.instructions).toBeNull()
      expect(before.body.instructionsWithheld).toBe('timed')
      expect(JSON.stringify(before.body)).not.toContain(words)
    }
    expect((await invoke('get', '/entry/:token', { params: { token }, user: owner })).body.instructions).toBe(words)
    const { id } = await startAndClaim()
    const after = await invoke('get', '/entry/:token', { params: { token } })
    expect(after.body).toMatchObject({ instructions: words, instructionsWithheld: null })
    expect((await invoke('get', '/attempts/:id', { params: { id } })).body.assignment.instructions).toBe(words)

    await db.update(schema.assignments).set({ published: 'false' }).where(eq(schema.assignments.id, assignmentId))
    for (const user of [null, stranger]) {
      const hidden = await invoke('get', '/entry/:token', { params: { token }, user })
      expect(hidden.body).toMatchObject({ state: 'unpublished', title: null, instructions: null })
      expect(JSON.stringify(hidden.body)).not.toContain('Sum two numbers')
    }
    expect((await invoke('get', '/entry/:token', { params: { token }, user: owner })).body.title).toBe('Sum two numbers')
    expect((await invoke('get', '/entry/:token', { params: { token } })).body.title).toBe('Sum two numbers')
  })

  it('shows the instructor every attempt under one typed name, whose identity each is, and when each started', async () => {
    const first = await startAndClaim()
    // The same name again from a fresh browser (a private window, or "Not me").
    const again = await invoke('post', '/entry/:token/start', { params: { token }, user: null, body: { name: ' ada   student ' } })
    expect(again.statusCode).toBe(200)
    expect(again.body.attemptId).not.toBe(first.id)
    await invoke('post', '/entry/:token/start', { params: { token }, user: owner, body: { name: 'Ada Student' } })
    const roster = await invoke('get', '/assignments/:id/attempts', { params: { id: assignmentId }, user: owner })
    const rows = roster.body.attempts as any[]
    const ada = rows.filter((a) => a.studentName.toLowerCase() === 'ada student')
    expect(ada).toHaveLength(2)
    for (const a of ada) expect(a).toMatchObject({ sameNameAttempts: 2, nameTyped: true })
    for (const a of ada) expect(Date.parse(a.startedAt)).toBeGreaterThan(0)
    expect(new Set(ada.map((a) => a.userId)).size).toBe(2)
    expect(rows.find((a) => a.studentName === 'Owner')).toMatchObject({ nameTyped: false, sameNameAttempts: 1, userId: owner.id })
  })

  it('never renames an account from the entry page, and a new name on a link identity is a new identity', async () => {
    // An instructor previewing their own link with a test name.
    const preview = await invoke('post', '/entry/:token/start', { params: { token }, user: owner, body: { name: 'Test Student' } })
    expect(preview.statusCode).toBe(200)
    expect(preview.body.studentName).toBe('Owner')
    expect(preview.cookies).toEqual({})
    const again = await invoke('post', '/entry/:token/start', { params: { token }, user: owner, body: { name: 'Another Test' } })
    expect(again.body).toMatchObject({ attemptId: preview.body.attemptId, resumed: true })
    expect(again.cookies).toEqual({})
    // A student who came from the LMS (an account, not a link identity).
    const [lms] = await db.insert(schema.users).values({ handle: 'lti-abc-123', role: 'student', name: 'Lee From Canvas' }).returning()
    const fromLms = await invoke('post', '/entry/:token/start', { params: { token }, user: lms, body: { name: 'Somebody Else' } })
    expect(fromLms.statusCode).toBe(200)
    expect(fromLms.cookies).toEqual({})
    const names = async () => Object.fromEntries((await db.select().from(schema.users)).map((u) => [u.id, u.name]))
    expect((await names())[owner.id]).toBe('Owner')
    expect((await names())[lms.id]).toBe('Lee From Canvas')
    expect((await invoke('get', '/entry/:token', { params: { token }, user: lms })).body.nameEditable).toBe(false)

    // A link identity already named (on any assignment) typing another name: a new identity; the old name stays.
    const other = await invoke('post', '/entry/:token/start', { params: { token }, body: { name: 'Bea Typed' } })
    expect(other.cookies.asu_uid).toBeTruthy()
    expect((await names())[student.id]).toBe('Ada Student')
    expect((await names())[other.cookies.asu_uid]).toBe('Bea Typed')
    // A link identity with no name yet takes the typed one, in place.
    const [guest] = await db.insert(schema.users).values({ handle: 'quiz-cccccc', role: 'student', name: 'Guest writer' }).returning()
    const named = await invoke('post', '/entry/:token/start', { params: { token }, user: guest, body: { name: 'Cy Guest' } })
    expect(named.cookies).toEqual({})
    expect((await names())[guest.id]).toBe('Cy Guest')
  })

  it('does not take a browser’s test counts, or test rows for tests it was never sent, at its word', async () => {
    const { id, writer } = await startAndClaim()
    const row = (name: string, extra: Record<string, unknown> = {}) => ({ name, passed: true, stdin: '?', expected: '?', actual: '?', note: null, ...extra })
    const forged = {
      v: 1, kind: 'tests', status: 'ok', stdin: null, stdout: null, stderr: null, error: null, files: null, detail: null, junk: 'JUNK-q7x',
      tests: [row('sample', { hidden: true }), row('sample'), row('Hidden one', { hidden: true }), row('secret'), row('extra'), row('sample')],
    }
    const res = await send(id, writer, [
      { seq: 1, ts: 1, type: 'run', runId: 'f1', language: 'python', entry: 'main.py', tests: true },
      { seq: 2, ts: 2, type: 'run.end', runId: 'f1', status: 'ok', ms: 5, passed: 50, failed: 0 },
    ], { runs: [{ runId: 'f1', output: forged }] })
    expect(res.statusCode).toBe(200)

    const summaryNow = async () => (await invoke('get', '/assignments/:id/attempts', { params: { id: assignmentId }, user: owner })).body.attempts[0].summary
    const s = await summaryNow()
    expect(s).toMatchObject({ testsPassed: null, testsFailed: null, testsReportedBy: 'student-browser', testsBeyondVisible: { passed: 50, failed: 0, visibleTests: 1 } })
    const record = await invoke('get', '/attempts/:id/record', { params: { id }, user: owner })
    expect(record.body.runs).toHaveLength(1)
    expect(record.body.runs[0].reportedBy).toBe('student-browser')
    // Rows marked hidden are never kept, and the instructor is not shown a row named after the hidden test:
    // the workspace never ran it. Unknown keys are gone too.
    expect(record.body.runs[0].output.tests.map((t: any) => t.name)).toEqual(['sample', 'extra', 'sample'])
    const [stored] = await db.select().from(schema.codeRuns)
    for (const text of [JSON.stringify(record.body.runs), JSON.stringify(stored.output)]) {
      expect(text).not.toMatch(/"hidden"|JUNK-q7x|Hidden one/)
    }
    expect(JSON.stringify(record.body.runs)).not.toContain('"secret"')
    // The student's own view keeps the row it uploaded, so what the instructor's view leaves out reveals no hidden name.
    const own = await invoke('get', '/attempts/:id/record', { params: { id } })
    expect(own.body.runs[0].output.tests.map((t: any) => t.name)).toEqual(['sample', 'secret', 'extra', 'sample'])

    // An honest result within the visible tests is reported as it was.
    await send(id, writer, [
      { seq: 3, ts: 3, type: 'run', runId: 'f2', language: 'python', entry: 'main.py', tests: true },
      { seq: 4, ts: 4, type: 'run.end', runId: 'f2', status: 'ok', ms: 5, passed: 1, failed: 0 },
    ])
    expect(await summaryNow()).toMatchObject({ testsPassed: 1, testsFailed: 0, testsReportedBy: 'student-browser' })
    expect((await summaryNow()).testsBeyondVisible).toBeUndefined()
  })

  it('judges a sealed attempt’s test results by the tests it was given, not by later edits to them', async () => {
    const { id, writer } = await startAndClaim()
    const result = { v: 1, kind: 'tests', status: 'ok', stdin: null, stdout: null, stderr: null, error: null, files: null, detail: null,
      tests: [{ name: 'sample', passed: true, stdin: '1\n2\n', expected: '3\n', actual: '3\n', note: null }] }
    await send(id, writer, [
      { seq: 1, ts: 1, type: 'run', runId: 't1', language: 'python', entry: 'main.py', tests: true },
      { seq: 2, ts: 2, type: 'run.end', runId: 't1', status: 'ok', ms: 5, passed: 1, failed: 0 },
    ], { runs: [{ runId: 't1', output: result }] })
    expect((await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 2 } })).statusCode).toBe(200)
    // The instructor then removes and renames tests.
    const patched = await invoke('patch', '/assignments/:id', { params: { id: assignmentId }, user: owner, body: { tests: [{ name: 'renamed', stdin: '', expected: '' }, { name: 'sample', stdin: '', expected: '', hidden: true }] } })
    expect(patched.statusCode).toBe(200)
    const roster = await invoke('get', '/assignments/:id/attempts', { params: { id: assignmentId }, user: owner })
    expect(roster.body.attempts[0].summary).toMatchObject({ testsPassed: 1, testsFailed: 0, testsReportedBy: 'student-browser' })
    await invoke('patch', '/assignments/:id', { params: { id: assignmentId }, user: owner, body: { tests: [] } })
    expect((await invoke('get', '/assignments/:id/attempts', { params: { id: assignmentId }, user: owner })).body.attempts[0].summary.testsPassed).toBe(1)
    // The stored row is as uploaded; the record still shows it.
    expect((await db.select().from(schema.codeRuns))[0].output).toMatchObject({ tests: [{ name: 'sample', passed: true }] })
    expect((await invoke('get', '/attempts/:id/record', { params: { id }, user: owner })).body.runs[0].output.tests.map((t: any) => t.name)).toEqual(['sample'])
  })

  it('gives new files only names the runner can run, keeps older names editable, and holds the workspace to the runner’s size', async () => {
    const { id, writer } = await startAndClaim()
    for (const name of ['notes (1).txt', 'main (copy).py', 'héllo.py', '__proto__', 'constructor', 'toString']) {
      const created = await send(id, writer, [{ seq: 1, ts: 1, type: 'file.create', file: name, content: 'hi', cause: { kind: 'type' } }])
      expect(created.statusCode, name).toBe(400)
      const renamed = await send(id, writer, [{ seq: 1, ts: 1, type: 'file.rename', file: 'notes.txt', to: name }])
      expect(renamed.statusCode, name).toBe(400)
    }
    expect((await db.select().from(schema.codeAttempts))[0]).toMatchObject({ lastSeq: 0, files: { 'main.py': '', 'notes.txt': 'hint\n' } })

    // An attempt recorded before the rule, already holding such names, keeps working.
    const older = { 'main.py': '', 'old (1).py': 'a', toString: 'b' }
    await pool.query('update code_attempts set starter = $2::jsonb, files = $2::jsonb where id = $1', [id, JSON.stringify(older)])
    const kept = await send(id, writer, [
      type(1, 1, 'z', 'old (1).py'),
      type(2, 1, 'y', 'toString'),
      { seq: 3, ts: 3, type: 'file.rename', file: 'old (1).py', to: 'old1.py' },
      { seq: 4, ts: 4, type: 'file.delete', file: 'toString', content: 'by' },
    ])
    expect(kept.statusCode).toBe(200)
    expect((await db.select().from(schema.codeAttempts))[0].files).toEqual({ 'main.py': '', 'old1.py': 'az' })

    // Starter files and the Run file follow the same rule.
    for (const body of [
      { starter: { 'main (copy).py': '' }, entry: 'main (copy).py' },
      { starter: { 'main.py': '', constructor: '' }, entry: 'main.py' },
    ]) {
      const res = await invoke('post', '/assignments', { user: owner, body: { title: 't', language: 'python', ...body } })
      expect(res.statusCode).toBe(400)
    }

    // The runner refuses a workspace over 5,000,000 UTF-8 bytes; so does ingest, for an event that grows past it.
    const big = 'é'.repeat(199_000) // 398,000 bytes
    const create = (seq: number, i: number) => ({ seq, ts: seq, type: 'file.create' as const, file: `data${i}.txt`, content: big, cause: { kind: 'paste.external' as const } })
    const twelve = Array.from({ length: 12 }, (_, i) => create(5 + i, i))
    expect((await send(id, writer, twelve)).statusCode).toBe(200) // about 4.78 MB
    const over = await send(id, writer, [create(17, 12)])
    expect(over.statusCode).toBe(400)
    expect(over.body.error).toMatch(/too large/)
    // Shrinking is always allowed.
    expect((await send(id, writer, [{ seq: 17, ts: 17, type: 'file.delete', file: 'data0.txt', content: big }])).statusCode).toBe(200)
    expect((await send(id, writer, [create(18, 12)])).statusCode).toBe(200)
  })

  it('serves run output only for runs in the record, within a per-attempt budget, and keeps the rest at seal', async () => {
    const { id, writer } = await startAndClaim()
    const output = (text: string) => ({ v: 1, kind: 'program', status: 'ok', stdin: null, stdout: { head: text, tail: '', truncated: false, bytes: text.length }, stderr: null, error: null, tests: [], files: null, detail: null })
    const runEvent = (seq: number, runId: string) => ({ seq, ts: seq, type: 'run' as const, runId, language: 'python', entry: 'main.py' })
    const record = async () => (await invoke('get', '/attempts/:id/record', { params: { id }, user: owner })).body

    // Output for runs with no run event: the request still succeeds (the workspace would stop recording on a refusal), nothing is served.
    const orphans = await send(id, writer, [], { runs: [0, 1, 2].map((i) => ({ runId: `early${i}`, output: output('A'.repeat(200_000)) })) })
    expect(orphans.statusCode).toBe(200)
    expect((await record()).runs).toEqual([])
    // A workspace sending a backlog can upload a run's output before its event: it is served once the event is in.
    await send(id, writer, [runEvent(1, 'early0')])
    expect((await record()).runs.map((r: any) => r.runId)).toEqual(['early0'])

    // Past the byte budget a run keeps only its outline.
    let seq = 1
    for (let batch = 0; batch < 2; batch++) {
      const ids = Array.from({ length: 15 }, (_, i) => `big${batch}-${i}`)
      const res = await send(id, writer, ids.map((r) => runEvent(++seq, r)), { runs: ids.map((runId) => ({ runId, output: output('B'.repeat(250_000)) })) })
      expect(res.statusCode).toBe(200)
    }
    const stored = (await pool.query("select coalesce(sum(octet_length(output::text)), 0)::bigint n from code_runs where attempt_id = $1", [id])).rows[0].n
    expect(Number(stored)).toBeLessThan(6_100_000)
    const served = await record()
    expect(served.runs).toHaveLength(31)
    expect(Buffer.byteLength(JSON.stringify(served.runs))).toBeLessThan(6_100_000)
    expect(served.runs.at(-1).output).toMatchObject({ stdout: null, detail: expect.stringMatching(/not kept/) })
    expect(served.runOutputLimits).toEqual({ runs: 1000, bytes: 6_000_000 })

    // Past the run budget nothing more is stored, and the reply says which were not kept.
    const fill = 1000 - 33
    for (let done = 0; done < fill; done += 20) {
      const n = Math.min(20, fill - done)
      expect((await send(id, writer, [], { runs: Array.from({ length: n }, (_, i) => ({ runId: `tiny${done + i}`, output: output('t') })) })).statusCode).toBe(200)
    }
    const full = await send(id, writer, [], { runs: [{ runId: 'one-too-many', output: output('t') }] })
    expect(full.statusCode).toBe(200)
    expect(full.body.runsNotKept).toEqual([{ runId: 'one-too-many', reason: 'limit' }])
    expect((await pool.query('select count(*)::int n from code_runs where attempt_id = $1', [id])).rows[0].n).toBe(1000)

    // Sealing deletes nothing: the outputs no run event claimed stay stored (still counted against the
    // limits, so nothing more is stored), and the record still serves only the runs in it.
    const before = (await pool.query('select run_id, output from code_runs where attempt_id = $1 order by id', [id])).rows
    expect((await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: seq } })).statusCode).toBe(200)
    const left = (await pool.query('select run_id, output from code_runs where attempt_id = $1 order by id', [id])).rows
    expect(left).toEqual(before)
    expect(left).toHaveLength(1000)
    expect(left.map((r: any) => r.run_id)).toContain('early1')
    expect((await record()).runs).toHaveLength(31)
  })

  it('advances live roster summaries with only the new events, and answers a roster over budget with what it has', async () => {
    const { id, writer } = await startAndClaim()
    await send(id, writer, [type(1, 0, 'a'), type(2, 1, 'b'), type(3, 2, 'c')])
    const ctx = { lockAt: null, tests: [] }
    const first = await attempts.liveSummaries([{ id, lastSeq: 3, deadlineAt: null }], ctx)
    expect(first.get(id)).toMatchObject({ asOfSeq: 3, pending: false, summary: { events: 3 } })
    await send(id, writer, [type(4, 3, 'd'), { seq: 5, ts: 1005, type: 'edit', file: 'main.py', changes: [{ o: 0, r: 'a', t: '' }], cause: { kind: 'delete' } }])
    const second = await attempts.liveSummaries([{ id, lastSeq: 5, deadlineAt: null }], ctx)
    const { summarize } = await import('../src/lib/code/summary')
    const [row] = await db.select().from(schema.codeAttempts)
    expect(second.get(id)!.summary).toEqual({
      ...summarize(row.starter, await attempts.loadEvents(db, id)), testsReportedBy: 'student-browser',
      // What a live summary is measured against: the limits and tests as they are now.
      basis: { asOf: 'now', at: expect.any(String), lockAt: null, deadlineAt: null, visibleTests: 0 },
    })

    // Out of time for this request: the summary it had, marked as behind, and a refresh in the background.
    await send(id, writer, [type(6, 3, 'e')])
    const busy = await attempts.liveSummaries([{ id, lastSeq: 6, deadlineAt: null }], ctx, -1)
    expect(busy.get(id)).toMatchObject({ asOfSeq: 5, pending: true, summary: { events: 5 } })
    await vi.waitFor(async () => {
      expect((await attempts.liveSummaries([{ id, lastSeq: 6, deadlineAt: null }], ctx, -1)).get(id)).toMatchObject({ asOfSeq: 6, pending: false })
    })
    // The roster route says how current each live summary is.
    const roster = await invoke('get', '/assignments/:id/attempts', { params: { id: assignmentId }, user: owner })
    expect(roster.body.attempts[0]).toMatchObject({ events: 6, summaryAsOfSeq: 6, summaryPending: false, summary: { events: 6 } })
    expect(Date.parse(roster.body.attempts[0].summaryComputedAt)).toBeGreaterThan(0)
  })

  /** Roster cost with a class in progress (the review's R-C). Run with CODE_ROSTER_BENCH=1. */
  it.runIf(!!process.env.CODE_ROSTER_BENCH)('roster cost with a class in progress', async () => {
    const N = Number(process.env.RN ?? 30), E = Number(process.env.RE ?? 4000)
    const all: Array<{ id: string; writer: string; user: typeof schema.users.$inferSelect }> = []
    for (let i = 0; i < N; i++) {
      const [u] = await db.insert(schema.users).values({ handle: 'quiz-p' + i, role: 'student', name: 'P' + i }).returning()
      const s = await startAndClaim(u)
      let seq = 0
      for (let b = 0; b < E / 500; b++) {
        const evs: CodeEvent[] = []
        for (let k = 0; k < 500; k++) { seq++; evs.push(type(seq, seq - 1, String.fromCharCode(97 + (seq % 26)))) }
        const r = await send(s.id, s.writer, evs, {}, u)
        if (r.statusCode !== 200) throw new Error(JSON.stringify(r.body))
      }
      all.push({ ...s, user: u })
    }
    attempts.resetLiveSummaries?.()
    const time = async (label: string) => {
      const t = performance.now()
      const r = await invoke('get', '/assignments/:id/attempts', { params: { id: assignmentId }, user: owner })
      const pending = r.body.attempts.filter((a: any) => a.summaryPending).length
      console.log(label, Math.round(performance.now() - t), 'ms', r.statusCode, r.body.attempts.length, 'pending', pending)
    }
    await time('ROSTER cold')
    await time('ROSTER warm')
    for (const s of all) await send(s.id, s.writer, [type(E + 1, E, 'z')], {}, s.user)
    await time('ROSTER after one event each')
    // After the close, inside the ingest grace: late arrivals are worked out too.
    await db.update(schema.assignments).set({ lockAt: new Date(Date.now() - 60_000) }).where(eq(schema.assignments.id, assignmentId))
    for (const s of all) await send(s.id, s.writer, [type(E + 2, E + 1, 'y')], {}, s.user)
    await time('ROSTER after close, one late event each')
    await time('ROSTER after close, again')
  }, 600_000)

  /* ───────────── review round 2 ───────────── */

  const ev = (e: Record<string, unknown>) => e as unknown as CodeEvent
  const recordOf = (id: string, user = owner) => invoke('get', '/attempts/:id/record', { params: { id }, user })
  const rosterOf = async () => (await invoke('get', '/assignments/:id/attempts', { params: { id: assignmentId }, user: owner })).body.attempts as any[]

  it('stores U+0000 and half surrogate pairs exactly, so such text never stops a record and replays to what the editor held', async () => {
    const { id, writer } = await startAndClaim()
    const events: CodeEvent[] = [
      type(1, 0, 'print("a\u0000b")'),
      type(2, 0, "x = '😀'\n"),
      // A change that replaces only the low half of an emoji, as a split edit can.
      ev({ seq: 3, ts: 3, type: 'edit', file: 'main.py', changes: [{ o: 6, r: '\ude00', t: '\ude03' }], cause: { kind: 'tool' } }),
      // Keys and values the codec uses for itself must come back as they were.
      ev({ seq: 4, ts: 4, type: 'meta', info: { '~u16': 'x', '~~u16': '\\u0000', 'k\u0000': 'nul key', '~u16:y': 'z' } }),
      type(5, 0, '\\u0041 \\\\ \ud800'),
      ev({ seq: 6, ts: 6, type: 'run', runId: 'r1', language: 'python', entry: 'main.py' }),
    ]
    const ok = await send(id, writer, events, { runs: [{ runId: 'r1', output: { kind: 'program', status: 'ok', stdout: 'a\u0000b\nx\ud800y\n', stderr: '\udfff' } }] })
    expect(ok.statusCode).toBe(200)
    expect(ok.body.lastSeq).toBe(6)
    expect(ok.body.runsNotKept).toBeUndefined()
    const after = type(7, 0, 'z')
    expect((await send(id, writer, [after])).statusCode).toBe(200)

    const rec = await recordOf(id)
    expect(rec.body.events).toEqual([...events, after])
    const replayed = replay(rec.body.starter, rec.body.events)
    expect(replayed.problem).toBeNull()
    expect(replayed.files).toEqual(rec.body.files)
    expect(rec.body.files['main.py']).toBe('z\\u0041 \\\\ \ud800x = \'😃\'\nprint("a\u0000b")')
    expect(rec.body.runs[0].output.stdout.head).toBe('a\u0000b\nx\ud800y\n')
    expect(rec.body.runs[0].output.stderr.head).toBe('\udfff')

    const done = await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 7, reflection: 'from the PDF\u0000 ok \ud800' } })
    expect(done.statusCode).toBe(200)
    const [sub] = await db.select().from(schema.codeSubmissions)
    expect(sub.files).toEqual(rec.body.files)
    expect(sub.reflection).toBe('from the PDF� ok �')
    // Plain values are stored as they were: SQL that looks inside still sees them.
    const raw = await pool.query(`select data->>'file' as file from code_events where attempt_id = $1 and seq = 1`, [id])
    expect(raw.rows[0].file).toBe('main.py')
  })

  it('takes a run noted as started without typed input (no JSPI) like any run, and the record and seal keep it', async () => {
    const { id, writer } = await startAndClaim()
    const events: CodeEvent[] = [
      type(1, 0, 'x'),
      ev({ seq: 2, ts: 2, type: 'run', runId: 'r1', language: 'python', entry: 'main.py' }),
      // Not an edit, so never one of the shapes the record page counts (recordChecks.ts eventShapeProblem).
      ev({ seq: 3, ts: 3, type: 'meta', info: { kind: 'no-typed-input', runId: 'r1' } }),
      ev({ seq: 4, ts: 4, type: 'run.end', runId: 'r1', status: 'error', ms: 20, errorType: 'EOFError', errorLine: 1, errorFile: 'main.py' }),
    ]
    const ok = await send(id, writer, events)
    expect(ok.statusCode).toBe(200)
    expect(ok.body.lastSeq).toBe(4)
    const rec = await recordOf(id)
    expect(rec.body.events).toEqual(events)
    expect(rec.body.shapes.events).toBe(0)
    const done = await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 4 } })
    expect(done.statusCode).toBe(200)
  })

  it('never refuses a batch over its run outputs, and refuses input it cannot use with a 400, not a 500', async () => {
    const { id, writer } = await startAndClaim()
    const huge = { kind: 'program', status: 'ok', stdout: 'x'.repeat(1_000_000) }
    const r = await send(id, writer, [type(1, 0, 'a')], { runs: [null, { runId: 'bad id!' }, { runId: 'r1', output: huge }, { runId: 'r2', output: 'text' }, ...Array.from({ length: 25 }, (_, i) => ({ runId: `m${i}`, output: {} }))] })
    expect(r.statusCode).toBe(200)
    expect(r.body.lastSeq).toBe(1)
    expect(r.body.runsNotKept).toEqual(expect.arrayContaining([{ runId: 'r1', reason: 'invalid' }, { runId: 'r2', reason: 'invalid' }, { runId: 'm24', reason: 'invalid' }]))
    expect((await send(id, writer, [type(2, 1, 'b')], { runs: 'nonsense' })).statusCode).toBe(200)
    const bad = await invoke('post', '/assignments', { user: owner, body: { title: 't', language: 'python', entry: 'main.py', starter: { 'main.py': '' }, tests: [null] } })
    expect(bad.statusCode).toBe(400)
    // Text an instructor pastes from a PDF is kept (title and instructions) or stored exactly (tests).
    const odd = await invoke('post', '/assignments', { user: owner, body: { title: 'T\u0000', instructions: 'I\u0000', language: 'python', entry: 'main.py', starter: { 'main.py': 'a\u0000' }, tests: [{ name: 'n', stdin: '\u0000', expected: '\ud800' }] } })
    expect(odd.statusCode).toBe(200)
    expect(odd.body.config.starter['main.py']).toBe('a\u0000')
    expect(odd.body.config.tests[0]).toMatchObject({ stdin: '\u0000', expected: '\ud800' })
    expect(odd.body.assignment.title).toBe('T�')
    // A typed name with a NUL in it is a name, not a 500.
    const started = await invoke('post', '/entry/:token/start', { params: { token }, user: null, body: { name: 'Ann\u0000 Lee' } })
    expect(started.statusCode).toBe(200)
    expect(started.body.studentName).toBe('Ann Lee')
  })

  it('links identities made in one browser, on the roster and the record, and bounds new identities per address', async () => {
    codeMod.resetIdentityMints()
    await invoke('patch', '/assignments/:id', { user: owner, params: { id: assignmentId }, body: { timeLimitMin: 30, instructions: 'SECRET TIMED PROBLEM' } })
    // A throwaway name, from a browser with no identity yet.
    const s1 = await invoke('post', '/entry/:token/start', { params: { token }, user: null, body: { name: 'zz throwaway' } })
    const u1 = (await db.select().from(schema.users).where(eq(schema.users.id, s1.cookies.asu_uid)))[0]
    expect(u1.browserLineage).toBeNull()
    // The same browser types a real name: a new identity and attempt, linked to the first.
    const s2 = await invoke('post', '/entry/:token/start', { params: { token }, user: u1, body: { name: 'Real Student' } })
    expect(s2.body.resumed).toBe(false)
    const u2 = (await db.select().from(schema.users).where(eq(schema.users.id, s2.cookies.asu_uid)))[0]
    expect(u2.browserLineage).toBe(u1.id)
    // "Not me", then a third name: still the same browser.
    const left = await invoke('post', '/entry/:token/leave', { params: { token }, user: u2 })
    const u3 = (await db.select().from(schema.users).where(eq(schema.users.id, left.cookies.asu_uid)))[0]
    expect(u3.browserLineage).toBe(u1.id)
    const s3 = await invoke('post', '/entry/:token/start', { params: { token }, user: u3, body: { name: 'Third' } })
    // Another browser altogether is not linked.
    const other = await startAndClaim(stranger)

    const roster = await rosterOf()
    const row = (aid: string) => roster.find((r) => r.id === aid)
    expect(row(s2.body.attemptId).sameBrowser.map((x: any) => [x.attemptId, x.name])).toEqual([[s1.body.attemptId, 'zz throwaway'], [s3.body.attemptId, 'Third']])
    expect(row(s1.body.attemptId).sameBrowser.map((x: any) => x.attemptId)).toEqual([s2.body.attemptId, s3.body.attemptId])
    expect(row(other.id).sameBrowser).toEqual([])
    expect(new Date(row(s2.body.attemptId).sameBrowser[0].startedAt).getTime()).toBeLessThanOrEqual(new Date(row(s2.body.attemptId).startedAt).getTime())
    const rec = await recordOf(s3.body.attemptId)
    expect(rec.body.nameTyped).toBe(true)
    expect(rec.body.sameBrowser.map((x: any) => x.name)).toEqual(['zz throwaway', 'Real Student'])
    // None of these was submitted before the next began: they were open at once.
    expect(rec.body.sameBrowser.map((x: any) => x.oneAfterOther)).toEqual([false, false])
    // Once one was submitted before another started (a lab computer used in turn), the roster says so plainly.
    await db.update(schema.codeAttempts).set({ submittedAt: new Date(Date.now() - 60_000), startedAt: new Date(Date.now() - 120_000) }).where(eq(schema.codeAttempts.id, s1.body.attemptId))
    expect((await rosterOf()).find((r) => r.id === s3.body.attemptId).sameBrowser.map((x: any) => x.oneAfterOther)).toEqual([true, false])
    // The student's own record names nobody else.
    expect((await recordOf(s3.body.attemptId, u3)).body.sameBrowser).toEqual([])

    // New identities per address are bounded (a script rotating its cookie).
    const mintsPerHour = codeMod.IDENTITY_MINTS.perHour
    codeMod.IDENTITY_MINTS.perHour = 2
    try {
      codeMod.resetIdentityMints()
      expect((await invoke('post', '/entry/:token/leave', { params: { token }, user: null })).statusCode).toBe(200)
      expect((await invoke('post', '/entry/:token/start', { params: { token }, user: null, body: { name: 'B' } })).statusCode).toBe(200)
      const third = await invoke('post', '/entry/:token/start', { params: { token }, user: null, body: { name: 'C' } })
      expect(third.statusCode).toBe(429)
      expect((await invoke('post', '/entry/:token/leave', { params: { token }, user: null })).statusCode).toBe(429)
      // Resuming needs no new identity.
      expect((await invoke('post', '/entry/:token/start', { params: { token }, user: u3, body: { name: 'Third' } })).body.resumed).toBe(true)
    } finally {
      codeMod.IDENTITY_MINTS.perHour = mintsPerHour
      codeMod.resetIdentityMints()
    }
  })

  it('lets a whole class behind one address start at once, and refills new identities over the hour', async () => {
    expect(codeMod.IDENTITY_MINTS.perHour).toBeGreaterThanOrEqual(3_000)
    const mintsPerHour = codeMod.IDENTITY_MINTS.perHour
    codeMod.IDENTITY_MINTS.perHour = 20
    const realNow = Date.now
    try {
      codeMod.resetIdentityMints()
      // An exam start: the whole bucket at once.
      for (let i = 0; i < 20; i++) expect((await invoke('post', '/entry/:token/leave', { params: { token }, user: null })).statusCode).toBe(200)
      expect((await invoke('post', '/entry/:token/leave', { params: { token }, user: null })).statusCode).toBe(429)
      // Half an hour later, half of it is back.
      const later = realNow() + 30 * 60_000
      Date.now = () => later
      for (let i = 0; i < 10; i++) expect((await invoke('post', '/entry/:token/leave', { params: { token }, user: null })).statusCode).toBe(200)
      expect((await invoke('post', '/entry/:token/leave', { params: { token }, user: null })).statusCode).toBe(429)
    } finally {
      Date.now = realNow
      codeMod.IDENTITY_MINTS.perHour = mintsPerHour
      codeMod.resetIdentityMints()
    }
  })

  it('never presents a test run that stopped part way as a complete result', async () => {
    const { id, writer } = await startAndClaim()
    await invoke('patch', '/assignments/:id', { user: owner, params: { id: assignmentId }, body: { tests: Array.from({ length: 5 }, (_, i) => ({ name: 't' + i, stdin: '', expected: '' })) } })
    const summary = async () => (await rosterOf())[0].summary
    await send(id, writer, [
      ev({ seq: 1, ts: 1, type: 'run', runId: 'a', language: 'python', entry: 'main.py', tests: true }),
      ev({ seq: 2, ts: 2, type: 'run.end', runId: 'a', status: 'stopped', ms: 5, passed: 2, failed: 0, total: 5 }),
    ])
    expect(await summary()).toMatchObject({ testsPassed: 2, testsFailed: 0, testsTotal: 5, testsComplete: false, testsStatus: 'stopped' })
    // Stopped, from a workspace that did not send a total: not known to be complete.
    await send(id, writer, [
      ev({ seq: 3, ts: 3, type: 'run', runId: 'b', language: 'python', entry: 'main.py', tests: true }),
      ev({ seq: 4, ts: 4, type: 'run.end', runId: 'b', status: 'stopped', ms: 5, passed: 2, failed: 0 }),
    ])
    expect(await summary()).toMatchObject({ testsTotal: null, testsComplete: null })
    await send(id, writer, [
      ev({ seq: 5, ts: 5, type: 'run', runId: 'c', language: 'python', entry: 'main.py', tests: true }),
      ev({ seq: 6, ts: 6, type: 'run.end', runId: 'c', status: 'ok', ms: 5, passed: 4, failed: 1, total: 5 }),
    ])
    expect(await summary()).toMatchObject({ testsPassed: 4, testsFailed: 1, testsTotal: 5, testsComplete: true })
    // A run that set out to run more tests than students are shown is not a result.
    await send(id, writer, [
      ev({ seq: 7, ts: 7, type: 'run', runId: 'd', language: 'python', entry: 'main.py', tests: true }),
      ev({ seq: 8, ts: 8, type: 'run.end', runId: 'd', status: 'stopped', ms: 5, passed: 1, failed: 0, total: 40 }),
    ])
    expect(await summary()).toMatchObject({ testsPassed: null, testsFailed: null, testsBeyondVisible: { passed: 1, failed: 0, visibleTests: 5 } })
  })

  it('states late arrivals and the test bound of a sealed attempt as they were at seal, whatever is edited later', async () => {
    const { id, writer } = await startAndClaim()
    await send(id, writer, [
      type(1, 0, 'a'),
      ev({ seq: 2, ts: 2, type: 'run', runId: 'a', language: 'python', entry: 'main.py', tests: true }),
      ev({ seq: 3, ts: 3, type: 'run.end', runId: 'a', status: 'ok', ms: 5, passed: 1, failed: 0, total: 1 }),
    ])
    // In progress: measured now.
    const live = await recordOf(id)
    expect(live.body.basis).toMatchObject({ asOf: 'now', visibleTests: 1, lockAt: null })
    await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 3 } })
    // Closes moved to before the events arrived, and the visible tests changed, after the seal.
    await invoke('patch', '/assignments/:id', { user: owner, params: { id: assignmentId }, body: {
      lockAt: new Date(Date.now() - 3_600_000).toISOString(),
      tests: [{ name: 'x', stdin: '', expected: '' }, { name: 'y', stdin: '', expected: '' }],
    } })
    const rec = await recordOf(id)
    expect(rec.body.basis).toMatchObject({ asOf: 'seal', lockAt: null, visibleTests: 1 })
    expect(rec.body.late).toEqual({ afterDeadline: null, afterClose: null })
    const row = (await rosterOf())[0]
    expect(row.summary.late).toBeUndefined()
    expect(row.summary).toMatchObject({ testsPassed: 1, testsComplete: true, basis: { asOf: 'seal', visibleTests: 1 } })
  })

  it('states edits whose shape the workspace never produces, and checks what the workspace noted about a paste', async () => {
    const { id, writer } = await startAndClaim()
    const prog = 'def solve(a, b):\n    return a + b\n\nprint(solve(int(input()), int(input())))\n'
    const honest = [...'x = 1\n'].map((ch, i) => type(i + 1, i, ch))
    const res = await send(id, writer, [
      ...honest,
      // A key press that put in a whole program, and "auto" text no editor adds.
      type(7, 6, prog),
      ev({ seq: 8, ts: 8, type: 'edit', file: 'main.py', changes: [{ o: 0, r: '', t: 'import os\n' }], cause: { kind: 'auto', detail: 'indentation' } }),
      // Honest shapes: Enter with indentation, a bracket and its pair, an emoji, an input-method commit.
      ev({ seq: 9, ts: 9, type: 'edit', file: 'main.py', changes: [{ o: 0, r: '', t: '\n    ' }], cause: { kind: 'type' } }),
      ev({ seq: 10, ts: 10, type: 'edit', file: 'main.py', changes: [{ o: 0, r: '', t: '()' }], cause: { kind: 'type' } }),
      ev({ seq: 11, ts: 11, type: 'edit', file: 'main.py', changes: [{ o: 0, r: '', t: '👩‍💻' }], cause: { kind: 'type' } }),
      ev({ seq: 12, ts: 12, type: 'edit', file: 'main.py', changes: [{ o: 0, r: '', t: '日本語' }], cause: { kind: 'type.ime' } }),
      // Two outside pastes, each with the workspace's "copied from the instructions" note.
      ev({ seq: 13, ts: 13, type: 'paste', file: 'main.py', pasteId: 'p1', origin: 'external', chars: 22 }),
      ev({ seq: 14, ts: 14, type: 'edit', file: 'main.py', pasteId: 'p1', changes: [{ o: 0, r: '', t: 'Read two  ints,\nprint' }], cause: { kind: 'paste.external' } }),
      ev({ seq: 15, ts: 15, type: 'note', by: 'workspace', fact: 'instructions', ref: 14, kind: 'course-material', text: WORKSPACE_FACTS.instructions.text }),
      ev({ seq: 16, ts: 16, type: 'paste', file: 'main.py', pasteId: 'p2', origin: 'external', chars: prog.length }),
      ev({ seq: 17, ts: 17, type: 'edit', file: 'main.py', pasteId: 'p2', changes: [{ o: 0, r: '', t: 'from solutions import answer\n' }], cause: { kind: 'paste.external' } }),
      ev({ seq: 18, ts: 18, type: 'note', by: 'workspace', fact: 'instructions', ref: 17, kind: 'course-material', text: WORKSPACE_FACTS.instructions.text }),
      ev({ seq: 19, ts: 19, type: 'note', by: 'workspace', fact: 'in-files', ref: 17, kind: 'other', text: WORKSPACE_FACTS['in-files'].text }),
    ])
    expect(res.statusCode).toBe(200)
    const rec = await recordOf(id)
    expect(rec.body.shapes).toEqual({ events: 2, firstSeq: 7, seqs: [7, 8] })
    // Found: true. Not found in the instructions: unknown (the dialog shows more than the server holds).
    // Not in the files before the paste, on a record that replays: false.
    expect(rec.body.workspaceNoteChecks).toEqual([
      { seq: 15, ref: 14, fact: 'instructions', held: true },
      { seq: 18, ref: 17, fact: 'instructions', held: null },
      { seq: 19, ref: 17, fact: 'in-files', held: false },
    ])
    // Labels are not changed: the record states the fact beside them.
    expect((await rosterOf())[0].summary.unproducedShapes).toEqual({ events: 2, firstSeq: 7, seqs: [7, 8] })
    expect((await rosterOf())[0].summary.origin.typed).toBeGreaterThan(prog.replace(/\s/g, '').length)
    await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 19 } })
    const [sub] = await db.select().from(schema.codeSubmissions)
    expect((sub.summary as any).workspaceNotes).toEqual({ held: 1, notHeld: 1, unknown: 1 })
  })

  // Round 3 review: a record a browser can send (many pastes, a workspace note per paste) made GET
  // /record and the seal take seconds to minutes, quadratically. Events go straight into the table
  // here (ingest would take 800 requests for 400,000); the record and the seal read them as usual.
  for (const total of [120_000, 400_000]) {
    it(`answers /record and seals a crafted ${total.toLocaleString('en-US')}-event record within a fixed bound, without stalling the server`, async () => {
      const { id, writer } = await startAndClaim()
      const edits = Math.floor((total - 21) / 2 / 2) * 2
      const f = WORKSPACE_FACTS['in-output']
      await pool.query(`
        insert into code_events (attempt_id, seq, type, ts, data)
        select $1::uuid, g, 'run', 1000 + g, jsonb_build_object('runId', 'r' || g, 'language', 'python', 'entry', 'main.py') from generate_series(1, 20) g
        union all select $1::uuid, 21, 'edit', 1021, '{"file":"main.py","changes":[{"o":0,"r":"","t":"a"}],"cause":{"kind":"type"}}'::jsonb
        union all select $1::uuid, 21 + i, 'edit', 1021 + i, jsonb_build_object('file', 'main.py', 'changes', jsonb_build_array(jsonb_build_object('o', 0,
            'r', case when i % 2 = 1 then 'a' else 'b' end, 't', case when i % 2 = 1 then 'b' else 'a' end)), 'cause', '{"kind":"paste.external"}'::jsonb)
          from generate_series(1, $2::int) i
        union all select $1::uuid, 21 + $2::int + j, 'note', 1021 + $2::int + j, jsonb_build_object('by', 'workspace', 'fact', 'in-output', 'ref', 21 + $2::int - (j % 7), 'kind', $3::text, 'text', $4::text)
          from generate_series(1, $5::int) j`, [id, edits, f.kind, f.text, total - 21 - edits])
      await pool.query(`insert into code_runs (attempt_id, run_id, output) select $1::uuid, 'r' || g, $2::jsonb from generate_series(1, 20) g`,
        [id, JSON.stringify({ kind: 'program', status: 'ok', stdin: null, stdout: { head: 'x'.repeat(60_000), tail: '', truncated: false }, stderr: null, error: null, tests: [], files: null, detail: null })])
      await db.update(schema.codeAttempts).set({ lastSeq: total, files: { 'main.py': 'a', 'notes.txt': 'hint\n' } }).where(eq(schema.codeAttempts.id, id))
      attempts.resetLiveSummaries()

      let stall = 0
      let last = performance.now()
      const tick = setInterval(() => { const n = performance.now(); stall = Math.max(stall, n - last); last = n }, 5)
      try {
        let t0 = performance.now()
        const rec = await invoke('get', '/attempts/:id/record', { params: { id } })
        const firstView = performance.now() - t0
        // Round 4: the note checks themselves run in stretches (lib/codeAttempts.ts runInStretches).
        const checksLongest = attempts.noteCheckStats.lastLongestMs
        expect(rec.statusCode).toBe(200)
        expect(rec.body.events).toHaveLength(total)
        expect(rec.body.workspaceNoteChecks.length).toBeLessThanOrEqual(5_000)
        expect(rec.body.workspaceNoteChecksLimited).toMatchObject({ notes: total - 21 - edits, checked: expect.any(Number) })
        t0 = performance.now()
        await invoke('get', '/attempts/:id/record', { params: { id } })
        const secondView = performance.now() - t0
        const viewStall = stall
        stall = 0
        last = performance.now()
        t0 = performance.now()
        const s = await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: total } })
        const submitMs = performance.now() - t0
        expect(s.statusCode).toBe(200)
        console.log(`REVIEW3 ${total} events: GET /record ${firstView.toFixed(0)} ms (again ${secondView.toFixed(0)} ms), longest stall ${viewStall.toFixed(0)} ms, of it note checks at most ${checksLongest.toFixed(0)} ms at a time; submit ${submitMs.toFixed(0)} ms, longest stall ${stall.toFixed(0)} ms`)
        // About 10 ms here; ten times the 100 ms aim for a slow shared runner.
        expect(checksLongest).toBeLessThan(1_000)
        // Loading and sending 400,000 rows takes its time; the checks themselves must not stall the thread.
        expect(viewStall).toBeLessThan(5_000)
        expect(stall).toBeLessThan(5_000)
        const [sub] = await db.select().from(schema.codeSubmissions).where(eq(schema.codeSubmissions.attemptId, id))
        const summary = sub.summary as any
        expect(summary.noteChecks.length).toBeLessThanOrEqual(5_000)
        expect(summary.workspaceNotes.unchecked).toBeGreaterThan(0)
        // The record shows what was checked at seal; the roster leaves the per-note list out.
        const after = await invoke('get', '/attempts/:id/record', { params: { id } })
        expect(after.body.workspaceNoteChecksAsOf).toBe('seal')
        expect(after.body.workspaceNoteChecks).toHaveLength(summary.noteChecks.length)
        const roster = await invoke('get', '/assignments/:id/attempts', { params: { id: assignmentId }, user: owner })
        expect(roster.body.attempts[0].summary.noteChecks).toBeUndefined()
        expect(roster.body.attempts[0].summary.workspaceNotes.unchecked).toBeGreaterThan(0)
      } finally {
        clearInterval(tick)
      }
    }, 600_000)
  }

  it('gives /record a rate limit of its own, apart from claim and submit', () => {
    const route = code.stack.find((s: any) => s.route?.path === '/attempts/:id/record' && s.route.methods.get).route
    const claim = code.stack.find((s: any) => s.route?.path === '/attempts/:id/claim').route
    const limiters = (r: any) => r.stack.slice(0, -1).map((l: any) => l.handle).filter((h: any) => typeof h?.resetKey === 'function')
    expect(limiters(route)).toHaveLength(1)
    expect(limiters(claim)).toHaveLength(1)
    expect(limiters(route)[0]).not.toBe(limiters(claim)[0])
  })

  it('does not count as refused what the sealing page sent in the moment of its own seal, and still counts late work', async () => {
    const { id, writer } = await startAndClaim()
    await send(id, writer, [type(1, 0, 'a')])
    expect((await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 1 } })).statusCode).toBe(200)
    // The window losing focus as the Submitted screen opened, sent by the page that sealed.
    const moment: CodeEvent[] = [{ seq: 2, ts: 2, type: 'attention', state: 'blur' }, { seq: 3, ts: 3, type: 'attention', state: 'hidden' }]
    expect((await send(id, writer, moment)).statusCode).toBe(409)
    expect((await recordOf(id)).body.refused).toBeNull()
    // Another token (another tab, a forged request) is not that page.
    expect((await send(id, 'someone-else', moment)).statusCode).toBe(409)
    expect((await recordOf(id)).body.refused).toMatchObject({ events: 2 })
  })

  it('still counts work the sealing page sends after its seal, and anything sent once the moment is over', async () => {
    const { id, writer } = await startAndClaim()
    await send(id, writer, [type(1, 0, 'a')])
    await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 1 } })
    // An edit is work, whenever it comes.
    expect((await send(id, writer, [{ seq: 2, ts: 2, type: 'attention', state: 'blur' }, type(3, 1, 'b')])).statusCode).toBe(409)
    expect((await recordOf(id)).body.refused).toMatchObject({ events: 2 })
    const other = await (async () => {
      const u = (await db.insert(schema.users).values({ handle: 'quiz-cccccc', role: 'student', name: 'Cy' }).returning())[0]
      const started = await invoke('post', '/entry/:token/start', { params: { token }, user: u })
      const oid = started.body.attemptId as string
      const w = (await invoke('post', '/attempts/:id/claim', { params: { id: oid }, user: u })).body.writer as string
      await send(oid, w, [type(1, 0, 'a')], {}, u)
      await invoke('post', '/attempts/:id/submit', { params: { id: oid }, body: { writer: w, lastSeq: 1 }, user: u })
      // Sealed a minute ago by this server's clock (the seal's own moment is this server's note of it).
      codeMod.ownSealsForTests.set(oid, Date.now() - 60_000)
      expect((await send(oid, w, [{ seq: 2, ts: 2, type: 'attention', state: 'blur' }], {}, u)).statusCode).toBe(409)
      return (await invoke('get', '/attempts/:id/record', { params: { id: oid }, user: u })).body
    })()
    expect(other.refused).toMatchObject({ events: 1 })
  })

  it('says how much work the browser tried to send after the attempt was sealed, counted once', async () => {
    const { id, writer } = await startAndClaim()
    await send(id, writer, [type(1, 0, 'a')])
    await invoke('post', '/attempts/:id/submit', { params: { id }, body: { writer, lastSeq: 1 } })
    const late = [type(2, 1, 'b'), type(3, 2, 'c'), type(4, 3, 'd')]
    expect((await send(id, writer, late)).statusCode).toBe(409)
    expect((await send(id, writer, late)).statusCode).toBe(409)
    expect((await send(id, writer, [type(9, 3, 'z')])).statusCode).toBe(409)
    const rec = await recordOf(id)
    expect(rec.body.refused).toMatchObject({ events: 3, firstSeq: 2, reportedBy: 'student-browser' })
    expect(rec.body.events).toHaveLength(1)
    expect((await rosterOf())[0].refused).toMatchObject({ events: 3 })
  })

  it('seals a whole class at once without running out of database connections', async () => {
    // Many more attempts than the pool has connections (10), all submitted together as a timed test ends.
    // (Sealing that took a second connection inside its transaction hung here.)
    const all: Array<{ id: string; writer: string; user: typeof schema.users.$inferSelect }> = []
    for (let i = 0; i < 40; i++) {
      const [u] = await db.insert(schema.users).values({ handle: 'quiz-c' + i, role: 'student', name: 'C' + i }).returning()
      const s = await startAndClaim(u)
      await send(s.id, s.writer, [type(1, 0, 'a'), type(2, 1, 'b')], {}, u)
      all.push({ ...s, user: u })
    }
    // Some live summaries are cached (a roster was open), some not.
    await rosterOf()
    for (const s of all.slice(0, 7)) await send(s.id, s.writer, [type(3, 2, 'c')], {}, s.user)
    const done = await Promise.race([
      Promise.all(all.map((s, i) => invoke('post', '/attempts/:id/submit', { params: { id: s.id }, body: { writer: s.writer, lastSeq: i < 7 ? 3 : 2 }, user: s.user }))),
      new Promise<'stuck'>((r) => setTimeout(() => r('stuck'), 15_000)),
    ])
    expect(done).not.toBe('stuck')
    expect((done as any[]).map((r) => r.statusCode)).toEqual(all.map(() => 200))
    const subs = await db.select().from(schema.codeSubmissions)
    expect(subs).toHaveLength(40)
    expect(subs.map((x) => (x.summary as any).events).sort()).toEqual([...Array(33).fill(2), ...Array(7).fill(3)])
  }, 30_000)

  it('seals the attempts that have waited longest first', async () => {
    await invoke('patch', '/assignments/:id', { user: owner, params: { id: assignmentId }, body: { timeLimitMin: 1 } })
    const a = await startAndClaim(student)
    const b = await startAndClaim(stranger)
    await db.update(schema.codeAttempts).set({ deadlineAt: new Date(Date.now() - 2 * 3_600_000) }).where(eq(schema.codeAttempts.id, b.id))
    await db.update(schema.codeAttempts).set({ deadlineAt: new Date(Date.now() - 3_600_000) }).where(eq(schema.codeAttempts.id, a.id))
    attempts.SWEEP.batch = 1
    try {
      expect(await attempts.sealExpiredCodeAttempts()).toBe(1)
      const sealed = await db.select({ id: schema.codeAttempts.id }).from(schema.codeAttempts).where(isNotNull(schema.codeAttempts.submittedAt))
      expect(sealed.map((r) => r.id)).toEqual([b.id])
    } finally {
      attempts.SWEEP.batch = 50
    }
  })


  /* ───────── Course launches (LTI 1.1): launch → hand-off → attempt ───────── */
  describe('course launch', () => {
    const KEY = 'code-launch-test-key'
    const SECRET = 'code-launch-test-secret'
    const LAUNCH = 'https://tool.example/api/lti/launch'
    let launchHandler: (req: unknown, res: unknown) => Promise<void>
    let handoff: typeof import('../server/lib/codeHandoff')
    let routers: Record<string, any>
    let canvas: null | { courses: Record<string, number>; assignments: Record<number, Array<{ id: number; name: string }>> } = null

    const enc = (x: string) => encodeURIComponent(x).replace(/[!*'()]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    function signed(params: Record<string, string>, nonce: string = randomUUID()): Buffer {
      const p: Record<string, string> = {
        lti_message_type: 'basic-lti-launch-request', lti_version: 'LTI-1p0', oauth_consumer_key: KEY, oauth_nonce: nonce,
        oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_signature_method: 'HMAC-SHA1', oauth_version: '1.0',
        tool_consumer_info_product_family_code: 'canvas', ...params,
      }
      const norm = Object.keys(p).sort().map((k) => `${enc(k)}=${enc(p[k])}`).join('&')
      p.oauth_signature = createHmac('sha1', `${enc(SECRET)}&`).update(`POST&${enc(LAUNCH)}&${enc(norm)}`).digest('base64')
      return Buffer.from(new URLSearchParams(p).toString())
    }
    type Launched = { statusCode: number; location: string; body: string; headers: Record<string, string> }
    async function launch(who: { id: string; name: string; roles: string; ctx?: string }, extra: Record<string, string> = {}, nonce?: string): Promise<Launched> {
      const res: any = {
        statusCode: 200, location: '', body: '', headers: {} as Record<string, string>,
        status(n: number) { this.statusCode = n; return this },
        send(b: unknown) { this.body = String(b); return this },
        setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v },
        cookie() {},
        redirect(to: string) { this.statusCode = 302; this.location = to },
      }
      await launchHandler({
        body: signed({
          user_id: who.id, roles: who.roles, lis_person_name_full: who.name, context_id: who.ctx ?? 'ctx-A',
          resource_link_id: 'rl-code-1', custom_canvas_assignment_id: '4401', resource_link_title: 'Loops lab', ...extra,
        }, nonce),
        protocol: 'https', get: () => 'tool.example', originalUrl: '/api/lti/launch',
      }, res)
      return res
    }
    const ticketOf = (html: string) => ({
      ticket: /name="ticket" value="([^"]+)"/.exec(html)?.[1] ?? '',
      assignment: /name="assignment" value="([^"]+)"/.exec(html)?.[1] ?? '',
    })
    const userByLti = async (ltiUserId: string) => (await db.select().from(schema.users).where(eq(schema.users.ltiUserId, ltiUserId)))[0]
    async function on(router: string, method: string, path: string, opts: { body?: unknown; params?: Record<string, string>; user?: typeof schema.users.$inferSelect | null } = {}) {
      const route = routers[router].stack.find((l: any) => l.route?.path === path && l.route.methods[method]).route
      const res: any = {
        statusCode: 200, body: undefined as any, location: '', cookies: {} as Record<string, string>, cookieOptions: {} as Record<string, any>, headers: {} as Record<string, string>,
        status(n: number) { this.statusCode = n; return this },
        json(b: unknown) { this.body = b; return this },
        send(b: unknown) { this.body = b; return this },
        setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v },
        redirect(a: number | string, b?: string) { this.statusCode = typeof a === 'number' ? a : 302; this.location = typeof a === 'number' ? b : a },
        cookie(name: string, value: string, o: Record<string, unknown>) { this.cookies[name] = name === 'asu_uid' ? value.replace(/^\{|\}$/g, '') : value; this.cookieOptions[name] = o },
      }
      await route.stack.at(-1).handle({ method: method.toUpperCase(), body: opts.body ?? {}, params: opts.params ?? {}, user: opts.user ?? undefined, query: {}, headers: {}, secure: false, ip: '127.0.0.1' }, res, () => {})
      return res
    }
    const config = {
      title: 'Loops lab', language: 'python', entry: 'main.py', starter: { 'main.py': 'print(1)\n' }, published: true,
      tests: [{ name: 'shown', stdin: '', expected: '1\n' }, { name: 'secret-case', stdin: '', expected: '1\n', hidden: true }],
    }
    const teacher = { id: 'canvas-teacher-1', name: 'Tess Teacher', roles: 'Instructor' }
    const ta = { id: 'canvas-ta-1', name: 'Tom Assistant', roles: 'urn:lti:role:ims/lis/TeachingAssistant' }
    const learner = { id: 'canvas-student-1', name: 'Lin Student', roles: 'Learner' }

    /** The course's Canvas assignment, set up as a coding assignment by its instructor; returns its row. */
    async function codeRowFromCanvas(opts: { lmsOnly?: boolean } = {}) {
      const first = await launch(teacher, { custom_drafttrace_kind: 'code' })
      const id = /^\/instructor\/code\/([0-9a-f-]{36})\/setup$/.exec(first.location)?.[1]
      expect(id, first.location).toBeTruthy()
      const setup = await on('code', 'post', '/assignments/:id/setup', { params: { id: id! }, user: await userByLti(teacher.id), body: { ...config, ...(opts.lmsOnly === undefined ? {} : { lmsOnly: opts.lmsOnly }) } })
      expect(setup.statusCode, JSON.stringify(setup.body)).toBe(200)
      return setup.body.assignment as typeof schema.assignments.$inferSelect
    }

    beforeAll(async () => {
      process.env.LTI_CONSUMER_KEY = KEY
      process.env.LTI_SHARED_SECRET = SECRET
      process.env.LTI_LAUNCH_URL = LAUNCH
      // Canvas REST is a stub at a made-up host: unreachable unless a test sets `canvas`. Nothing reaches a real Canvas.
      process.env.CANVAS_BASE_URL = 'https://canvas.invalid'
      process.env.CANVAS_API_TOKEN = 'synthetic-token'
      vi.stubGlobal('fetch', async (u: string) => {
        if (!canvas) throw new Error('no network in this test')
        const url = String(u)
        const ctx = /\/courses\/lti_context_id:([^/?]+)$/.exec(url)
        if (ctx) {
          const course = canvas.courses[decodeURIComponent(ctx[1])]
          return course ? new Response(JSON.stringify({ id: course }), { status: 200 }) : new Response('{}', { status: 404 })
        }
        const list = /\/courses\/(\d+)\/assignments/.exec(url)
        if (list) {
          const rows = (canvas.assignments[Number(list[1])] ?? []).map((r) => ({ description: '<p>Canvas text</p>', due_at: null, unlock_at: null, lock_at: null, published: true, ...r }))
          return new Response(JSON.stringify(rows), { status: 200 })
        }
        return new Response('[]', { status: 200 })
      })
      const lti = (await import('../server/routes/lti')).default as any
      launchHandler = lti.stack.find((l: any) => l.route?.path === '/launch' && l.route.methods.post).route.stack.at(-1).handle
      handoff = await import('../server/lib/codeHandoff')
      routers = {
        code,
        assignments: (await import('../server/routes/assignments')).default,
        sessions: (await import('../server/routes/sessions')).default,
      }
    })
    afterAll(() => {
      vi.unstubAllGlobals()
    })
    beforeEach(async () => {
      handoff.resetTickets()
      canvas = null
      ;(await import('../server/lib/canvasSync')).clearVerifiedCourseCache()
    })

    it('a student launch hands the verified identity to a new tab, and the attempt is under the LMS name', async () => {
      const a = await codeRowFromCanvas()
      expect(a.mode).toBe('code')
      expect(a.ltiContextId).toBe('ctx-A')
      // Course launches only, unless the instructor says otherwise.
      const [c] = await db.select().from(schema.codeConfigs).where(eq(schema.codeConfigs.assignmentId, a.id))
      expect(c.settings).toEqual({ lmsOnly: true })

      const page = await launch(learner)
      expect(page.statusCode).toBe(200)
      expect(page.location).toBe('')
      // The ticket is in a POST form on the page, never in a URL; the page's script runs by nonce only.
      const { ticket, assignment } = ticketOf(page.body)
      expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(assignment).toBe(a.id)
      expect(page.body).toContain('action="/api/code/lms/redeem"')
      expect(page.body).not.toMatch(/href="[^"]*ticket/)
      expect(page.headers['content-security-policy']).toMatch(/script-src 'nonce-[^']+'/)
      expect(page.headers['content-security-policy']).toContain("form-action 'self'")
      expect(page.headers['cache-control']).toBe('no-store')
      // The launch starts nothing.
      expect(await db.select().from(schema.codeAttempts)).toHaveLength(0)

      const used = await on('code', 'post', '/lms/redeem', { body: { ticket, assignment } })
      expect(used.statusCode).toBe(303)
      expect(used.location).toBe(`/c/${a.entryToken}`)
      const lin = await userByLti(learner.id)
      expect(used.cookies.asu_uid).toBe(lin.id)
      // Issued as an LMS account's cookie is (Lax over plain http here; SameSite=None; Secure over https),
      // but for the browser session only: no Max-Age (test/codeLaunch.test.ts checks the server-side 12 h).
      expect(used.cookieOptions.asu_uid).toMatchObject({ sameSite: 'lax' })
      expect('maxAge' in used.cookieOptions.asu_uid).toBe(false)
      expect(await db.select().from(schema.codeAttempts)).toHaveLength(0)

      const entry = await on('code', 'get', '/entry/:token', { params: { token: a.entryToken! }, user: lin })
      expect(entry.body).toMatchObject({ identity: 'lms', nameEditable: false, knownName: 'Lin Student', lmsOnly: true, lmsBlocked: false, attempt: null })
      const started = await on('code', 'post', '/entry/:token/start', { params: { token: a.entryToken! }, user: lin, body: { name: 'Somebody Else' } })
      expect(started.statusCode).toBe(200)
      expect(started.body.studentName).toBe('Lin Student')
      // Unchanged rules: one attempt; the same launch again resumes it.
      const again = await on('code', 'post', '/entry/:token/start', { params: { token: a.entryToken! }, user: lin })
      expect(again.body).toMatchObject({ attemptId: started.body.attemptId, resumed: true })

      const roster = await on('code', 'get', '/assignments/:id/attempts', { params: { id: a.id }, user: await userByLti(teacher.id) })
      expect(roster.statusCode).toBe(200)
      expect(roster.body.attempts.map((r: any) => [r.studentName, r.identity, r.nameTyped])).toEqual([['Lin Student', 'lms', false]])
      expect(roster.body).toMatchObject({ canEdit: true, lmsLinked: true, config: { lmsOnly: true } })
      const record = await on('code', 'get', '/attempts/:id/record', { params: { id: started.body.attemptId }, user: await userByLti(teacher.id) })
      expect(record.body.identity).toBe('lms')
      // The student's own list shows it, as a coding assignment, with the attempt.
      const mine = await on('assignments', 'get', '/mine', { user: lin })
      expect(mine.body.assignments.map((x: any) => [x.kind, x.id, x.attempts.length])).toEqual([['code', a.id, 1]])
      expect(JSON.stringify(mine.body)).not.toContain('secret-case')
    })

    it('a ticket works once, not after its time, not for another assignment, and never twice at once', async () => {
      const a = await codeRowFromCanvas()
      const lin = async () => ticketOf((await launch(learner)).body)

      const once = await lin()
      expect((await on('code', 'post', '/lms/redeem', { body: once })).statusCode).toBe(303)
      const twice = await on('code', 'post', '/lms/redeem', { body: once })
      expect(twice.statusCode).toBe(410)
      expect(twice.cookies.asu_uid).toBeUndefined()

      // Two tabs racing with one ticket: exactly one gets in.
      const raced = await lin()
      const both = await Promise.all([on('code', 'post', '/lms/redeem', { body: raced }), on('code', 'post', '/lms/redeem', { body: raced })])
      expect(both.map((r) => r.statusCode).sort()).toEqual([303, 410])

      // Expired.
      const linUser = await userByLti(learner.id)
      const old = handoff.mintTicket(linUser.id, a.id, Date.now() - handoff.TICKET_TTL_MS - 1_000)!
      const stale = await on('code', 'post', '/lms/redeem', { body: { ticket: old.token, assignment: a.id } })
      expect(stale.statusCode).toBe(410)
      expect(stale.cookies.asu_uid).toBeUndefined()

      // Moved onto another assignment's form: refused, and used up all the same.
      const moved = await lin()
      const other = await on('code', 'post', '/lms/redeem', { body: { ticket: moved.ticket, assignment: assignmentId } })
      expect(other.statusCode).toBe(400)
      expect(other.cookies.asu_uid).toBeUndefined()
      expect((await on('code', 'post', '/lms/redeem', { body: moved })).statusCode).toBe(410)

      // A ticket that was never minted, or no ticket.
      expect((await on('code', 'post', '/lms/redeem', { body: { ticket: 'x'.repeat(43) } })).statusCode).toBe(410)
      expect((await on('code', 'post', '/lms/redeem', { body: {} })).statusCode).toBe(410)
      // A replayed launch is refused before anything (its nonce is spent).
      const nonce = randomUUID()
      expect((await launch(learner, {}, nonce)).statusCode).toBe(200)
      expect((await launch(learner, {}, nonce)).statusCode).toBe(401)
    })

    it('staff: an instructor and a TA land on the roster; a TA reads but cannot change or set up', async () => {
      const a = await codeRowFromCanvas()
      const t = await launch(teacher)
      expect(t.location).toBe(`/instructor/code/${a.id}`)
      const assistant = await launch(ta)
      expect(assistant.location).toBe(`/instructor/code/${a.id}`)
      const taUser = await userByLti(ta.id)
      const roster = await on('code', 'get', '/assignments/:id/attempts', { params: { id: a.id }, user: taUser })
      expect(roster.statusCode).toBe(200)
      expect(roster.body.canEdit).toBe(false)
      const cfg = await on('code', 'get', '/assignments/:id', { params: { id: a.id }, user: taUser })
      expect(cfg.statusCode).toBe(200)
      expect(cfg.body).toMatchObject({ canEdit: false, lmsLinked: true })
      const patch = await on('code', 'patch', '/assignments/:id', { params: { id: a.id }, user: taUser, body: { title: 'Renamed' } })
      expect([patch.statusCode, patch.body.code]).toEqual([403, 'read_only'])
      // A setup refused for a TA, on a second Canvas assignment meant for code.
      const second = await launch(teacher, { custom_drafttrace_kind: 'code', resource_link_id: 'rl-code-2', custom_canvas_assignment_id: '4402' })
      const secondId = second.location.split('/')[3]
      expect(second.location).toBe(`/instructor/code/${secondId}/setup`)
      const taSetup = await on('code', 'post', '/assignments/:id/setup', { params: { id: secondId }, user: taUser, body: config })
      expect([taSetup.statusCode, taSetup.body.code]).toEqual([403, 'read_only'])
      // Before setup, a student's launch of it says so, and starts nothing.
      const early = await launch(learner, { resource_link_id: 'rl-code-2', custom_canvas_assignment_id: '4402', custom_drafttrace_kind: 'code' })
      expect([early.statusCode, early.body]).toEqual([200, expect.stringContaining('has not set up this coding assignment yet')])
      // The instructor's own edit: course launches only can be turned off, and an edit of other settings keeps it.
      const teacherUser = await userByLti(teacher.id)
      expect((await on('code', 'patch', '/assignments/:id', { params: { id: a.id }, user: teacherUser, body: { settings: { runSeconds: 9, reflection: false } } })).body.config.settings)
        .toEqual({ runSeconds: 9, reflection: false, lmsOnly: true })
      expect((await on('code', 'patch', '/assignments/:id', { params: { id: a.id }, user: teacherUser, body: { lmsOnly: false } })).body.config.settings)
        .toEqual({ runSeconds: 9, reflection: false })
      // The instructor list shows it to both, editable for the instructor only.
      const instructorRoutes = (await import('../server/routes/instructor')).default as any
      routers.instructor = instructorRoutes
      const listFor = async (u: typeof schema.users.$inferSelect) =>
        (await on('instructor', 'get', '/assignments', { user: u })).body.assignments.filter((r: any) => r.mode === 'code').map((r: any) => [r.id, r.canEdit])
      expect(await listFor(teacherUser)).toEqual([[a.id, true]])
      expect(await listFor(taUser)).toEqual([[a.id, false]])
    })

    it('another course: no hand-off to this assignment, and the link does not let it in', async () => {
      const a = await codeRowFromCanvas()
      // A student of another course whose launch names the same link and Canvas assignment id.
      const outsider = { id: 'canvas-student-B', name: 'Out Sider', roles: 'Learner', ctx: 'ctx-B' }
      const res = await launch(outsider)
      // Bound to a row of its own (batch 2's rules), not to this coding assignment: the writing editor, as before.
      expect(res.location).toMatch(/^\/\?assignment=/)
      expect(res.location).not.toContain(a.id)
      expect(res.body).not.toContain(a.id)
      const out = await userByLti(outsider.id)
      // The shared link does not start an attempt for an LMS account of another course...
      const viaLink = await on('code', 'post', '/entry/:token/start', { params: { token: a.entryToken! }, user: out })
      expect([viaLink.statusCode, viaLink.body.code]).toEqual([403, 'lms_only'])
      expect((await on('code', 'get', '/entry/:token', { params: { token: a.entryToken! }, user: out })).body.lmsBlocked).toBe(true)
      // ...and the hand-off page for a signed-in member is not theirs to ask for.
      const open = await on('code', 'get', '/lms/open/:id', { params: { id: a.id }, user: out })
      expect(open.statusCode).toBe(404)
      // An instructor of another course cannot see the roster or set anything up.
      const otherTeacher = { id: 'canvas-teacher-B', name: 'Other Teacher', roles: 'Instructor', ctx: 'ctx-B' }
      await launch(otherTeacher)
      const ot = await userByLti(otherTeacher.id)
      expect((await on('code', 'get', '/assignments/:id/attempts', { params: { id: a.id }, user: ot })).statusCode).toBe(404)
      expect((await on('code', 'post', '/assignments/:id/setup', { params: { id: a.id }, user: ot, body: config })).statusCode).toBe(404)
      // A member of the course gets a fresh hand-off from inside the course (the student home in the frame).
      await launch(learner)
      const own = await on('code', 'get', '/lms/open/:id', { params: { id: a.id }, user: await userByLti(learner.id) })
      expect(own.statusCode).toBe(200)
      expect(ticketOf(own.body).assignment).toBe(a.id)
    })

    it('an assignment that takes course launches only refuses the shared link, but lets an earlier attempt continue', async () => {
      const a = await codeRowFromCanvas({ lmsOnly: false })
      // An LMS account of another course that used the link: an account's name, not "from this course".
      const outsider = { id: 'canvas-student-C', name: 'Cee Outsider', roles: 'Learner', ctx: 'ctx-C' }
      await launch(outsider, { resource_link_id: 'rl-elsewhere', custom_canvas_assignment_id: '7701' })
      const cee = await userByLti(outsider.id)
      expect((await on('code', 'post', '/entry/:token/start', { params: { token: a.entryToken! }, user: cee })).statusCode).toBe(200)
      // Their own attempt is theirs to reopen from the student home, through a hand-off of their own.
      const ceeHome = await on('code', 'get', '/lms/open/:id', { params: { id: a.id }, user: cee })
      expect([ceeHome.statusCode, ticketOf(ceeHome.body).assignment]).toEqual([200, a.id])
      // Before the switch: someone started from the link under a typed name.
      const early = await on('code', 'post', '/entry/:token/start', { params: { token: a.entryToken! }, user: null, body: { name: 'Early Typist' } })
      expect(early.statusCode).toBe(200)
      const typist = (await db.select().from(schema.users).where(eq(schema.users.id, early.cookies.asu_uid)))[0]
      const teacherUser = await userByLti(teacher.id)
      expect((await on('code', 'patch', '/assignments/:id', { params: { id: a.id }, user: teacherUser, body: { lmsOnly: true } })).statusCode).toBe(200)

      // Anyone else on the link: refused, and no identity is minted.
      const users = (await db.select().from(schema.users)).length
      const anon = await on('code', 'post', '/entry/:token/start', { params: { token: a.entryToken! }, user: null, body: { name: 'New Person' } })
      expect([anon.statusCode, anon.body.code]).toEqual([403, 'lms_only'])
      expect(anon.cookies.asu_uid).toBeUndefined()
      expect((await db.select().from(schema.users)).length).toBe(users)
      expect((await on('code', 'get', '/entry/:token', { params: { token: a.entryToken! }, user: null })).body).toMatchObject({ lmsOnly: true, lmsBlocked: true })
      // A typed name different from this browser's: a new person, refused.
      const other = await on('code', 'post', '/entry/:token/start', { params: { token: a.entryToken! }, user: typist, body: { name: 'Different Name' } })
      expect([other.statusCode, other.body.code]).toEqual([403, 'lms_only'])
      // The earlier attempt continues.
      const resumed = await on('code', 'post', '/entry/:token/start', { params: { token: a.entryToken! }, user: typist })
      expect(resumed.body).toMatchObject({ attemptId: early.body.attemptId, resumed: true })
      // A guest or code-sign-in account that is not staff of the course: refused.
      const [guest] = await db.insert(schema.users).values({ handle: 'guest-abc', name: 'Guest', role: 'student' }).returning()
      expect((await on('code', 'post', '/entry/:token/start', { params: { token: a.entryToken! }, user: guest, body: { name: 'G' } })).body.code).toBe('lms_only')
      expect((await on('code', 'post', '/entry/:token/start', { params: { token: a.entryToken! }, user: otherInstructor })).body.code).toBe('lms_only')
      // The roster says which is which.
      await launch(learner)
      const lin = await userByLti(learner.id)
      expect((await on('code', 'post', '/entry/:token/start', { params: { token: a.entryToken! }, user: lin })).statusCode).toBe(200)
      const roster = await on('code', 'get', '/assignments/:id/attempts', { params: { id: a.id }, user: teacherUser })
      expect(roster.body.attempts.map((r: any) => [r.studentName, r.identity]).sort()).toEqual([['Cee Outsider', 'account'], ['Early Typist', 'typed'], ['Lin Student', 'lms']])
      const typistHome = await on('code', 'get', '/lms/open/:id', { params: { id: a.id }, user: typist })
      expect([typistHome.statusCode, typistHome.location]).toEqual([303, `/c/${a.entryToken}`])
    })

    it('a coding assignment set up while Canvas could not confirm the course stays the link’s after a sync adds the Canvas row', async () => {
      // Canvas unreachable at the first launch: the instructor's link row has the context only, and becomes code.
      const a = await codeRowFromCanvas()
      expect(a.canvasAssignmentId).toBeNull()
      // Canvas answers now; another assignment's launch syncs the course, which adds a writing row for 4401.
      canvas = { courses: { 'ctx-A': 101 }, assignments: { 101: [{ id: 4401, name: 'Loops lab (Canvas)' }, { id: 4499, name: 'Other' }] } }
      await launch(learner, { resource_link_id: 'rl-other', custom_canvas_assignment_id: '4499', resource_link_title: 'Other' })
      const [synced] = await db.select().from(schema.assignments).where(eq(schema.assignments.canvasAssignmentId, 4401))
      expect(synced.id).not.toBe(a.id)
      // The coding assignment's students still get it, not the new writing row.
      const page = await launch(learner)
      expect(ticketOf(page.body).assignment).toBe(a.id)
      // (Canvas unreachable again, so this launch starts no background sync that outlives the test.)
      canvas = null
      expect((await launch(teacher)).location).toBe(`/instructor/code/${a.id}`)
    })

    it('setup: only an LMS-linked assignment nobody has written in, and writing is refused on it afterwards', async () => {
      // A standalone writing assignment cannot become one.
      const owned = await on('code', 'post', '/assignments/:id/setup', { params: { id: assignmentId }, user: owner, body: config })
      expect(owned.statusCode).toBe(409)
      const [standalone] = await db.insert(schema.assignments).values({ title: 'Essay', createdBy: owner.id }).returning()
      const refused = await on('code', 'post', '/assignments/:id/setup', { params: { id: standalone.id }, user: owner, body: config })
      expect([refused.statusCode, refused.body.code]).toEqual([409, 'not_lms'])
      expect((await on('code', 'post', '/assignments', { user: owner, body: { ...config, lmsOnly: true } })).statusCode).toBe(400)
      // A course's assignment a student already wrote in.
      const first = await launch(teacher, { resource_link_id: 'rl-essay', custom_canvas_assignment_id: '5501' })
      const essayId = first.location.split('/').pop()!
      const lin = await launch(learner, { resource_link_id: 'rl-essay', custom_canvas_assignment_id: '5501' })
      expect(lin.location).toBe(`/?assignment=${essayId}`)
      // Only opened: nothing in it. Setup can still go ahead (and removes it).
      const [opened] = await db.insert(schema.sessions).values({ userId: (await userByLti(learner.id)).id, assignmentId: essayId }).returning()
      expect((await on('code', 'get', '/assignments/:id/setup', { params: { id: essayId }, user: await userByLti(teacher.id) })).body.convertible).toBe(true)
      // Submitted work: it stays a writing assignment.
      await db.update(schema.sessions).set({ submittedAt: new Date() }).where(eq(schema.sessions.id, opened.id))
      // The marker on a launch does not take it from its writers either.
      const marked = await launch(learner, { resource_link_id: 'rl-essay', custom_canvas_assignment_id: '5501', custom_drafttrace_kind: 'code' })
      expect(marked.location).toBe(`/?assignment=${essayId}`)
      const info = await on('code', 'get', '/assignments/:id/setup', { params: { id: essayId }, user: await userByLti(teacher.id) })
      expect(info.body).toMatchObject({ isCode: false, canEdit: true, convertible: false })
      const blocked = await on('code', 'post', '/assignments/:id/setup', { params: { id: essayId }, user: await userByLti(teacher.id), body: config })
      expect([blocked.statusCode, blocked.body.code]).toEqual([409, 'has_sessions'])
      // A second Canvas assignment a student only opened before setup, and closed a while ago: set up; the empty session is kept, unchanged.
      const lab = await launch(teacher, { resource_link_id: 'rl-lab', custom_canvas_assignment_id: '5502' })
      const labId = lab.location.split('/').pop()!
      await launch(learner, { resource_link_id: 'rl-lab', custom_canvas_assignment_id: '5502' })
      const [blank] = await db.insert(schema.sessions).values({ userId: (await userByLti(learner.id)).id, assignmentId: labId, lastSeenAt: new Date(Date.now() - 16 * 60_000) }).returning()
      expect((await on('code', 'post', '/assignments/:id/setup', { params: { id: labId }, user: await userByLti(teacher.id), body: config })).statusCode).toBe(200)
      expect(await db.select().from(schema.sessions).where(eq(schema.sessions.assignmentId, labId))).toEqual([blank])
      // Nothing more is written to it: every writing route that adds to a session refuses it.
      const linUser = await userByLti(learner.id)
      const p = { id: blank.id }
      for (const [method, path, body] of [
        ['patch', '/:id', { title: 'Late title' }],
        ['post', '/:id/events', { events: [{ ts: Date.now(), source: 'input', delta: 1, steps: [{ stepType: 'replace' }], clientSeq: 1 }] }],
        ['post', '/:id/snapshots', { ts: Date.now(), content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }] } }],
        ['post', '/:id/sources', { sourceType: 'url', url: 'https://example.org', usage: 'quoted' }],
        ['post', '/:id/submit', { content: { type: 'doc', content: [{ type: 'paragraph' }] }, plainText: '' }],
      ] as const) {
        const r = await on('sessions', method, path, { params: p, user: linUser, body })
        expect([r.statusCode, r.body.code], `${method} ${path}`).toEqual([403, 'code_assignment'])
      }
      // Ask AI: setup turns it off on a coding assignment, so a question is refused.
      const { appendChatMessage } = await import('../server/routes/chat')
      expect((await appendChatMessage(blank.id, linUser.id, 'user', 'a question')).status).toBe('ai_disabled')
      const [still] = await db.select().from(schema.sessions).where(eq(schema.sessions.id, blank.id))
      expect(still).toEqual(blank)
      for (const t of ['events', 'snapshots', 'sources', 'submissions', 'chat_messages']) {
        expect((await pool.query(`select count(*)::int n from ${t} where session_id = $1`, [blank.id])).rows[0].n, t).toBe(0)
      }
      // Course-launch flag: a boolean or nothing.
      expect((await on('code', 'patch', '/assignments/:id', { params: { id: labId }, user: await userByLti(teacher.id), body: { lmsOnly: 'false' } })).statusCode).toBe(400)
      // The writing instructor route cannot turn a coding assignment into another kind or change its time limit.
      const instructorRoutes = (await import('../server/routes/instructor')).default as any
      routers.instructor = instructorRoutes
      const flip = await on('instructor', 'patch', '/assignments/:id', { params: { id: labId }, user: await userByLti(teacher.id), body: { timeLimitMin: 5 } })
      expect([flip.statusCode, flip.body.code]).toEqual([409, 'code_assignment'])
      // Once it is a coding assignment, the writing routes refuse it.
      const a = await codeRowFromCanvas()
      const writing = await on('sessions', 'post', '/assignment/:assignmentId', { params: { assignmentId: a.id }, user: await userByLti(learner.id) })
      expect([writing.statusCode, writing.body.code]).toEqual([403, 'code_assignment'])
      const writing2 = await on('sessions', 'post', '/', { body: { assignmentId: a.id }, user: await userByLti(learner.id) })
      expect([writing2.statusCode, writing2.body.code]).toEqual([403, 'code_assignment'])
    })
  })

})

/**
 * Coding attempts: the data-notice stamp at /start, and staff deletion of one
 * attempt or a whole assignment (server/lib/dataDeletion.ts,
 * server/routes/dataControls.ts), with what a workspace still open on a
 * deleted attempt is told (routes/code.ts, 410 `deleted`), with the server's
 * coding-deletion setting on (CODE_DELETION_ENABLED=1) and off (the default).
 * Against a DISPOSABLE local PostgreSQL database of its own
 * (drafttrace_code_data_test_<pid>, created beside DRAFTTRACE_CODE_TEST_URL's
 * drafttrace_code_test and dropped at the end, or named directly by
 * DRAFTTRACE_CODE_DATA_TEST_URL), so it never resets the schema another suite
 * or another run uses. It never loads dotenv.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { eq } from 'drizzle-orm'
import * as schema from '../server/db/schema'
import { codeNoticeVersion } from '../src/lib/code/dataNotice'
import type { CodeEvent } from '../src/lib/code/protocol'
import { isOwnTestDatabase, ownTestDatabase, type OwnTestDb } from './helpers/ownTestDb'

const ownUrl = process.env.DRAFTTRACE_CODE_DATA_TEST_URL
const sharedUrl = process.env.DRAFTTRACE_CODE_TEST_URL
const DB_NAME = 'drafttrace_code_data_test'
const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]']
/** The notice version a page shows with deletion on, as most of this suite runs. */
const CODE_NOTICE_VERSION = codeNoticeVersion(true)

type User = typeof schema.users.$inferSelect
type Res = { statusCode: number; body: any }

describe.skipIf(!ownUrl && !sharedUrl)('coding data notice and deletion / real PostgreSQL', () => {
  let pool: pg.Pool
  let db: ReturnType<typeof drizzle<typeof schema>>
  let code: any
  let controls: any
  let attempts: typeof import('../server/lib/codeAttempts')
  let codeRoutes: typeof import('../server/routes/code')
  let owner: User
  let assignment: typeof schema.assignments.$inferSelect
  let own: OwnTestDb | null = null
  const deletionWas = process.env.CODE_DELETION_ENABLED

  const q = async (text: string, args: unknown[] = []) => (await pool.query(text, args)).rows
  const n = async (table: string, where = 'true', args: unknown[] = []) => (await q(`select count(*)::int n from ${table} where ${where}`, args))[0].n

  function fakeRes(): Res & Record<string, any> {
    return {
      statusCode: 200, body: undefined,
      status(c: number) { this.statusCode = c; return this },
      json(b: unknown) { this.body = b; return this },
      send(b: unknown) { this.body = b; return this },
      setHeader() {}, cookie() {}, clearCookie() {},
    }
  }
  const fakeReq = (opts: { body?: unknown; params?: Record<string, string>; user?: User | null }) => ({
    method: 'POST', body: opts.body ?? {}, params: opts.params ?? {}, user: opts.user ?? undefined, query: {},
    headers: {}, secure: false, ip: '127.0.0.1', protocol: 'http', get: () => undefined,
  })
  const routeOf = (router: any, method: string, path: string) =>
    router.stack.find((l: any) => l.route?.path === path && l.route.methods[method]).route
  /** The route's own handler (as the other suites call it). */
  async function on(router: any, method: string, path: string, opts: { body?: unknown; params?: Record<string, string>; user?: User | null } = {}): Promise<Res> {
    const res = fakeRes()
    await routeOf(router, method, path).stack.at(-1).handle(fakeReq(opts), res, () => {})
    return res
  }
  /** The route's first layer only (its sign-in check), for a caller whose identity is gone. */
  async function firstLayer(router: any, method: string, path: string, opts: { params?: Record<string, string> }): Promise<Res & { passed: boolean }> {
    const res = fakeRes() as Res & { passed: boolean }
    res.passed = false
    await routeOf(router, method, path).stack[0].handle(fakeReq({ ...opts, user: null }), res, () => { res.passed = true })
    return res
  }

  const config = { title: 'Loops lab', language: 'python', entry: 'main.py', starter: { 'main.py': 'print(1)\n' }, published: true, tests: [{ name: 'shown', stdin: '', expected: '1\n' }] }
  const edit = (seq: number, t = 'x'): CodeEvent => ({ seq, ts: Date.now(), type: 'edit', file: 'main.py', changes: [{ o: 0, r: '', t }], cause: { kind: 'type' } })

  async function user(handle: string, extra: Partial<typeof schema.users.$inferInsert> = {}): Promise<User> {
    return (await db.insert(schema.users).values({ handle, name: 'Ada Example', role: 'student', ...extra }).returning())[0]
  }
  /** A student starts (the entry page's request, showing the notice for the server's current state), claims, records one edit and one run. */
  async function started(a: typeof assignment, who: User | null, name = 'Ada Example', noticeVersion: unknown = codeNoticeVersion(process.env.CODE_DELETION_ENABLED === '1')) {
    // 'omit': a request that says nothing about the notice (an older page, a script).
    const start = await on(code, 'post', '/entry/:token/start', { params: { token: a.entryToken! }, user: who, body: noticeVersion === 'omit' ? { name } : { name, noticeVersion } })
    expect(start.statusCode, JSON.stringify(start.body)).toBe(200)
    const id = start.body.attemptId as string
    const [row] = await q('select user_id from code_attempts where id = $1', [id])
    const [me] = await db.select().from(schema.users).where(eq(schema.users.id, row.user_id))
    const claim = await on(code, 'post', '/attempts/:id/claim', { params: { id }, user: me, body: {} })
    expect(claim.statusCode).toBe(200)
    const writer = claim.body.writer as string
    const runId = 'r1'
    const events = await on(code, 'post', '/attempts/:id/events', { params: { id }, user: me, body: { writer, events: [
      edit(1),
      { seq: 2, ts: Date.now(), type: 'run', runId, language: 'python', entry: 'main.py' },
      { seq: 3, ts: Date.now(), type: 'run.end', runId, status: 'ok', ms: 5 },
    ], runs: [{ runId, output: { stdout: { head: 'x1\n', tail: '', truncated: false }, tests: [] } }] } })
    expect(events.statusCode, JSON.stringify(events.body)).toBe(200)
    return { id, me, writer }
  }
  const idle = (id: string, minutes = 16) =>
    q(`update code_attempts set last_seen_at = now() - make_interval(mins => $2::int), open_seen_at = case when open_seen_at is null then null else now() - make_interval(mins => $2::int) end where id = $1`, [id, minutes])
  async function sealed(a: typeof assignment, who: User | null, name?: string) {
    const s = await started(a, who, name)
    const sub = await on(code, 'post', '/attempts/:id/submit', { params: { id: s.id }, user: s.me, body: { writer: s.writer, lastSeq: 3 } })
    expect(sub.statusCode, JSON.stringify(sub.body)).toBe(200)
    return s
  }
  const del = (id: string, by: User) => on(controls, 'delete', '/code-attempts/:id', { params: { id }, user: by })
  const delAll = (id: string, by: User) => on(controls, 'delete', '/assignments/:id/data', { params: { id }, user: by })

  beforeAll(async () => {
    own = ownUrl ? null : await ownTestDatabase(sharedUrl!, DB_NAME)
    const url = ownUrl ?? own!.url
    const target = new URL(url)
    if (!LOOPBACK.includes(target.hostname) || !(target.pathname === `/${DB_NAME}` || isOwnTestDatabase(url, DB_NAME))) throw new Error('Only the disposable loopback code-data test database is permitted')
    pool = new pg.Pool({ connectionString: url, max: 10 })
    await pool.query('drop schema public cascade; create schema public')
    for (const file of (await readdir('drizzle')).filter((f) => f.endsWith('.sql')).sort()) await pool.query(await readFile(`drizzle/${file}`, 'utf8'))
    db = drizzle(pool, { schema })
    vi.doMock('../server/db/client', () => ({ db, schema, pool }))
    vi.doMock('../server/lib/heavy', () => ({ runHeavy: vi.fn() }))
    codeRoutes = await import('../server/routes/code')
    code = codeRoutes.default
    controls = (await import('../server/routes/dataControls')).default
    attempts = await import('../server/lib/codeAttempts')
  }, 60_000)
  beforeEach(async () => {
    // Most of this suite is the deletion as built: the setting on. 'with coding-data deletion off' turns it off.
    process.env.CODE_DELETION_ENABLED = '1'
    await pool.query('truncate users, assignments, sessions, events, snapshots, submissions, code_configs, code_attempts, code_events, code_runs, code_submissions, course_memberships, data_deletions cascade')
    codeRoutes.resetIdentityMints()
    attempts.resetLiveSummaries()
    owner = await user('instr_owner', { role: 'instructor', name: 'Owner' })
    const r = await on(code, 'post', '/assignments', { user: owner, body: config })
    expect(r.statusCode).toBe(200)
    assignment = r.body.assignment
  })
  afterAll(async () => {
    if (deletionWas === undefined) delete process.env.CODE_DELETION_ENABLED
    else process.env.CODE_DELETION_ENABLED = deletionWas
    await pool?.end()
    await own?.drop()
  })

  describe('the notice stamp at /start', () => {
    it('the entry page with the current notice is recorded as acknowledged; the writing notice is untouched', async () => {
      const { id, me } = await started(assignment, null)
      expect(await q('select notice_version, notice_mode from code_attempts where id = $1', [id])).toEqual([{ notice_version: CODE_NOTICE_VERSION, notice_mode: 'acknowledged' }])
      expect((await q('select notice_version_acked from users where id = $1', [me.id]))[0].notice_version_acked).toBeNull()
      const rec = await on(code, 'get', '/attempts/:id/record', { params: { id }, user: owner })
      expect(rec.body.notice).toEqual({ version: CODE_NOTICE_VERSION, mode: 'acknowledged' })
      expect(rec.body.canDelete).toBe(true)
      const own = await on(code, 'get', '/attempts/:id/record', { params: { id }, user: me })
      expect(own.body.canDelete).toBe(false)
    })
    it('a request without the version is recorded as not recorded, and never refused', async () => {
      const { id } = await started(assignment, null, 'Bo Example', 'omit')
      expect(await q('select notice_version, notice_mode from code_attempts where id = $1', [id])).toEqual([{ notice_version: CODE_NOTICE_VERSION, notice_mode: 'not_recorded' }])
    })
    it('a resume keeps the stamp the attempt began with', async () => {
      const { id, me } = await started(assignment, null, 'Cy Example', 'omit')
      const again = await on(code, 'post', '/entry/:token/start', { params: { token: assignment.entryToken! }, user: me, body: { name: '', noticeVersion: CODE_NOTICE_VERSION } })
      expect(again.body).toMatchObject({ attemptId: id, resumed: true })
      expect((await q('select notice_mode from code_attempts where id = $1', [id]))[0].notice_mode).toBe('not_recorded')
    })
    it('a page showing another version starts nothing and mints no identity', async () => {
      const users = await n('users')
      const r = await on(code, 'post', '/entry/:token/start', { params: { token: assignment.entryToken! }, body: { name: 'Di Example', noticeVersion: CODE_NOTICE_VERSION + 1 } })
      expect(r.statusCode).toBe(409)
      expect(r.body.code).toBe('notice_outdated')
      expect(await n('code_attempts')).toBe(0)
      expect(await n('users')).toBe(users)
    })
    it('attempts from before the column have no stamp, and the record says so', async () => {
      const { id } = await started(assignment, null)
      await q('update code_attempts set notice_version = null, notice_mode = null where id = $1', [id])
      expect((await on(code, 'get', '/attempts/:id/record', { params: { id }, user: owner })).body.notice).toEqual({ version: null, mode: null })
    })
  })

  describe('deleting one coding attempt', () => {
    it('removes the attempt with its events, runs and submission, the emptied typed-name identity, and audits ids only', async () => {
      const keep = await sealed(assignment, null, 'Keeps Example')
      const gone = await sealed(assignment, null, 'Goes Example')
      expect(await n('code_events', 'attempt_id = $1', [gone.id])).toBe(3)
      expect(await n('code_runs', 'attempt_id = $1', [gone.id])).toBe(1)
      expect(await n('code_submissions', 'attempt_id = $1', [gone.id])).toBe(1)
      const r = await del(gone.id, owner)
      expect(r.statusCode, JSON.stringify(r.body)).toBe(200)
      expect(r.body).toEqual({ ok: true, sessions: 0, attempts: 1, users: 1 })
      for (const t of ['code_attempts', 'code_events', 'code_runs', 'code_submissions']) {
        expect(await n(t, `${t === 'code_attempts' ? 'id' : 'attempt_id'} = $1`, [gone.id]), t).toBe(0)
      }
      expect(await n('users', 'id = $1', [gone.me.id])).toBe(0)
      // Everyone else's stays.
      expect(await n('code_attempts', 'id = $1', [keep.id])).toBe(1)
      expect(await n('code_events', 'attempt_id = $1', [keep.id])).toBe(3)
      expect(await n('users', 'id = $1', [keep.me.id])).toBe(1)
      expect(await n('assignments', 'id = $1', [assignment.id])).toBe(1)
      expect(await n('code_configs', 'assignment_id = $1', [assignment.id])).toBe(1)
      const audit = await q('select * from data_deletions')
      expect(audit).toHaveLength(1)
      expect(audit[0]).toMatchObject({ actor_id: owner.id, scope: 'code_attempt', assignment_id: assignment.id, session_ids: [gone.id], sessions: 1, users: 1 })
      expect(JSON.stringify(audit[0])).not.toMatch(/Goes Example|x1/)
    })

    it('a workspace still open on it is told 410 deleted on every route, even with its identity gone, and nothing comes back', async () => {
      const s = await sealed(assignment, null)
      expect((await del(s.id, owner)).statusCode).toBe(200)
      // The identity went with its only attempt: the cookie now resolves to nobody, which would be a 401 retried for ever.
      for (const [method, path] of [['get', '/attempts/:id'], ['post', '/attempts/:id/claim'], ['post', '/attempts/:id/events'], ['post', '/attempts/:id/open'], ['post', '/attempts/:id/submit'], ['get', '/attempts/:id/record']] as const) {
        const r = await firstLayer(code, method, path, { params: { id: s.id } })
        expect(r.passed, path).toBe(false)
        expect(r.statusCode, path).toBe(410)
        expect(r.body.code, path).toBe('deleted')
      }
      // Still signed in (an account keeps its identity): the handlers say the same.
      const acct = await user('quiz-still-here')
      for (const [method, path, body] of [['get', '/attempts/:id', {}], ['post', '/attempts/:id/claim', {}], ['post', '/attempts/:id/events', { writer: s.writer, events: [edit(4)] }], ['post', '/attempts/:id/open', { writer: s.writer }], ['post', '/attempts/:id/submit', { writer: s.writer, lastSeq: 3 }], ['get', '/attempts/:id/record', {}]] as const) {
        const r = await on(code, method, path, { params: { id: s.id }, user: acct, body })
        expect(r.statusCode, path).toBe(410)
      }
      expect(await n('code_attempts')).toBe(0)
      expect(await n('code_events')).toBe(0)
      // An id that never existed is still a plain 404 / 401.
      const never = randomUUID()
      expect((await firstLayer(code, 'post', '/attempts/:id/events', { params: { id: never } })).statusCode).toBe(401)
      expect((await on(code, 'get', '/attempts/:id/record', { params: { id: never }, user: acct })).statusCode).toBe(404)
      // Starting again from the link is a new, empty attempt from the starter files.
      const again = await on(code, 'post', '/entry/:token/start', { params: { token: assignment.entryToken! }, body: { name: 'Ada Example', noticeVersion: CODE_NOTICE_VERSION } })
      expect(again.statusCode).toBe(200)
      expect(again.body.attemptId).not.toBe(s.id)
      const fresh = (await q('select files, last_seq::int from code_attempts where id = $1', [again.body.attemptId]))[0]
    expect(fresh).toEqual({ files: config.starter, last_seq: 0 })
    })

    it('an attempt in progress is protected like a writing one: recently active, open in a workspace, or with time left', async () => {
      const s = await started(assignment, null)
      expect((await del(s.id, owner)).body).toMatchObject({ code: 'session_active', blocked: 1 })
      await idle(s.id)
      // The open workspace's heartbeat alone keeps it, with nothing typed for 16 minutes.
      const beat = await on(code, 'post', '/attempts/:id/open', { params: { id: s.id }, user: s.me, body: { writer: s.writer } })
      expect(beat.body).toEqual({ ok: true })
      const blocked = await del(s.id, owner)
      expect(blocked.statusCode).toBe(409)
      expect(blocked.body.code).toBe('session_active')
      // The heartbeat changes nothing the roster shows as activity.
      const [row] = await q('select last_seen_at < now() - interval \'15 minutes\' as old, last_seq::int from code_attempts where id = $1', [s.id])
      expect(row).toEqual({ old: true, last_seq: 3 })
      await idle(s.id)
      expect((await del(s.id, owner)).statusCode).toBe(200)
      expect(await q('select scope from data_deletions')).toEqual([{ scope: 'code_attempt' }])

      // A timed attempt is blocked until its deadline and the grace have passed, however idle.
      const timed = (await on(code, 'post', '/assignments', { user: owner, body: { ...config, timeLimitMin: 30 } })).body.assignment
      const t = await started(timed, null, 'Ti Example')
      await idle(t.id, 60)
      expect((await del(t.id, owner)).body.code).toBe('session_active')
      expect(await n('code_attempts', 'id = $1', [t.id])).toBe(1)
    })

    it('the heartbeat is the writer’s own and only while the attempt can still take work', async () => {
      const s = await started(assignment, null)
      expect((await on(code, 'post', '/attempts/:id/open', { params: { id: s.id }, user: s.me, body: { writer: 'someone-else' } })).body.code).toBe('writer_superseded')
      const other = await user('quiz-other')
      expect((await on(code, 'post', '/attempts/:id/open', { params: { id: s.id }, user: other, body: { writer: s.writer } })).statusCode).toBe(404)
      expect(await q('select open_seen_at from code_attempts where id = $1', [s.id])).toEqual([{ open_seen_at: null }])
      await on(code, 'post', '/attempts/:id/submit', { params: { id: s.id }, user: s.me, body: { writer: s.writer, lastSeq: 3 } })
      expect((await on(code, 'post', '/attempts/:id/open', { params: { id: s.id }, user: s.me, body: { writer: s.writer } })).body.code).toBe('sealed')
    })

    it('only write access deletes: another instructor and a course TA are refused, and the record hides the control from the TA', async () => {
      const lms = await codeAssignmentLms()
      const s = await sealed(lms, null)
      const stranger = await user('instr_stranger', { role: 'instructor' })
      expect((await del(s.id, stranger)).body.code).toBe('not_your_assignment')
      const ta = await user('lti_ta', { role: 'instructor', ltiUserId: 'canvas-ta' })
      await db.insert(schema.courseMemberships).values({ userId: ta.id, contextId: 'ctx-A', role: 'ta' })
      expect((await on(code, 'get', '/attempts/:id/record', { params: { id: s.id }, user: ta })).body.canDelete).toBe(false)
      const r = await del(s.id, ta)
      expect(r.statusCode).toBe(403)
      expect(r.body.code).toBe('read_only')
      expect((await delAll(lms.id, ta)).body.code).toBe('read_only')
      expect(await n('code_attempts')).toBe(1)
      const teacher = await user('lti_teacher', { role: 'instructor', ltiUserId: 'canvas-teacher' })
      await db.insert(schema.courseMemberships).values({ userId: teacher.id, contextId: 'ctx-A', role: 'instructor' })
      expect((await on(code, 'get', '/attempts/:id/record', { params: { id: s.id }, user: teacher })).body.canDelete).toBe(true)
      expect((await del(s.id, teacher)).statusCode).toBe(200)
    })

    it('every in-memory note about the attempt goes with it', async () => {
      const s = await started(assignment, null)
      await idle(s.id)
      // The roster works out a live summary of an attempt in progress and keeps it.
      const roster = await on(code, 'get', '/assignments/:id/attempts', { params: { id: assignment.id }, user: owner })
      expect(roster.statusCode).toBe(200)
      expect(attempts.heldAbout(s.id)).toContain('live')
      const sealedOne = await sealed(assignment, null, 'Se Example')
      expect(codeRoutes.ownSealsForTests.has(sealedOne.id)).toBe(true)
      expect((await del(s.id, owner)).statusCode).toBe(200)
      expect((await del(sealedOne.id, owner)).statusCode).toBe(200)
      expect(attempts.heldAbout(s.id)).toEqual([])
      expect(attempts.heldAbout(sealedOne.id)).toEqual([])
      expect(codeRoutes.ownSealsForTests.has(sealedOne.id)).toBe(false)
      // A roster asked again holds nothing about either.
      await on(code, 'get', '/assignments/:id/attempts', { params: { id: assignment.id }, user: owner })
      expect(attempts.heldAbout(s.id)).toEqual([])
    })
  })

  describe('after the delete, nothing comes back into memory', () => {
    it('a roster or record request that read the attempt before the delete stores nothing about it when it finishes', async () => {
      // Found by the challenger review: such a request used to put late arrivals and note checks back.
      const s = await started(assignment, null)
      await idle(s.id, 20)
      const [stale] = await db.select().from(schema.codeAttempts).where(eq(schema.codeAttempts.id, s.id))
      const events = await attempts.loadEvents(db, s.id)
      expect((await del(s.id, owner)).statusCode).toBe(200)
      await attempts.liveSummaries([{ id: s.id, lastSeq: stale.lastSeq, deadlineAt: stale.deadlineAt }], { lockAt: new Date(Date.now() - 60_000), tests: [] })
      await attempts.workspaceNoteChecks({ id: s.id, starter: stale.starter }, events, [], { title: 'T', instructions: null, tests: [] })
      expect(attempts.heldAbout(s.id)).toEqual([])
    })
    it('the "was it deleted" lookup can use an index on the audit rows', async () => {
      await q('set enable_seqscan = off')
      try {
        const plan = (await q(`explain select 1 from data_deletions where scope in ('code_attempt','code_assignment') and session_ids @> '["00000000-0000-0000-0000-000000000000"]'::jsonb limit 1`)).map((r) => r['QUERY PLAN']).join('\n')
        expect(plan).toMatch(/data_deletions_session_ids_idx/)
      } finally {
        await q('set enable_seqscan = on')
      }
    })
  })

  describe('deleting a whole coding assignment', () => {
    it('removes every attempt, keeps named accounts and their course memberships, the assignment and its setup', async () => {
      const lms = await codeAssignmentLms()
      const lin = await user('lti_lin', { ltiUserId: 'canvas-lin', name: 'Lin Student' })
      await db.insert(schema.courseMemberships).values({ userId: lin.id, contextId: 'ctx-A', role: 'student' })
      const a1 = await sealed(lms, null, 'Typed One')
      const a2 = await sealed(lms, lin)
      // A typed-name identity with an attempt elsewhere keeps its row.
      const elsewhere = await sealed(assignment, a1.me, 'Typed One')
      const r = await delAll(lms.id, owner)
      expect(r.statusCode, JSON.stringify(r.body)).toBe(200)
      expect(r.body).toEqual({ ok: true, sessions: 0, attempts: 2, users: 0 })
      expect(await n('code_attempts', 'assignment_id = $1', [lms.id])).toBe(0)
      expect(await n('code_attempts', 'id = $1', [elsewhere.id])).toBe(1)
      expect(await n('users', 'id = $1', [a1.me.id])).toBe(1)
      expect(await n('users', 'id = $1', [lin.id])).toBe(1)
      expect(await n('course_memberships', 'user_id = $1', [lin.id])).toBe(1)
      expect(await n('assignments', 'id = $1', [lms.id])).toBe(1)
      expect(await n('code_configs', 'assignment_id = $1', [lms.id])).toBe(1)
      const audit = await q('select scope, session_ids, sessions from data_deletions')
      expect(audit).toHaveLength(1)
      expect(audit[0].scope).toBe('code_assignment')
      expect([...audit[0].session_ids].sort()).toEqual([a1.id, a2.id].sort())
      // Both deleted attempts answer 410 to their workspace.
      expect((await on(code, 'post', '/attempts/:id/claim', { params: { id: a2.id }, user: lin, body: {} })).statusCode).toBe(410)
    })

    it('refuses the WHOLE assignment while anyone may still be working, and deletes nothing', async () => {
      await sealed(assignment, null, 'Done Example')
      await started(assignment, null, 'Busy Example')
      const r = await delAll(assignment.id, owner)
      expect(r.statusCode).toBe(409)
      expect(r.body).toMatchObject({ code: 'session_active', blocked: 1 })
      expect(await n('code_attempts')).toBe(2)
      expect(await n('data_deletions')).toBe(0)
    })
  })

  describe('with coding-data deletion off (the default)', () => {
    beforeEach(() => { delete process.env.CODE_DELETION_ENABLED })
    const KEPT = codeNoticeVersion(false)

    it('the pages are told: the entry page, the record and the settings all say deletion is off, and no one may delete', async () => {
      const entry = await on(code, 'get', '/entry/:token', { params: { token: assignment.entryToken! } })
      expect(entry.body.dataDeletion).toBe(false)
      expect((await on(code, 'get', '/settings')).body).toEqual({ dataDeletion: false })
      const { id, me } = await started(assignment, null, 'Ada Example', KEPT)
      const rec = await on(code, 'get', '/attempts/:id/record', { params: { id }, user: owner })
      expect(rec.body).toMatchObject({ dataDeletion: false, canDelete: false, notice: { version: KEPT, mode: 'acknowledged' } })
      expect((await on(code, 'get', '/attempts/:id/record', { params: { id }, user: me })).body.dataDeletion).toBe(false)
      process.env.CODE_DELETION_ENABLED = '1'
      expect((await on(code, 'get', '/entry/:token', { params: { token: assignment.entryToken! } })).body.dataDeletion).toBe(true)
      expect((await on(code, 'get', '/settings')).body).toEqual({ dataDeletion: true })
    })

    it('/start takes the kept text\'s version, and a page that showed the deletion text is sent back to reload', async () => {
      const users = await n('users')
      const r = await on(code, 'post', '/entry/:token/start', { params: { token: assignment.entryToken! }, body: { name: 'Di Example', noticeVersion: CODE_NOTICE_VERSION } })
      expect(r.statusCode).toBe(409)
      expect(r.body.code).toBe('notice_outdated')
      expect(await n('code_attempts')).toBe(0)
      expect(await n('users')).toBe(users)
      const { id } = await started(assignment, null, 'Di Example', KEPT)
      expect(await q('select notice_version, notice_mode from code_attempts where id = $1', [id])).toEqual([{ notice_version: KEPT, notice_mode: 'acknowledged' }])
      // And the other way: the setting turned on while a page showing the kept text was open.
      process.env.CODE_DELETION_ENABLED = '1'
      const back = await on(code, 'post', '/entry/:token/start', { params: { token: assignment.entryToken! }, body: { name: 'Ed Example', noticeVersion: KEPT } })
      expect(back.statusCode).toBe(409)
      expect(back.body.code).toBe('notice_outdated')
    })

    it('deleting one coding attempt is refused and deletes nothing', async () => {
      const s = await sealed(assignment, null, 'Kept Example')
      const r = await del(s.id, owner)
      expect(r.statusCode).toBe(409)
      expect(r.body.code).toBe('code_deletion_off')
      expect(await n('code_attempts', 'id = $1', [s.id])).toBe(1)
      expect(await n('code_events', 'attempt_id = $1', [s.id])).toBe(3)
      expect(await n('data_deletions')).toBe(0)
      // The workspace still opens its record.
      expect((await on(code, 'get', '/attempts/:id/record', { params: { id: s.id }, user: s.me })).statusCode).toBe(200)
    })

    it('an assignment-wide delete with coding attempts is refused whole, writing data included', async () => {
      const s = await sealed(assignment, null, 'Kept Example')
      // A writing session on the same assignment (a course assignment set up for code after a writing start).
      const writer = await user('writer_one')
      await q(`insert into sessions (user_id, assignment_id, submitted_at, last_seen_at) values ($1, $2, now() - interval '2 hours', now() - interval '2 hours')`, [writer.id, assignment.id])
      const r = await delAll(assignment.id, owner)
      expect(r.statusCode).toBe(409)
      expect(r.body.code).toBe('code_deletion_off')
      expect(await n('code_attempts', 'id = $1', [s.id])).toBe(1)
      expect(await n('sessions', 'assignment_id = $1', [assignment.id])).toBe(1)
      expect(await n('data_deletions')).toBe(0)
    })

    it('an assignment with no coding attempt is deleted as before (writing data only)', async () => {
      const writer = await user('writer_two')
      await q(`insert into sessions (user_id, assignment_id, submitted_at, last_seen_at) values ($1, $2, now() - interval '2 hours', now() - interval '2 hours')`, [writer.id, assignment.id])
      const r = await delAll(assignment.id, owner)
      expect(r.statusCode, JSON.stringify(r.body)).toBe(200)
      expect(r.body).toMatchObject({ ok: true, sessions: 1, attempts: 0 })
    })
  })

  /** A coding assignment of course ctx-A (LMS-linked), owned by that course, not by `owner`. */
  async function codeAssignmentLms() {
    const r = await on(code, 'post', '/assignments', { user: owner, body: config })
    await q("update assignments set lti_context_id = 'ctx-A', lti_resource_link_id = 'rl-1' where id = $1", [r.body.assignment.id])
    // The admin of a standalone install is not involved: the course's instructors decide.
    return (await q('select * from assignments where id = $1', [r.body.assignment.id])).map((x) => ({ ...x, entryToken: x.entry_token, id: x.id }))[0]
  }
})

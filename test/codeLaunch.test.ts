/**
 * Canvas launch of coding assignments, against a DISPOSABLE local PostgreSQL
 * database of its own (drafttrace_code_launch_test, created beside
 * DRAFTTRACE_CODE_TEST_URL's drafttrace_code_test, or named directly by
 * DRAFTTRACE_CODE_LAUNCH_TEST_URL), so it never resets the schema under
 * test/codeServer.test.ts. Started from the round-3 review repros
 * (F1a–F6, F3b); each finding of that review has its tests here.
 * This suite resets its database's public schema; it never loads dotenv.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import { createHmac, randomUUID } from 'node:crypto'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { eq } from 'drizzle-orm'
import * as schema from '../server/db/schema'
import { isOwnTestDatabase, ownTestDatabase, type OwnTestDb } from './helpers/ownTestDb'

const ownUrl = process.env.DRAFTTRACE_CODE_LAUNCH_TEST_URL
const sharedUrl = process.env.DRAFTTRACE_CODE_TEST_URL
const DB_NAME = 'drafttrace_code_launch_test'
const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]']
const heavy = vi.fn()

/** This suite's own database: DRAFTTRACE_CODE_LAUNCH_TEST_URL, or one for this run beside the
 *  code-test one (helpers/ownTestDb.ts), dropped in afterAll. */
let own: OwnTestDb | null = null
async function launchTestUrl(): Promise<string> {
  if (ownUrl) return ownUrl
  own = await ownTestDatabase(sharedUrl!, DB_NAME)
  return own.url
}

type Res = {
  statusCode: number; body: any; location: string
  cookies: Record<string, string>; cookieOptions: Record<string, Record<string, unknown>>; headers: Record<string, string>
}

describe.skipIf(!ownUrl && !sharedUrl)('coding assignments from Canvas / real PostgreSQL', () => {
  let pool: pg.Pool
  let db: ReturnType<typeof drizzle<typeof schema>>
  let routers: Record<string, any>
  let launchHandler: (req: unknown, res: unknown) => Promise<void>
  let handoff: typeof import('../server/lib/codeHandoff')
  let owner: typeof schema.users.$inferSelect
  let canvas: null | { courses: Record<string, number>; assignments: Record<number, Array<{ id: number; name: string; due_at?: string | null }>> } = null

  const KEY = 'code-launch-test-key'
  const SECRET = 'code-launch-test-secret'
  const LAUNCH = 'https://tool.example/api/lti/launch'
  const enc = (x: string) => encodeURIComponent(x).replace(/[!*'()]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  function signed(params: Record<string, string>): Buffer {
    const p: Record<string, string> = {
      lti_message_type: 'basic-lti-launch-request', lti_version: 'LTI-1p0', oauth_consumer_key: KEY, oauth_nonce: randomUUID(),
      oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_signature_method: 'HMAC-SHA1', oauth_version: '1.0',
      tool_consumer_info_product_family_code: 'canvas', ...params,
    }
    const norm = Object.keys(p).sort().map((k) => `${enc(k)}=${enc(p[k])}`).join('&')
    p.oauth_signature = createHmac('sha1', `${enc(SECRET)}&`).update(`POST&${enc(LAUNCH)}&${enc(norm)}`).digest('base64')
    return Buffer.from(new URLSearchParams(p).toString())
  }
  async function launch(who: { id: string; name: string; roles: string; ctx?: string }, extra: Record<string, string> = {}) {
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
      }),
      protocol: 'https', get: () => 'tool.example', originalUrl: '/api/lti/launch',
    }, res)
    return res
  }
  const ticketOf = (html: string) => ({
    ticket: /name="ticket" value="([^"]+)"/.exec(html)?.[1] ?? '',
    assignment: /name="assignment" value="([^"]+)"/.exec(html)?.[1] ?? '',
  })
  const userByLti = async (id: string) => (await db.select().from(schema.users).where(eq(schema.users.ltiUserId, id)))[0]
  function fakeRes(): Res & Record<string, any> {
    return {
      statusCode: 200, body: undefined as any, location: '', cookies: {}, cookieOptions: {}, headers: {},
      status(n: number) { this.statusCode = n; return this },
      json(b: unknown) { this.body = b; return this },
      send(b: unknown) { this.body = b; return this },
      setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v },
      redirect(a: number | string, b?: string) { this.statusCode = typeof a === 'number' ? a : 302; this.location = typeof a === 'number' ? b! : a },
      cookie(name: string, value: string, options?: Record<string, unknown>) {
        this.cookies[name] = name === 'asu_uid' ? value.replace(/^\{|\}$/g, '') : value
        this.cookieOptions[name] = options ?? {}
      },
      clearCookie() {},
    }
  }
  type OnOpts = { body?: unknown; params?: Record<string, string>; user?: typeof schema.users.$inferSelect | null; headers?: Record<string, string>; secure?: boolean }
  const fakeReq = (method: string, opts: OnOpts) => ({
    method: method.toUpperCase(), body: opts.body ?? {}, params: opts.params ?? {}, user: opts.user ?? undefined, query: {},
    headers: opts.headers ?? {}, secure: opts.secure ?? false, ip: '127.0.0.1', protocol: opts.secure ? 'https' : 'http',
    get: (h: string) => (opts.headers ?? {})[h.toLowerCase()],
  })
  const routeOf = (router: string, method: string, path: string) =>
    routers[router].stack.find((l: any) => l.route?.path === path && l.route.methods[method]).route
  /** The route's own handler only (as the other suites do). */
  async function on(router: string, method: string, path: string, opts: OnOpts = {}): Promise<Res> {
    const res = fakeRes()
    await routeOf(router, method, path).stack.at(-1).handle(fakeReq(method, opts), res, () => {})
    return res
  }
  /** The route's first layers in order, stopping where one answers instead of calling next. */
  async function throughLayers(router: string, method: string, path: string, layers: number, opts: OnOpts = {}): Promise<Res & { passed: number }> {
    const res = fakeRes() as Res & { passed: number }
    res.passed = 0
    const req = fakeReq(method, opts)
    for (const layer of routeOf(router, method, path).stack.slice(0, layers)) {
      let next = false
      await layer.handle(req, res, () => { next = true })
      if (!next) break
      res.passed++
    }
    return res
  }
  const config = {
    title: 'Loops lab', language: 'python', entry: 'main.py', starter: { 'main.py': 'print(1)\n' }, published: true,
    tests: [{ name: 'shown', stdin: '', expected: '1\n' }],
  }
  const teacher = { id: 'canvas-teacher-1', name: 'Tess Teacher', roles: 'Instructor' }
  const ta = { id: 'canvas-ta-1', name: 'Tia Assistant', roles: 'urn:lti:role:ims/lis/TeachingAssistant' }
  const learner = { id: 'canvas-student-1', name: 'Lin Student', roles: 'Learner' }
  const learner2 = { id: 'canvas-student-2', name: 'Max Student', roles: 'Learner' }
  const learner3 = { id: 'canvas-student-3', name: 'Ada Student', roles: 'Learner' }

  beforeAll(async () => {
    const url = await launchTestUrl()
    const target = new URL(url)
    if (!LOOPBACK.includes(target.hostname) || !(target.pathname === `/${DB_NAME}` || isOwnTestDatabase(url, DB_NAME))) throw new Error('Only the disposable loopback launch-test database is permitted')
    pool = new pg.Pool({ connectionString: url, max: 10 })
    await pool.query('drop schema public cascade; create schema public')
    for (const file of (await readdir('drizzle')).filter((n) => n.endsWith('.sql')).sort()) await pool.query(await readFile(`drizzle/${file}`, 'utf8'))
    db = drizzle(pool, { schema })
    vi.doMock('../server/db/client', () => ({ db, schema, pool }))
    vi.doMock('../server/lib/heavy', () => ({ runHeavy: heavy }))
    process.env.LTI_CONSUMER_KEY = KEY
    process.env.LTI_SHARED_SECRET = SECRET
    process.env.LTI_LAUNCH_URL = LAUNCH
    process.env.CANVAS_BASE_URL = 'https://canvas.invalid'
    process.env.CANVAS_API_TOKEN = 'synthetic-token'
    vi.stubGlobal('fetch', async (u: string) => {
      if (!canvas) throw new Error('no network in this test')
      const s = String(u)
      const ctx = /\/courses\/lti_context_id:([^/?]+)$/.exec(s)
      if (ctx) {
        const course = canvas.courses[decodeURIComponent(ctx[1])]
        return course ? new Response(JSON.stringify({ id: course }), { status: 200 }) : new Response('{}', { status: 404 })
      }
      const list = /\/courses\/(\d+)\/assignments/.exec(s)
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
      code: (await import('../server/routes/code')).default,
      assignments: (await import('../server/routes/assignments')).default,
      sessions: (await import('../server/routes/sessions')).default,
      quiz: (await import('../server/routes/quiz')).default,
      instructor: (await import('../server/routes/instructor')).default,
    }
  }, 30_000)
  beforeEach(async () => {
    await pool.query('truncate users, assignments, sessions, events, snapshots, sources, chat_messages, submissions, session_metrics, code_configs, code_attempts, code_events, code_runs, code_submissions, course_memberships cascade')
    handoff.resetTickets()
    canvas = null
    ;(await import('../server/lib/canvasSync')).clearVerifiedCourseCache()
    ;(await import('../server/routes/code')).resetIdentityMints()
    owner = (await db.insert(schema.users).values({ handle: 'instr_owner', role: 'instructor', name: 'Owner' }).returning())[0]
  })
  afterAll(async () => {
    vi.unstubAllGlobals()
    await pool?.end()
    await own?.drop()
  })

  /** A Canvas assignment a student opened in the writing editor before setup. */
  async function openedBeforeSetup(rl: string, cid: string) {
    const t = await launch(teacher, { resource_link_id: rl, custom_canvas_assignment_id: cid })
    const id = t.location.split('/').pop()!
    const l = await launch(learner, { resource_link_id: rl, custom_canvas_assignment_id: cid })
    expect(l.location).toBe(`/?assignment=${id}`)
    const lin = await userByLti(learner.id)
    const opened = await on('sessions', 'post', '/assignment/:assignmentId', { params: { assignmentId: id }, user: lin })
    expect(opened.statusCode, JSON.stringify(opened.body)).toBe(200)
    const sid = (opened.body.session ?? opened.body).id as string
    return { id, sid, lin }
  }
  /** The editor was closed this long ago: no heartbeat since (lib/dataDeletion.ts ACTIVE_WRITING_MS is 15 minutes). */
  const leftIdle = (sessionId: string, minutes = 16) =>
    pool.query(`update sessions set last_seen_at = now() - make_interval(mins => $2::int) where id = $1`, [sessionId, minutes])
  const setup = async (id: string, body: Record<string, unknown> = config) =>
    on('code', 'post', '/assignments/:id/setup', { params: { id }, user: await userByLti(teacher.id), body })
  /** A Canvas assignment set up as code, and a student who redeemed the hand-off and started. */
  async function codeFromCanvas(extra: Record<string, string> = {}, body: Record<string, unknown> = config) {
    const first = await launch(teacher, { custom_drafttrace_kind: 'code', ...extra })
    const cid = first.location.split('/')[3]
    const done = await setup(cid, body)
    expect(done.statusCode, JSON.stringify(done.body)).toBe(200)
    return done.body.assignment as typeof schema.assignments.$inferSelect
  }
  async function startFromCanvas(a: { entryToken: string | null }, who = learner, extra: Record<string, string> = {}) {
    const page = await launch(who, extra)
    const used = await on('code', 'post', '/lms/redeem', { body: ticketOf(page.body) })
    expect(used.statusCode).toBe(303)
    const u = await userByLti(who.id)
    const started = await on('code', 'post', '/entry/:token/start', { params: { token: a.entryToken! }, user: u })
    expect(started.statusCode, JSON.stringify(started.body)).toBe(200)
    return u
  }

  /* ───────── 1, 2: what counts as writing work, and setup never deletes it ───────── */

  describe('setup and writing work', () => {
    it('F1a: a blank editor (its heartbeat snapshot) is not work: setup waits while it is open', async () => {
      const { id, sid, lin } = await openedBeforeSetup('rl-snap', '6601')
      // What useSessionRecorder posts 30 s after the editor mounts, as the editor
      // serializes a blank document, and the bare form the review used.
      for (const content of [
        { type: 'doc', content: [{ type: 'paragraph', attrs: { textAlign: null } }] },
        { type: 'doc', content: [{ type: 'paragraph' }] },
      ]) {
        const snap = await on('sessions', 'post', '/:id/snapshots', { params: { id: sid }, user: lin, body: { ts: Date.now(), content } })
        expect(snap.statusCode, JSON.stringify(snap.body)).toBe(200)
      }
      const info = await on('code', 'get', '/assignments/:id/setup', { params: { id }, user: await userByLti(teacher.id) })
      expect(info.body).toMatchObject({ convertible: true, reason: null })
      // Open right now: once the row is a coding assignment, the student's next keystrokes would be refused.
      const waiting = await setup(id)
      expect([waiting.statusCode, waiting.body.code]).toEqual([409, 'session_open'])
      expect(waiting.body.error).toBe('A student has this assignment open in the writing editor right now, with nothing written yet. Nothing was changed. Try again in a few minutes: it can be set up once it has been closed for 15 minutes.')
      expect((await pool.query('select count(*)::int n from sessions where id = $1', [sid])).rows[0].n).toBe(1)
      expect((await pool.query('select mode from assignments where id = $1', [id])).rows[0].mode).toBeNull()
      // The student types after all: it lands, and it is work.
      const typed = await on('sessions', 'post', '/:id/events', { params: { id: sid }, user: lin, body: { events: [{ ts: Date.now(), source: 'input', delta: 2, steps: [{ stepType: 'replace' }], clientSeq: 1 }] } })
      expect(typed.statusCode).toBe(200)
      expect((await setup(id)).body.code).toBe('has_sessions')
    })

    it('F1a: a blank editor closed for 15 minutes does not block setup; the session is kept, and takes nothing more', async () => {
      const { id, sid, lin } = await openedBeforeSetup('rl-snap-idle', '6611')
      const snap = await on('sessions', 'post', '/:id/snapshots', { params: { id: sid }, user: lin, body: { ts: Date.now(), content: { type: 'doc', content: [{ type: 'paragraph' }] } } })
      expect(snap.statusCode).toBe(200)
      await leftIdle(sid, 14)
      expect((await setup(id)).body.code).toBe('session_open')
      await leftIdle(sid)
      const before = (await pool.query('select * from sessions where id = $1', [sid])).rows
      const done = await setup(id)
      expect([done.statusCode, done.body.code]).toEqual([200, undefined])
      // Setup deletes nothing: the session and its snapshot are as they were.
      expect((await pool.query('select * from sessions where id = $1', [sid])).rows).toEqual(before)
      expect((await pool.query('select count(*)::int n from snapshots where session_id = $1', [sid])).rows[0].n).toBe(1)
      // The editor wakes up later: refused, nothing added.
      const late = await on('sessions', 'post', '/:id/snapshots', { params: { id: sid }, user: lin, body: { ts: Date.now(), content: { type: 'doc', content: [{ type: 'paragraph' }] } } })
      expect([late.statusCode, late.body.code]).toEqual([403, 'code_assignment'])
      expect((await pool.query('select count(*)::int n from snapshots where session_id = $1', [sid])).rows[0].n).toBe(1)
    })

    it('a session still inside its time limit counts as open, however long ago it was seen', async () => {
      const { id, sid } = await openedBeforeSetup('rl-timed', '6612')
      await pool.query(`update sessions set last_seen_at = now() - interval '1 hour', deadline_at = now() + interval '10 minutes' where id = $1`, [sid])
      expect((await setup(id)).body.code).toBe('session_open')
      await pool.query(`update sessions set deadline_at = now() - interval '1 hour' where id = $1`, [sid])
      expect((await setup(id)).statusCode).toBe(200)
    })

    it('F1b: a window switch (blur and focus, no text) does not block setup', async () => {
      const { id, sid, lin } = await openedBeforeSetup('rl-blur', '6602')
      const ev = await on('sessions', 'post', '/:id/events', { params: { id: sid }, user: lin, body: { events: [
        { ts: Date.now(), source: 'blur', delta: 0, steps: [], clientSeq: 1 },
        { ts: Date.now() + 1, source: 'focus', delta: 0, steps: [], clientSeq: 2 },
      ] } })
      expect(ev.statusCode, JSON.stringify(ev.body)).toBe(200)
      expect((await setup(id)).body.code).toBe('session_open')
      await leftIdle(sid)
      const done = await setup(id)
      expect([done.statusCode, done.body.code]).toEqual([200, undefined])
    })

    it('anything a student made blocks setup, and the refusal says whose work and what to do', async () => {
      const kinds: Array<[string, (sid: string, lin: typeof schema.users.$inferSelect) => Promise<void>]> = [
        ['typing', async (sid, lin) => {
          const r = await on('sessions', 'post', '/:id/events', { params: { id: sid }, user: lin, body: { events: [{ ts: Date.now(), source: 'input', delta: 1, steps: [{ stepType: 'replace' }], clientSeq: 1 }] } })
          expect(r.statusCode).toBe(200)
        }],
        ['an attention event that carries steps', async (sid) => {
          await pool.query(`insert into events (session_id, ts, source, delta, steps) values ($1, 1, 'focus', 0, '[{"stepType":"replace"}]'::jsonb)`, [sid])
        }],
        ['an event of a source the editor does not send', async (sid) => {
          await pool.query(`insert into events (session_id, ts, source, delta, steps) values ($1, 1, 'unknown', 0, '[]'::jsonb)`, [sid])
        }],
        ['a snapshot with text', async (sid, lin) => {
          const r = await on('sessions', 'post', '/:id/snapshots', { params: { id: sid }, user: lin, body: { ts: Date.now(), content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }] } } })
          expect(r.statusCode).toBe(200)
        }],
        ['a snapshot with an empty heading', async (sid) => {
          await pool.query(`insert into snapshots (session_id, ts, content) values ($1, 1, '{"type":"doc","content":[{"type":"heading","attrs":{"level":1}}]}'::jsonb)`, [sid])
        }],
        ['a title the student gave the document', async (sid, lin) => {
          const r = await on('sessions', 'patch', '/:id', { params: { id: sid }, user: lin, body: { title: 'My outline for essay 1' } })
          expect(r.statusCode, JSON.stringify(r.body)).toBe(200)
        }],
        ['a source', async (sid, lin) => {
          const r = await on('sessions', 'post', '/:id/sources', { params: { id: sid }, user: lin, body: { sourceType: 'url', url: 'https://example.org', usage: 'quoted' } })
          expect(r.statusCode, JSON.stringify(r.body)).toBe(200)
        }],
        ['an Ask AI message', async (sid) => {
          await pool.query(`insert into chat_messages (session_id, role, content) values ($1, 'user', 'a question')`, [sid])
        }],
        ['a submission', async (sid) => {
          await pool.query(`insert into submissions (session_id, content, plain_text) values ($1, '{"type":"doc"}'::jsonb, '')`, [sid])
        }],
      ]
      let n = 0
      for (const [what, add] of kinds) {
        n++
        const { id, sid, lin } = await openedBeforeSetup(`rl-work-${n}`, String(7700 + n))
        await add(sid, lin)
        const info = await on('code', 'get', '/assignments/:id/setup', { params: { id }, user: await userByLti(teacher.id) })
        expect(info.body.convertible, what).toBe(false)
        const done = await setup(id)
        expect([done.statusCode, done.body.code], what).toEqual([409, 'has_sessions'])
        expect(done.body.error, what).toMatch(/^1 student has already written in this assignment, so it stays a writing assignment and that work is kept\. For the coding work, add another assignment in Canvas/)
        expect((await pool.query('select count(*)::int n from sessions where id = $1', [sid])).rows[0].n, what).toBe(1)
      }
    })

    it('F2: setup racing a writing ingest never deletes events the server acknowledged', async () => {
      const { id, sid } = await openedBeforeSetup('rl-race', '6603')
      // The statements POST /api/sessions/:id/events runs in its transaction.
      const c = await pool.connect()
      try {
        await c.query('begin')
        await c.query('select s.id from sessions s left join assignments a on a.id = s.assignment_id where s.id = $1 for update of s', [sid])
        await c.query(`insert into events (session_id, ts, source, delta, steps, client_seq) values ($1, $2, 'input', 5, '[{"stepType":"replaceStep"}]'::jsonb, 1)`, [sid, Date.now()])
        await c.query('update sessions set last_seen_at = now() where id = $1', [sid])
        // Setup starts while the batch is in flight; it waits on the session's lock.
        const setupP = setup(id)
        await new Promise((r) => setTimeout(r, 400))
        await c.query('commit') // the route would now answer 200 and the client delete its copy
        const done = await setupP
        expect([done.statusCode, done.body.code]).toEqual([409, 'has_sessions'])
      } finally {
        c.release()
      }
      expect((await pool.query('select count(*)::int n from events where session_id = $1', [sid])).rows[0].n).toBe(1)
      expect((await pool.query('select count(*)::int n from sessions where id = $1', [sid])).rows[0].n).toBe(1)
    })

    it('a writing batch that arrives while setup holds the locks finds the row a coding assignment: refused, nothing applied, the session kept', async () => {
      const { id, sid, lin } = await openedBeforeSetup('rl-race2', '6604')
      const c = await pool.connect()
      try {
        // Stand in for setup's transaction: hold the assignment and its sessions, then make it a coding assignment.
        await c.query('begin')
        await c.query('select id from assignments where id = $1 for update', [id])
        await c.query('select id from sessions where assignment_id = $1 for update', [id])
        // The batch reads the assignment before setup commits, then waits for the session's lock.
        const batch = on('sessions', 'post', '/:id/events', { params: { id: sid }, user: lin, body: { events: [{ ts: Date.now(), source: 'input', delta: 1, steps: [{ stepType: 'replace' }], clientSeq: 1 }] } })
        await new Promise((r) => setTimeout(r, 300))
        await c.query(`update assignments set mode = 'code' where id = $1`, [id])
        await c.query('commit')
        const r = await batch
        expect([r.statusCode, r.body.code]).toEqual([403, 'code_assignment'])
      } finally {
        c.release()
      }
      expect((await pool.query('select count(*)::int n from events where session_id = $1', [sid])).rows[0].n).toBe(0)
      expect((await pool.query('select count(*)::int n from sessions where id = $1', [sid])).rows[0].n).toBe(1)
    })

    it('a timed blank session kept by setup is never sealed by the writing sweeper; one on a writing assignment still is', async () => {
      const { id, sid } = await openedBeforeSetup('rl-sweep', '6605')
      await pool.query(`update sessions set last_seen_at = now() - interval '1 hour', deadline_at = now() - interval '20 minutes' where id = $1`, [sid])
      expect((await setup(id)).statusCode).toBe(200)
      // Control: a writing assignment's timed session, past its deadline the same way.
      const w = await openedBeforeSetup('rl-sweep-w', '6606')
      await pool.query(`update sessions set last_seen_at = now() - interval '1 hour', deadline_at = now() - interval '20 minutes' where id = $1`, [w.sid])
      heavy.mockReset()
      heavy.mockResolvedValue({ content: { type: 'doc', content: [{ type: 'paragraph' }] }, plainText: '', eventCount: 0, maxEventId: 0 })
      const { sweep } = await import('../server/lib/deadlineSweeper')
      await sweep()
      const sealed = async (s: string) => (await pool.query('select submitted_at from sessions where id = $1', [s])).rows[0].submitted_at
      expect(await sealed(w.sid)).not.toBeNull()
      expect(await sealed(sid)).toBeNull()
      expect((await pool.query('select count(*)::int n from submissions where session_id = $1', [sid])).rows[0].n).toBe(0)
      // The sweep never even replayed it (its metrics job, for the sealed control, may run too).
      expect(heavy.mock.calls.filter((c) => c[0] === 'buildDoc').map((c) => c[1]?.sessionId)).toEqual([w.sid])
      await new Promise((r) => setTimeout(r, 200))
      heavy.mockReset()
    })

    it('a coding assignment counts and lists only coding attempts, not a writing session kept from before setup', async () => {
      const { id, sid, lin } = await openedBeforeSetup('rl-count', '6607')
      await leftIdle(sid)
      expect((await setup(id)).statusCode).toBe(200)
      const list = await on('instructor', 'get', '/assignments', { user: await userByLti(teacher.id) })
      const row = list.body.assignments.find((x: any) => x.id === id)
      expect([row.students, row.sessions, row.submitted, row.lastActivity]).toEqual([0, 0, 0, null])
      // Out of the course now: the kept session does not list the coding assignment to them.
      await pool.query('delete from course_memberships where user_id = $1', [lin.id])
      const mine = await on('assignments', 'get', '/mine', { user: lin })
      expect(mine.body.assignments.map((x: any) => x.id)).not.toContain(id)
    })
  })

  /* ───────── 3: a typed name on a writing quiz link never renames an account ───────── */

  describe('quiz links and names', () => {
    const quizRow = async (token: string) => (await db.insert(schema.assignments).values({
      title: 'Pop quiz', createdBy: owner.id, mode: 'quiz', timeLimitMin: 10, published: 'true', entryToken: token, questions: [{ prompt: 'Q1' }],
    }).returning())[0]

    it('F3: an LMS account whose only work is a code attempt is not renamed; the typed name gets an identity of its own', async () => {
      const a = await codeFromCanvas()
      const lin = await startFromCanvas(a)
      const quiz = await quizRow('quizTOKEN123')
      const q = await on('quiz', 'post', '/:token/start', { params: { token: quiz.entryToken! }, user: lin, body: { name: 'Mallory Other' } })
      expect(q.statusCode).toBe(200)
      expect(q.cookies.asu_uid).toBeTruthy()
      expect(q.cookies.asu_uid).not.toBe(lin.id)
      expect((await userByLti(learner.id)).name).toBe('Lin Student')
      const roster = await on('code', 'get', '/assignments/:id/attempts', { params: { id: a.id }, user: await userByLti(teacher.id) })
      expect(roster.body.attempts.map((r: any) => [r.studentName, r.identity])).toEqual([['Lin Student', 'lms']])
      const [quizSession] = await db.select().from(schema.sessions).where(eq(schema.sessions.assignmentId, quiz.id))
      expect(quizSession.userId).not.toBe(lin.id)
    })

    it('F3b: a typed-name link identity with a code attempt is not relabelled by a quiz link', async () => {
      const created = await on('code', 'post', '/assignments', { user: owner, body: config })
      const tok = created.body.assignment.entryToken
      const start = await on('code', 'post', '/entry/:token/start', { params: { token: tok }, user: null, body: { name: 'Alice Typed' } })
      const alice = (await db.select().from(schema.users).where(eq(schema.users.id, start.cookies.asu_uid)))[0]
      const quiz = await quizRow('quizTOKEN456')
      const q = await on('quiz', 'post', '/:token/start', { params: { token: quiz.entryToken! }, user: alice, body: { name: 'Bob Other' } })
      expect(q.statusCode).toBe(200)
      expect(q.cookies.asu_uid).not.toBe(alice.id)
      const roster = await on('code', 'get', '/assignments/:id/attempts', { params: { id: created.body.assignment.id }, user: owner })
      expect(roster.body.attempts.map((r: any) => r.studentName)).toEqual(['Alice Typed'])
    })

    it('an instructor account with no work is never renamed by a typed name; a link identity without work still fixes a typo', async () => {
      const quiz = await quizRow('quizTOKEN789')
      const q = await on('quiz', 'post', '/:token/start', { params: { token: quiz.entryToken! }, user: owner, body: { name: 'Someone Typed' } })
      expect(q.statusCode).toBe(200)
      expect((await db.select().from(schema.users).where(eq(schema.users.id, owner.id)))[0].name).toBe('Owner')
      expect(q.cookies.asu_uid).not.toBe(owner.id)
      // Same name as the account: its own attempt, no new identity.
      const quiz2 = await quizRow('quizTOKENabc')
      const same = await on('quiz', 'post', '/:token/start', { params: { token: quiz2.entryToken! }, user: owner, body: { name: 'Owner' } })
      expect(same.statusCode).toBe(200)
      expect(same.cookies.asu_uid).toBeUndefined()
      expect(same.body.session.userId).toBe(owner.id)
      // A quiz-link identity with no work keeps the old behaviour: the typo is fixed in place.
      const [fresh] = await db.insert(schema.users).values({ handle: 'quiz-typo00', role: 'student', name: 'Ada Wrter' }).returning()
      const fixed = await on('quiz', 'post', '/:token/start', { params: { token: quiz.entryToken! }, user: fresh, body: { name: 'Ada Writer' } })
      expect(fixed.statusCode).toBe(200)
      expect((await db.select().from(schema.users).where(eq(schema.users.id, fresh.id)))[0].name).toBe('Ada Writer')
      expect(fixed.body.session.userId).toBe(fresh.id)
    })
  })

  /* ───────── Round 4 review R1: a stored name is compared in the form the page sends ───────── */

  describe('typed names against stored names', () => {
    const quizRow = async (token: string) => (await db.insert(schema.assignments).values({
      title: 'Pop quiz', createdBy: owner.id, mode: 'quiz', timeLimitMin: 10, published: 'true', entryToken: token, questions: [{ prompt: 'Q1' }],
    }).returning())[0]
    // What the quiz page sends for the name it prefilled (src/pages/Quiz.tsx start()).
    const asSent = (n: string) => n.trim().replace(/\s+/g, ' ')

    it('R1: an LMS name with a double space is the same name when the page sends it collapsed: no new identity', async () => {
      const dbl = { id: 'canvas-student-dbl', name: 'Mary  Ann Smith', roles: 'Learner' }
      await launch(dbl, { resource_link_id: 'rl-any', custom_canvas_assignment_id: '5501' })
      const mary = await userByLti(dbl.id)
      expect(mary.name).toBe('Mary  Ann Smith')
      const quiz = await quizRow('quizDBL1')
      const q = await on('quiz', 'post', '/:token/start', { params: { token: quiz.entryToken! }, user: mary, body: { name: asSent(mary.name) } })
      expect(q.statusCode).toBe(200)
      expect(q.body.session.userId).toBe(mary.id)
      expect(q.cookies.asu_uid).toBeUndefined()
      // Resuming it while the quiz is closed is the same comparison.
      await db.update(schema.assignments).set({ published: 'false' }).where(eq(schema.assignments.id, quiz.id))
      const again = await on('quiz', 'post', '/:token/start', { params: { token: quiz.entryToken! }, user: mary, body: { name: asSent(mary.name) } })
      expect([again.statusCode, again.body.session?.id]).toEqual([200, q.body.session.id])
    })

    it('R1: a link identity holding work keeps its attempt for the same name in another spacing or Unicode form, and a different case is someone else', async () => {
      const [ana] = await db.insert(schema.users).values({ handle: 'quiz-ana001', role: 'student', name: 'Ana  Jose\u0301 Lima' }).returning()
      const quiz = await quizRow('quizNFC01')
      const first = await on('quiz', 'post', '/:token/start', { params: { token: quiz.entryToken! }, user: ana, body: { name: ' Ana Jos\u00e9\tLima ' } })
      expect(first.statusCode).toBe(200)
      expect(first.body.session.userId).toBe(ana.id)
      // A link identity's own cookie is renewed, never replaced.
      expect(first.cookies.asu_uid ?? ana.id).toBe(ana.id)
      // Nobody renamed: the stored name is as it was.
      expect((await db.select().from(schema.users).where(eq(schema.users.id, ana.id)))[0].name).toBe('Ana  Jose\u0301 Lima')
      const resumed = await on('quiz', 'post', '/:token/start', { params: { token: quiz.entryToken! }, user: ana, body: { name: 'Ana José Lima' } })
      expect([resumed.statusCode, resumed.body.resumed, resumed.body.session.id]).toEqual([200, true, first.body.session.id])
      // A visible difference is a different person on a shared computer: their own identity.
      const other = await on('quiz', 'post', '/:token/start', { params: { token: quiz.entryToken! }, user: ana, body: { name: 'ana josé lima' } })
      expect(other.statusCode).toBe(200)
      expect(other.cookies.asu_uid).toBeTruthy()
      expect(other.cookies.asu_uid).not.toBe(ana.id)
    })

    it('R1: the coding link resumes a link identity whose stored name has other spacing, and still splits a different name', async () => {
      const created = await on('code', 'post', '/assignments', { user: owner, body: config })
      const tok = created.body.assignment.entryToken as string
      const [mary] = await db.insert(schema.users).values({ handle: 'quiz-mary01', role: 'student', name: 'Mary  Ann Smith' }).returning()
      const start = await on('code', 'post', '/entry/:token/start', { params: { token: tok }, user: mary, body: { name: 'Mary Ann Smith' } })
      expect(start.statusCode).toBe(200)
      expect(start.cookies.asu_uid).toBeUndefined()
      const again = await on('code', 'post', '/entry/:token/start', { params: { token: tok }, user: mary, body: { name: 'Mary\u00a0Ann Smith' } })
      expect([again.statusCode, again.body.attemptId, again.body.resumed]).toEqual([200, start.body.attemptId, true])
      const other = await on('code', 'post', '/entry/:token/start', { params: { token: tok }, user: mary, body: { name: 'Mary Smith' } })
      expect(other.statusCode).toBe(200)
      expect(other.cookies.asu_uid).toBeTruthy()
      expect(other.body.attemptId).not.toBe(start.body.attemptId)
    })

    it('R1: every stored name compares equal to what the page sends for it', async () => {
      const { sameTypedName } = await import('../server/lib/typedName')
      for (const stored of ['Mary  Ann Smith', ' Lead Space', 'Tab\tName', 'Ze\u0301ro Nfd', 'Non\u00a0Breaking', 'Line\nBreak', 'Wide\u3000Space', 'Ünïcødé  Nämé']) {
        expect(sameTypedName(asSent(stored), stored), JSON.stringify(stored)).toBe(true)
      }
      expect(sameTypedName('Mary Ann Smith', 'mary ann smith')).toBe(false)
      expect(sameTypedName('Ａna', 'Ana')).toBe(false)
    })
  })

  /* ───────── 4: one row per Canvas assignment ───────── */

  describe('a code row and a writing row for one Canvas assignment', () => {
    it('F4: after a sync made a writing row for the same Canvas assignment, the next launch leaves the class one card', async () => {
      const a = await codeFromCanvas()
      canvas = { courses: { 'ctx-A': 101 }, assignments: { 101: [{ id: 4401, name: 'Loops lab', due_at: '2031-01-01T00:00:00Z' }, { id: 4499, name: 'Other' }] } }
      await launch(learner, { resource_link_id: 'rl-other', custom_canvas_assignment_id: '4499', resource_link_title: 'Other' })
      canvas = null
      const page = await launch(learner)
      expect(ticketOf(page.body).assignment).toBe(a.id)
      const [row] = await db.select().from(schema.assignments).where(eq(schema.assignments.id, a.id))
      expect([row.canvasAssignmentId, Number(row.canvasCourseId), row.dueAt?.toISOString(), row.title, row.mode]).toEqual([4401, 101, '2031-01-01T00:00:00.000Z', 'Loops lab', 'code'])
      const mine = await on('assignments', 'get', '/mine', { user: await userByLti(learner.id) })
      expect(mine.body.assignments.filter((x: any) => x.title.startsWith('Loops lab')).map((x: any) => [x.kind, x.id])).toEqual([['code', a.id]])
    })

    it('the sync never ties a coding row to a Canvas assignment by its title (the instructor\'s title can name another one)', async () => {
      const a = await codeFromCanvas({ resource_link_title: 'HW3 code' }, { ...config, title: 'Loops lab' })
      canvas = { courses: { 'ctx-A': 101 }, assignments: { 101: [{ id: 4401, name: 'HW3 code' }, { id: 4402, name: 'Loops lab' }, { id: 4499, name: 'Other' }] } }
      await launch(learner, { resource_link_id: 'rl-other', custom_canvas_assignment_id: '4499', resource_link_title: 'Other' })
      // The writing assignment that happens to share the coding row's title stays writing.
      const writing = await launch(learner2, { resource_link_id: 'rl-writing-4402', custom_canvas_assignment_id: '4402', resource_link_title: 'Loops lab' })
      expect(writing.location).toMatch(/^\/\?assignment=/)
      expect(writing.location).not.toContain(a.id)
      // The code link's own launch settles its real Canvas assignment, 4401.
      const page = await launch(learner, { resource_link_title: 'HW3 code' })
      canvas = null
      expect(ticketOf(page.body).assignment).toBe(a.id)
      const rows = await db.select().from(schema.assignments)
      const byCanvasId = rows.map((r) => [r.canvasAssignmentId, r.title, r.mode]).sort((x, y) => Number(x[0]) - Number(y[0]))
      expect(byCanvasId).toEqual([[4401, 'Loops lab', 'code'], [4402, 'Loops lab', null], [4499, 'Other', null]])
    })

    it('a writing row the sync made anyway (other title) with no session is merged into the coding row by the next launch', async () => {
      const a = await codeFromCanvas({}, { ...config, title: 'Loops lab (Python)' })
      canvas = { courses: { 'ctx-A': 101 }, assignments: { 101: [{ id: 4401, name: 'Loops lab', due_at: '2031-02-01T00:00:00Z' }, { id: 4499, name: 'Other' }] } }
      await launch(learner, { resource_link_id: 'rl-other', custom_canvas_assignment_id: '4499', resource_link_title: 'Other' })
      canvas = null
      const [dup] = await db.select().from(schema.assignments).where(eq(schema.assignments.canvasAssignmentId, 4401))
      expect(dup.mode).toBeNull()
      const lin = await userByLti(learner.id)
      const page = await launch(learner)
      expect(ticketOf(page.body).assignment).toBe(a.id)
      expect(await db.select().from(schema.assignments).where(eq(schema.assignments.id, dup.id))).toEqual([])
      const [row] = await db.select().from(schema.assignments).where(eq(schema.assignments.id, a.id))
      expect([row.canvasAssignmentId, Number(row.canvasCourseId), row.dueAt?.toISOString(), row.title]).toEqual([4401, 101, '2031-02-01T00:00:00.000Z', 'Loops lab (Python)'])
      const mine = await on('assignments', 'get', '/mine', { user: lin })
      expect(mine.body.assignments.filter((x: any) => x.title.startsWith('Loops lab')).map((x: any) => [x.kind, x.id])).toEqual([['code', a.id]])
      // A later sync keeps updating the coding row, and adds no writing row.
      canvas = { courses: { 'ctx-A': 101 }, assignments: { 101: [{ id: 4401, name: 'Loops lab', due_at: '2031-03-01T00:00:00Z' }] } }
      await (await import('../server/lib/canvasSync')).syncCourseAssignments(101, owner.id, 'ctx-A')
      canvas = null
      expect((await db.select().from(schema.assignments).where(eq(schema.assignments.canvasAssignmentId, 4401))).map((r) => [r.id, r.dueAt?.toISOString()])).toEqual([[a.id, '2031-03-01T00:00:00.000Z']])
    })

    it('a writing row with only a session someone opened and closed is kept, with that session; the Canvas id moves to the coding row', async () => {
      const a = await codeFromCanvas({}, { ...config, title: 'Loops lab (Python)' })
      canvas = { courses: { 'ctx-A': 101 }, assignments: { 101: [{ id: 4401, name: 'Loops lab' }, { id: 4499, name: 'Other' }] } }
      await launch(learner, { resource_link_id: 'rl-other', custom_canvas_assignment_id: '4499', resource_link_title: 'Other' })
      canvas = null
      const [dup] = await db.select().from(schema.assignments).where(eq(schema.assignments.canvasAssignmentId, 4401))
      // A student only opened the writing card and closed it a while ago: an empty session. It is recorded data, so it stays.
      const lin = await userByLti(learner.id)
      const opened = await on('sessions', 'post', '/assignment/:assignmentId', { params: { assignmentId: dup.id }, user: lin })
      expect(opened.statusCode).toBe(200)
      const sid = opened.body.session.id as string
      await leftIdle(sid)
      const before = (await pool.query('select * from sessions where id = $1', [sid])).rows
      const page = await launch(learner)
      expect(ticketOf(page.body).assignment).toBe(a.id)
      const [kept] = await db.select().from(schema.assignments).where(eq(schema.assignments.id, dup.id))
      expect([kept.canvasAssignmentId, Number(kept.canvasCourseId), kept.ltiContextId]).toEqual([null, 101, 'ctx-A'])
      expect((await db.select().from(schema.assignments).where(eq(schema.assignments.id, a.id)))[0].canvasAssignmentId).toBe(4401)
      expect((await pool.query('select * from sessions where id = $1', [sid])).rows).toEqual(before)
      // Later launches, long after, remove nothing either.
      await leftIdle(sid, 120)
      await launch(learner)
      await launch(learner2)
      expect(await rowsWith(dup.id)).toBe(1)
      expect(await sessionsWith(sid)).toBe(1)
      // The course's instructors see the coding assignment only, as the students do: the kept row
      // holds no work, so it is not a second "Loops lab" card.
      const list = await on('instructor', 'get', '/assignments', { user: await userByLti(teacher.id) })
      const ids = list.body.assignments.map((x: any) => x.id)
      expect([ids.includes(a.id), ids.includes(dup.id)]).toEqual([true, false])
      expect(list.body.assignments.find((x: any) => x.id === a.id)).not.toHaveProperty('ltiResourceLinkId')
      expect(await sessionsWith(sid)).toBe(1)
    })

    it('a writing row with no session left but an audit row of a deletion naming it is kept, not removed', async () => {
      const a = await codeFromCanvas({}, { ...config, title: 'Loops lab (Python)' })
      canvas = { courses: { 'ctx-A': 101 }, assignments: { 101: [{ id: 4401, name: 'Loops lab' }, { id: 4499, name: 'Other' }] } }
      await launch(learner, { resource_link_id: 'rl-other', custom_canvas_assignment_id: '4499', resource_link_title: 'Other' })
      canvas = null
      const [dup] = await db.select().from(schema.assignments).where(eq(schema.assignments.canvasAssignmentId, 4401))
      // An instructor deleted its student data: the audit row names the assignment.
      await pool.query(`insert into data_deletions (actor_id, actor_handle, scope, assignment_id, session_ids, sessions, users) values ($1, 'instr_owner', 'assignment', $2, '[]'::jsonb, 1, 0)`, [owner.id, dup.id])
      await launch(learner)
      expect(await rowsWith(dup.id)).toBe(1)
      expect((await db.select().from(schema.assignments).where(eq(schema.assignments.id, dup.id)))[0].canvasAssignmentId).toBeNull()
      expect((await db.select().from(schema.assignments).where(eq(schema.assignments.id, a.id)))[0].canvasAssignmentId).toBe(4401)
      // Kept, with nothing in it: not listed to the course's instructors.
      const list = await on('instructor', 'get', '/assignments', { user: await userByLti(teacher.id) })
      expect(list.body.assignments.map((x: any) => x.id)).not.toContain(dup.id)
      await pool.query('delete from data_deletions where assignment_id = $1', [dup.id])
    })

    it('a writing row holding work stays, with its work; nothing new starts in it, its writer and a classmate with it open continue', async () => {
      const a = await codeFromCanvas({}, { ...config, title: 'Loops lab (Python)' })
      canvas = { courses: { 'ctx-A': 101 }, assignments: { 101: [{ id: 4401, name: 'Loops lab' }, { id: 4499, name: 'Other' }] } }
      await launch(learner, { resource_link_id: 'rl-other', custom_canvas_assignment_id: '4499', resource_link_title: 'Other' })
      await launch(learner2, { resource_link_id: 'rl-other', custom_canvas_assignment_id: '4499', resource_link_title: 'Other' })
      canvas = null
      const [dup] = await db.select().from(schema.assignments).where(eq(schema.assignments.canvasAssignmentId, 4401))
      const lin = await userByLti(learner.id)
      const opened = await on('sessions', 'post', '/assignment/:assignmentId', { params: { assignmentId: dup.id }, user: lin })
      const sid = opened.body.session.id as string
      // A classmate opened it seconds before the rows were settled: a blank editor, still open.
      const maxOpened = await on('sessions', 'post', '/assignment/:assignmentId', { params: { assignmentId: dup.id }, user: await userByLti(learner2.id) })
      const maxSid = maxOpened.body.session.id as string
      expect((await on('sessions', 'post', '/:id/events', { params: { id: sid }, user: lin, body: { events: [{ ts: Date.now(), source: 'input', delta: 1, steps: [{ stepType: 'replace' }], clientSeq: 1 }] } })).statusCode).toBe(200)
      // The Canvas link still opens the coding assignment.
      const page = await launch(learner2)
      expect(ticketOf(page.body).assignment).toBe(a.id)
      const [kept] = await db.select().from(schema.assignments).where(eq(schema.assignments.id, dup.id))
      expect([kept.canvasAssignmentId, Number(kept.canvasCourseId), kept.ltiContextId]).toEqual([null, 101, 'ctx-A'])
      expect((await db.select().from(schema.assignments).where(eq(schema.assignments.id, a.id)))[0].canvasAssignmentId).toBe(4401)
      expect((await pool.query('select count(*)::int n from events where session_id = $1', [sid])).rows[0].n).toBe(1)
      // The classmate's open session stays: what he types next lands, he lists the row and reopens his draft.
      const max = await userByLti(learner2.id)
      expect((await pool.query('select count(*)::int n from sessions where id = $1', [maxSid])).rows[0].n).toBe(1)
      const write = await on('sessions', 'post', '/:id/events', { params: { id: maxSid }, user: max, body: { events: [{ ts: Date.now(), source: 'input', delta: 1, steps: [{ stepType: 'replace' }], clientSeq: 1 }] } })
      expect(write.statusCode).toBe(200)
      const maxList = await on('assignments', 'get', '/mine', { user: max })
      expect(maxList.body.assignments.filter((x: any) => x.title.startsWith('Loops lab')).map((x: any) => x.id).sort()).toEqual([a.id, dup.id].sort())
      const maxAgain = await on('sessions', 'post', '/assignment/:assignmentId', { params: { assignmentId: dup.id }, user: max })
      expect([maxAgain.statusCode, maxAgain.body.session.id]).toEqual([200, maxSid])
      // Anyone else: not listed, and nothing new starts there.
      await launch(learner3, { resource_link_id: 'rl-other', custom_canvas_assignment_id: '4499', resource_link_title: 'Other' })
      const ada = await userByLti(learner3.id)
      const adaList = await on('assignments', 'get', '/mine', { user: ada })
      expect(adaList.body.assignments.filter((x: any) => x.title.startsWith('Loops lab')).map((x: any) => x.id)).toEqual([a.id])
      const refused = await on('sessions', 'post', '/assignment/:assignmentId', { params: { assignmentId: dup.id }, user: ada })
      expect([refused.statusCode, refused.body.code]).toEqual([403, 'assignment_moved'])
      const refused2 = await on('sessions', 'post', '/', { body: { assignmentId: dup.id }, user: ada })
      expect([refused2.statusCode, refused2.body.code]).toEqual([403, 'assignment_moved'])
      // The writer still lists it and continues the same draft.
      const linList = await on('assignments', 'get', '/mine', { user: lin })
      expect(linList.body.assignments.filter((x: any) => x.title.startsWith('Loops lab')).map((x: any) => x.id).sort()).toEqual([a.id, dup.id].sort())
      const again = await on('sessions', 'post', '/assignment/:assignmentId', { params: { assignmentId: dup.id }, user: lin })
      expect([again.statusCode, again.body.session.id]).toEqual([200, sid])
      // The course's instructors still see both.
      const list = await on('instructor', 'get', '/assignments', { user: await userByLti(teacher.id) })
      expect(list.body.assignments.map((x: any) => x.id)).toEqual(expect.arrayContaining([a.id, dup.id]))
      // Both hold work now, so no later launch removes the row.
      await leftIdle(sid)
      await leftIdle(maxSid)
      await launch(learner)
      expect(await db.select({ id: schema.assignments.id }).from(schema.assignments).where(eq(schema.assignments.id, dup.id))).toHaveLength(1)
    })

    /** Round 4 review R2: the code row, a writing row the sync made for the same Canvas assignment, and Max with it open. */
    async function maxHasItOpen() {
      const a = await codeFromCanvas({}, { ...config, title: 'Loops lab (Python)' })
      canvas = { courses: { 'ctx-A': 101 }, assignments: { 101: [{ id: 4401, name: 'Loops lab' }, { id: 4499, name: 'Other' }] } }
      await launch(learner2, { resource_link_id: 'rl-other', custom_canvas_assignment_id: '4499', resource_link_title: 'Other' })
      canvas = null
      const [dup] = await db.select().from(schema.assignments).where(eq(schema.assignments.canvasAssignmentId, 4401))
      const max = await userByLti(learner2.id)
      const opened = await on('sessions', 'post', '/assignment/:assignmentId', { params: { assignmentId: dup.id }, user: max })
      const maxSid = opened.body.session.id as string
      // Max's editor is open: the 30 s heartbeat posted a blank snapshot just now.
      const snap = await on('sessions', 'post', '/:id/snapshots', { params: { id: maxSid }, user: max, body: { ts: Date.now(), content: { type: 'doc', content: [{ type: 'paragraph' }] } } })
      expect(snap.statusCode).toBe(200)
      return { a, dup, max, maxSid }
    }
    const rowsWith = async (id: string) => (await pool.query('select count(*)::int n from assignments where id = $1', [id])).rows[0].n
    const sessionsWith = async (id: string) => (await pool.query('select count(*)::int n from sessions where id = $1', [id])).rows[0].n

    it('R2: a classmate\'s launch never deletes a writing session open right now; the student\'s typing lands', async () => {
      const { a, dup, max, maxSid } = await maxHasItOpen()
      // Another student (Lin) launches the Canvas link: the rows are settled, Max's session stays.
      const page = await launch(learner)
      expect(ticketOf(page.body).assignment).toBe(a.id)
      expect(await sessionsWith(maxSid)).toBe(1)
      expect(await rowsWith(dup.id)).toBe(1)
      const [kept] = await db.select().from(schema.assignments).where(eq(schema.assignments.id, dup.id))
      expect(kept.canvasAssignmentId).toBeNull()
      expect((await db.select().from(schema.assignments).where(eq(schema.assignments.id, a.id)))[0].canvasAssignmentId).toBe(4401)
      // Max types; his recorder flushes 2 s later. It lands, and he finds it again from his list.
      const write = await on('sessions', 'post', '/:id/events', { params: { id: maxSid }, user: max, body: { events: [{ ts: Date.now(), source: 'input', delta: 5, steps: [{ stepType: 'replace' }], clientSeq: 1 }] } })
      expect(write.statusCode).toBe(200)
      const mine = await on('assignments', 'get', '/mine', { user: max })
      expect(mine.body.assignments.map((x: any) => x.id)).toEqual(expect.arrayContaining([a.id, dup.id]))
      // Work now: closed for a long time, a later launch still keeps it.
      await leftIdle(maxSid, 60)
      await launch(learner)
      expect(await sessionsWith(maxSid)).toBe(1)
      expect((await pool.query('select count(*)::int n from events where session_id = $1', [maxSid])).rows[0].n).toBe(1)
    })

    it('R2: the row kept for an open blank editor stays after that editor is closed, blank, for good: launches delete nothing', async () => {
      const { a, dup, maxSid } = await maxHasItOpen()
      await launch(learner)
      expect(await rowsWith(dup.id)).toBe(1)
      await leftIdle(maxSid, 14)
      await launch(learner)
      expect(await rowsWith(dup.id)).toBe(1)
      // Closed for 16 minutes and still blank: still kept, with its session and snapshot.
      await leftIdle(maxSid)
      const page = await launch(learner)
      expect(ticketOf(page.body).assignment).toBe(a.id)
      expect(await rowsWith(dup.id)).toBe(1)
      expect(await sessionsWith(maxSid)).toBe(1)
      expect((await pool.query('select count(*)::int n from snapshots where session_id = $1', [maxSid])).rows[0].n).toBe(1)
      expect(await rowsWith(a.id)).toBe(1)
      // Its student is listed the coding assignment only: the writing row holds nothing of his
      // (his blank session stays stored), so he is not shown a second card for one Canvas assignment.
      const mine = await on('assignments', 'get', '/mine', { user: await userByLti(learner2.id) })
      expect(mine.body.assignments.filter((x: any) => x.title.startsWith('Loops lab')).map((x: any) => x.id)).toEqual([a.id])
    })

    it('R2: launches leave every detached row alone: another course\'s, rows with no sessions, rows with work, and idle blank ones', async () => {
      const { dup, maxSid } = await maxHasItOpen()
      await launch(learner)
      await leftIdle(maxSid)
      // Another course's detached row, idle and blank.
      const [other] = await db.insert(schema.assignments).values({ title: 'Elsewhere', createdBy: owner.id, ltiContextId: 'ctx-B', canvasCourseId: 202 }).returning()
      const [otherSession] = await db.insert(schema.sessions).values({ userId: owner.id, assignmentId: other.id, lastSeenAt: new Date(Date.now() - 3_600_000) }).returning()
      // This course's detached row whose data an instructor deleted: no sessions at all.
      const [emptied] = await db.insert(schema.assignments).values({ title: 'Emptied', createdBy: owner.id, ltiContextId: 'ctx-A', canvasCourseId: 101 }).returning()
      // More detached rows with work than one launch looks at: they stay, and do not hide the idle one.
      const withWork: string[] = []
      for (let i = 0; i < 7; i++) {
        const [r] = await db.insert(schema.assignments).values({ title: `Worked ${i}`, createdBy: owner.id, ltiContextId: 'ctx-A', canvasCourseId: 101, createdAt: new Date(Date.now() - 86_400_000) }).returning()
        const [ws] = await db.insert(schema.sessions).values({ userId: owner.id, assignmentId: r.id, lastSeenAt: new Date(Date.now() - 3_600_000) }).returning()
        await pool.query(`insert into events (session_id, ts, source, delta, steps) values ($1, 1, 'input', 1, '[{"stepType":"replace"}]'::jsonb)`, [ws.id])
        withWork.push(r.id)
      }
      await launch(learner)
      for (const id of withWork) expect(await rowsWith(id)).toBe(1)
      expect(await rowsWith(dup.id)).toBe(1)
      expect(await sessionsWith(maxSid)).toBe(1)
      expect(await rowsWith(other.id)).toBe(1)
      expect(await sessionsWith(otherSession.id)).toBe(1)
      expect(await rowsWith(emptied.id)).toBe(1)
    })
  })

  /* ───────── 5: the code marker and "Keep this as a writing assignment" ───────── */

  describe('the code marker on a link meant for writing', () => {
    const essay = { custom_drafttrace_kind: 'code', resource_link_id: 'rl-essay-9', custom_canvas_assignment_id: '9901', resource_link_title: 'Essay 1' }

    it('F5: undecided, students see "not set up"; once kept as writing, everyone gets the writing assignment', async () => {
      const t = await launch(teacher, essay)
      expect(t.location).toMatch(/^\/instructor\/code\/[0-9a-f-]{36}\/setup$/)
      const id = t.location.split('/')[3]
      const before = await launch(learner, essay)
      expect(before.body).toMatch(/has not set up this coding assignment yet/)
      // A TA reads; only the course's instructors decide.
      await launch(ta, essay)
      const byTa = await on('code', 'post', '/assignments/:id/keep-writing', { params: { id }, user: await userByLti(ta.id) })
      expect([byTa.statusCode, byTa.body.code]).toEqual([403, 'read_only'])
      const info = await on('code', 'get', '/assignments/:id/setup', { params: { id }, user: await userByLti(teacher.id) })
      expect(info.body).toMatchObject({ keptAsWriting: false, convertible: true })
      const kept = await on('code', 'post', '/assignments/:id/keep-writing', { params: { id }, user: await userByLti(teacher.id) })
      expect([kept.statusCode, kept.body.assignment.mode]).toEqual([200, 'assignment'])
      const s1 = await launch(learner, essay)
      expect(s1.location).toBe(`/?assignment=${id}`)
      const t2 = await launch(teacher, essay)
      expect(t2.location).toBe(`/instructor/assignments/${id}`)
      // It is plain writing: students write in it, and the list shows it as writing.
      const lin = await userByLti(learner.id)
      const opened = await on('sessions', 'post', '/assignment/:assignmentId', { params: { assignmentId: id }, user: lin })
      expect(opened.statusCode).toBe(200)
      const mine = await on('assignments', 'get', '/mine', { user: lin })
      expect(mine.body.assignments.find((x: any) => x.id === id)).toMatchObject({ kind: 'writing', title: 'Essay 1' })
      expect((await on('code', 'get', '/assignments/:id/setup', { params: { id }, user: await userByLti(teacher.id) })).body).toMatchObject({ keptAsWriting: true, convertible: true })
      // Still possible to set it up as code later, while nobody has written in it (once the student has closed it).
      expect((await setup(id, { ...config, title: 'Essay 1' })).body.code).toBe('session_open')
      await leftIdle(opened.body.session.id)
      expect((await setup(id, { ...config, title: 'Essay 1' })).statusCode).toBe(200)
      expect((await launch(learner, essay)).body).toMatch(/Open in a new tab/)
    })

    it('keep-writing refuses a coding assignment, a quiz and a standalone row', async () => {
      const a = await codeFromCanvas()
      expect((await on('code', 'post', '/assignments/:id/keep-writing', { params: { id: a.id }, user: await userByLti(teacher.id) })).body.code).toBe('already_code')
      const [standalone] = await db.insert(schema.assignments).values({ title: 'Essay', createdBy: owner.id }).returning()
      expect((await on('code', 'post', '/assignments/:id/keep-writing', { params: { id: standalone.id }, user: owner })).body.code).toBe('not_lms')
    })
  })

  /* ───────── 6: the hand-off cookie lasts only as long as the browser ───────── */

  it('F6: the redeemed cookie is a browser-session cookie with the LMS attributes, and the server still ends it after 12 hours', async () => {
    const a = await codeFromCanvas()
    const page = await launch(learner)
    const before = Date.now()
    const used = await on('code', 'post', '/lms/redeem', { body: ticketOf(page.body), secure: true })
    expect(used.statusCode).toBe(303)
    expect(used.location).toBe(`/c/${a.entryToken}`)
    for (const name of ['asu_uid', 'asu_uid_claims']) {
      const o = used.cookieOptions[name]
      expect(o, name).toMatchObject({ sameSite: 'none', secure: true, httpOnly: true, signed: true })
      expect('maxAge' in o || 'expires' in o, name).toBe(false)
    }
    const exp = Number(used.cookies.asu_uid_claims.split('.')[4]) * 1000
    expect(exp - before).toBeGreaterThan(12 * 3600_000 - 5_000)
    expect(exp - before).toBeLessThanOrEqual(12 * 3600_000 + 1_000)
    // Every other issuer is unchanged: the link-entry cookie still has its lifetime.
    const created = await on('code', 'post', '/assignments', { user: owner, body: config })
    const start = await on('code', 'post', '/entry/:token/start', { params: { token: created.body.assignment.entryToken }, user: null, body: { name: 'Ann Link' } })
    expect(start.cookieOptions.asu_uid.maxAge).toBe(30 * 24 * 3600_000)
  })

  it('refuseCrossSite on the redeem path (review F6 repro): only a same-origin or header-less post goes through', async () => {
    const { refuseCrossSite } = await import('../server/middleware/sameOrigin')
    const run = (headers: Record<string, string>) => {
      let status = 0
      let passed = false
      const req: any = { method: 'POST', originalUrl: '/api/code/lms/redeem', protocol: 'https', get: (h: string) => (h === 'host' ? 'tool.example' : headers[h.toLowerCase()]) }
      const res: any = { status(n: number) { status = n; return this }, json() { return this } }
      refuseCrossSite(req, res, () => { passed = true })
      return passed ? 'next' : status
    }
    expect({
      crossSite: run({ 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }),
      sameSite: run({ 'sec-fetch-site': 'same-site', origin: 'https://other.tool.example' }),
      sameOrigin: run({ 'sec-fetch-site': 'same-origin', origin: 'https://tool.example' }),
      nullOriginNoSfs: run({ origin: 'null' }),
    }).toEqual({ crossSite: 403, sameSite: 403, sameOrigin: 'next', nullOriginNoSfs: 403 })
  })

  /* ───────── 7: smaller items ───────── */

  it('7a: the writing PATCH reads the mode under the row lock and takes only what the coding route takes', async () => {
    const t = await launch(teacher, { resource_link_id: 'rl-patch', custom_canvas_assignment_id: '5601' })
    const id = t.location.split('/').pop()!
    const tess = await userByLti(teacher.id)
    // Setup lands while the PATCH waits on the row: the PATCH then sees a coding assignment.
    const c = await pool.connect()
    try {
      await c.query('begin')
      await c.query('select id from assignments where id = $1 for update', [id])
      const patch = on('instructor', 'patch', '/assignments/:id', { params: { id }, user: tess, body: { timeLimitMin: 5 } })
      await new Promise((r) => setTimeout(r, 300))
      await c.query(`update assignments set mode = 'code' where id = $1`, [id])
      await c.query('commit')
      const r = await patch
      expect([r.statusCode, r.body.code]).toEqual([409, 'code_assignment'])
    } finally {
      c.release()
    }
    expect((await db.select().from(schema.assignments).where(eq(schema.assignments.id, id)))[0].timeLimitMin).toBeNull()
    // On a real coding assignment: publish state and the shared fields, checked as routes/code.ts checks them.
    const created = await on('code', 'post', '/assignments', { user: owner, body: config })
    const aid = created.body.assignment.id
    const patch = (body: Record<string, unknown>) => on('instructor', 'patch', '/assignments/:id', { params: { id: aid }, user: owner, body })
    expect((await patch({ published: false })).statusCode).toBe(200)
    expect((await patch({ title: 'Renamed', instructions: 'Do it.' })).body.assignment).toMatchObject({ title: 'Renamed', instructions: 'Do it.' })
    for (const body of [{ aiEnabled: true }, { aiLevel: 'coach' }, { wordTarget: 300 }, { blind: true }, { mode: 'assignment' }, { questions: [{ prompt: 'Q' }] }, { dueAt: '2031-01-01T00:00:00Z' }]) {
      const r = await patch(body)
      expect([r.statusCode, r.body.code], JSON.stringify(body)).toEqual([409, 'code_assignment'])
    }
    const window = await patch({ unlockAt: '2031-01-02T00:00:00Z', lockAt: '2031-01-01T00:00:00Z' })
    expect([window.statusCode, window.body.code]).toEqual([400, 'invalid_window'])
    const long = await patch({ instructions: 'x'.repeat(20_001) })
    expect([long.statusCode, long.body.code]).toEqual([400, 'instructions_too_long'])
    const [row] = await db.select().from(schema.assignments).where(eq(schema.assignments.id, aid))
    expect([row.aiEnabled, row.unlockAt, row.instructions]).toEqual([false, null, 'Do it.'])
  })

  it('7b: /lms/open refuses a navigation from another site before the limiter or a ticket', async () => {
    const a = await codeFromCanvas()
    const lin = await startFromCanvas(a)
    for (const site of ['cross-site', 'same-site']) {
      const r = await throughLayers('code', 'get', '/lms/open/:id', 3, { params: { id: a.id }, user: lin, headers: { 'sec-fetch-site': site } })
      expect([r.statusCode, r.passed], site).toEqual([403, 0])
      expect(Object.keys(r.headers).filter((h) => h.startsWith('ratelimit')), site).toEqual([])
      expect(handoff.ticketCount(), site).toBe(0)
    }
    for (const headers of [{ 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-site': 'none' }, {}]) {
      const r = await throughLayers('code', 'get', '/lms/open/:id', 2, { params: { id: a.id }, user: lin, headers })
      expect(r.passed, JSON.stringify(headers)).toBe(2)
    }
    const page = await on('code', 'get', '/lms/open/:id', { params: { id: a.id }, user: lin, headers: { 'sec-fetch-site': 'same-origin' } })
    expect([page.statusCode, handoff.ticketCount()]).toEqual([200, 1])
  })

  it('7c: the hand-off names an unpublished coding assignment only where its entry page would', async () => {
    const a = await codeFromCanvas({ resource_link_title: 'Secret lab' }, { ...config, title: 'Secret lab', published: false })
    const fresh = await launch(learner, { resource_link_title: 'Secret lab' })
    expect(fresh.body).toMatch(/Open in a new tab/)
    expect(fresh.body).not.toMatch(/Secret lab/)
    const lin = await userByLti(learner.id)
    const viaHome = await on('code', 'get', '/lms/open/:id', { params: { id: a.id }, user: lin })
    expect(viaHome.statusCode).toBe(200)
    expect(String(viaHome.body)).not.toMatch(/Secret lab/)
    const entry = await on('code', 'get', '/entry/:token', { params: { token: a.entryToken! }, user: lin })
    expect(entry.body.title).toBeNull()
    // Published: named.
    await db.update(schema.assignments).set({ published: 'true' }).where(eq(schema.assignments.id, a.id))
    expect((await launch(learner, { resource_link_title: 'Secret lab' })).body).toMatch(/<h1>Secret lab<\/h1>/)
    // A student with an attempt keeps seeing the name after it is unpublished again.
    const started = await on('code', 'post', '/entry/:token/start', { params: { token: a.entryToken! }, user: lin })
    expect(started.statusCode).toBe(200)
    await db.update(schema.assignments).set({ published: 'false' }).where(eq(schema.assignments.id, a.id))
    expect((await launch(learner, { resource_link_title: 'Secret lab' })).body).toMatch(/<h1>Secret lab<\/h1>/)
  })

  it('7d: an attempt in progress stays on the student list in every window state', async () => {
    const a = await codeFromCanvas()
    const lin = await startFromCanvas(a)
    const past = new Date(Date.now() - 3600_000)
    const future = new Date(Date.now() + 3600_000)
    for (const [state, set] of [
      ['open', { published: 'true' }],
      ['locked_until', { unlockAt: future }],
      ['closed', { unlockAt: null, lockAt: past }],
      ['unpublished', { lockAt: null, published: 'false' }],
    ] as const) {
      await db.update(schema.assignments).set(set).where(eq(schema.assignments.id, a.id))
      const mine = await on('assignments', 'get', '/mine', { user: lin })
      const card = mine.body.assignments.find((x: any) => x.id === a.id)
      expect(card, state).toMatchObject({ kind: 'code', state, title: 'Loops lab' })
      expect(card.attempts.map((t: any) => !!t.submittedAt), state).toEqual([false])
      // What the card's button opens: the hand-off, then the entry page, which continues.
      const open = await on('code', 'get', '/lms/open/:id', { params: { id: a.id }, user: lin })
      expect(open.statusCode, state).toBe(200)
      const resumed = await on('code', 'post', '/entry/:token/start', { params: { token: a.entryToken! }, user: lin })
      expect([resumed.statusCode, resumed.body.resumed], state).toEqual([200, true])
    }
    // Someone with no attempt does not see an unpublished one.
    await launch(learner2)
    const other = await on('assignments', 'get', '/mine', { user: await userByLti(learner2.id) })
    expect(other.body.assignments.find((x: any) => x.id === a.id)).toBeUndefined()
  })

  it('7e: the roster tells an attempt by the course staff from a student\'s', async () => {
    const a = await codeFromCanvas({}, { ...config, lmsOnly: true })
    await startFromCanvas(a)
    // The instructor tries it from the course: their launch opens the roster, their account starts here.
    const tried = await on('code', 'post', '/entry/:token/start', { params: { token: a.entryToken! }, user: await userByLti(teacher.id) })
    expect(tried.statusCode).toBe(200)
    const roster = await on('code', 'get', '/assignments/:id/attempts', { params: { id: a.id }, user: await userByLti(teacher.id) })
    expect(roster.body.attempts.map((r: any) => [r.studentName, r.identity, r.courseStaff])).toEqual([
      ['Lin Student', 'lms', false],
      ['Tess Teacher', 'lms', true],
    ])
  })

  it('deleting a quiz\'s data keeps an identity that also has a code attempt (no foreign-key failure)', async () => {
    const created = await on('code', 'post', '/assignments', { user: owner, body: config })
    const start = await on('code', 'post', '/entry/:token/start', { params: { token: created.body.assignment.entryToken }, user: null, body: { name: 'Ann Both' } })
    const ann = (await db.select().from(schema.users).where(eq(schema.users.id, start.cookies.asu_uid)))[0]
    const [quiz] = await db.insert(schema.assignments).values({
      title: 'Pop quiz', createdBy: owner.id, mode: 'quiz', timeLimitMin: 10, published: 'true', entryToken: 'quizTOKENdel', questions: [{ prompt: 'Q1' }],
    }).returning()
    const q = await on('quiz', 'post', '/:token/start', { params: { token: quiz.entryToken! }, user: ann, body: { name: 'Ann Both' } })
    expect(q.body.session.userId).toBe(ann.id)
    await pool.query(`update sessions set submitted_at = now() - interval '1 hour', last_seen_at = now() - interval '1 hour' where id = $1`, [q.body.session.id])
    const { deleteStudentData } = await import('../server/lib/dataDeletion')
    const out = await deleteStudentData({ kind: 'assignment', assignmentId: quiz.id }, owner)
    expect(out).toMatchObject({ ok: true, sessions: 1, users: 0 })
    expect((await db.select().from(schema.users).where(eq(schema.users.id, ann.id)))).toHaveLength(1)
  })

  it('7f: sessions are indexed by assignment', async () => {
    const r = await pool.query(`select indexdef from pg_indexes where tablename = 'sessions' and indexname = 'sessions_assignment_idx'`)
    expect(r.rows.map((x) => x.indexdef)).toEqual(['CREATE INDEX sessions_assignment_idx ON public.sessions USING btree (assignment_id)'])
  })
})

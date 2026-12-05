/** Opt-in real-PostgreSQL regressions. Only the named disposable loopback DB
 * is accepted; no dotenv is loaded, and other databases are untouched. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { eq } from 'drizzle-orm'
import * as schema from '../server/db/schema'
const url = process.env.DRAFTTRACE_ACCESS_TEST_URL

describe.skipIf(!url)('access and AI / disposable PostgreSQL', () => {
  let pool: pg.Pool, db: ReturnType<typeof drizzle<typeof schema>>
  let chat: typeof import('../server/routes/chat')
  let config: typeof import('../server/lib/assignmentConfig')
  let exports: typeof import('../server/lib/exportPackage')
  let student: typeof schema.users.$inferSelect, assignment: typeof schema.assignments.$inferSelect, session: typeof schema.sessions.$inferSelect
  beforeAll(async () => {
    const target = new URL(url!)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || target.pathname !== '/drafttrace_access_test') throw new Error('Disposable loopback access-test database required')
    pool = new pg.Pool({ connectionString: url, max: 5 })
    await pool.query('drop schema public cascade; create schema public')
    for (const f of (await readdir('drizzle')).filter(f => f.endsWith('.sql')).sort()) await pool.query(await readFile(`drizzle/${f}`, 'utf8'))
    db = drizzle(pool, { schema })
    vi.doMock('../server/db/client', () => ({ db, schema, pool }))
    chat = await import('../server/routes/chat')
    config = await import('../server/lib/assignmentConfig')
    exports = await import('../server/lib/exportPackage')
  }, 30000)
  beforeEach(async () => {
    await pool.query('truncate users, assignments, sessions cascade')
    ;[student] = await db.insert(schema.users).values({ handle: randomUUID(), role: 'student', name: 'Synthetic student' }).returning()
    ;[assignment] = await db.insert(schema.assignments).values({ createdBy: student.id, title: 'Synthetic quiz', mode: 'quiz', timeLimitMin: 15, questions: [{ prompt: 'Original' }] }).returning()
    ;[session] = await db.insert(schema.sessions).values({ userId: student.id, assignmentId: assignment.id }).returning()
  })
  afterAll(async () => { await pool?.end() })
  async function waiting() {
    await vi.waitFor(async () => {
      expect(Number((await pool.query("select count(*) n from pg_stat_activity where datname=current_database() and wait_event_type='Lock'")).rows[0].n)).toBeGreaterThan(0)
    })
  }
  it('does not append chat after a concurrent submit holding the session lock', async () => {
    const blocker = await pool.connect()
    await blocker.query('begin')
    await blocker.query('select id from sessions where id=$1 for update', [session.id])
    const append = chat.appendChatMessage(session.id, student.id, 'assistant', 'late')
    try {
      await waiting()
      await blocker.query('update sessions set submitted_at=now() where id=$1', [session.id])
      await blocker.query('commit')
      expect((await append).status).toBe('session_locked')
      expect((await pool.query('select count(*)::int n from chat_messages')).rows[0].n).toBe(0)
    } finally { await blocker.query('rollback'); blocker.release(); await append }
  })
  it('delivers no generated answer when a seal commits between generation and persistence', async () => {
    vi.stubEnv('ASKAI_API_KEY', 'synthetic')
    vi.stubEnv('ASKAI_MODEL', 'openrouter/free')
    vi.stubEnv('ASKAI_BASE_URL', 'https://openrouter.ai/api/v1')
    vi.stubGlobal('fetch', async () => new Response('data: {"choices":[{"delta":{"content":"Private completed answer"}}]}\n\ndata: [DONE]\n\n'))
    const original = db.transaction.bind(db)
    let transactions = 0
    const transaction = vi.spyOn(db, 'transaction').mockImplementation(async (...args: any[]) => {
      transactions++
      // The first transaction saves the question, the second loads history.
      // The third follows full provider response validation.
      if (transactions === 3) await pool.query('update sessions set submitted_at=now() where id=$1', [session.id])
      return (original as any)(...args)
    })
    const res: any = Object.assign(new EventEmitter(), {
      chunks: [] as string[], statusCode: 200, headersSent: false, destroyed: false, writableEnded: false,
      status(n: number) { this.statusCode = n; return this }, setHeader() {},
      json(value: unknown) { this.headersSent = true; this.chunks.push(JSON.stringify(value)); this.writableEnded = true; return this },
      write(value: string) { this.headersSent = true; this.chunks.push(value); return true },
      end(value = '') { this.chunks.push(value); this.writableEnded = true; return this },
    })
    try {
      await chat.handleChat({ user: student, body: { sessionId: session.id, messages: [{ role: 'user', content: 'Question' }] } } as any, res)
      expect(transactions).toBe(3)
      expect(res.statusCode).toBe(409)
      expect(res.chunks.join('')).toContain('withheld')
      expect(res.chunks.join('')).not.toContain('Private completed answer')
      expect((await pool.query("select count(*)::int n from chat_messages where role='assistant'")).rows[0].n).toBe(0)
    } finally { transaction.mockRestore(); vi.unstubAllEnvs(); vi.unstubAllGlobals() }
  })
  it('bounds a blocked transcript transaction with a database lock timeout', async () => {
    const blocker = await pool.connect()
    await blocker.query('begin')
    await blocker.query('select id from sessions where id=$1 for update', [session.id])
    try {
      await expect(chat.appendChatMessage(session.id, student.id, 'assistant', 'not saved')).rejects.toThrow()
      expect((await pool.query('select count(*)::int n from chat_messages')).rows[0].n).toBe(0)
    } finally { await blocker.query('rollback'); blocker.release() }
  }, 15000)
  it('enforces the reader ceiling on appends and reserves room for the final answer', async () => {
    await pool.query("insert into chat_messages(session_id,role,content) select $1,'user','old' from generate_series(1,1998)", [session.id])
    expect((await chat.appendChatMessage(session.id, student.id, 'user', 'last question')).status).toBe('ok')
    expect((await chat.appendChatMessage(session.id, student.id, 'assistant', 'last answer')).status).toBe('ok')
    expect((await chat.appendChatMessage(session.id, student.id, 'user', 'excess')).status).toBe('transcript_full')
    expect((await pool.query('select count(*)::int n from chat_messages')).rows[0].n).toBe(2000)
  })
  it('freezes questions after a concurrent attempt commits under the assignment lock', async () => {
    await pool.query('delete from sessions')
    const blocker = await pool.connect()
    await blocker.query('begin')
    await blocker.query('select id from assignments where id=$1 for update', [assignment.id])
    const edit = config.updateAssignmentConfig(assignment.id, { questions: [{ prompt: 'Changed' }] })
    try {
      await waiting()
      await blocker.query('insert into sessions(user_id, assignment_id) values($1,$2)', [student.id, assignment.id])
      await blocker.query('commit')
      expect((await edit).status).toBe('questions_locked')
    } finally { await blocker.query('rollback'); blocker.release(); await edit }
  })
  it('exports a real bounded session through repeatable-read size checks', async () => {
    await chat.appendChatMessage(session.id, student.id, 'user', 'Synthetic question')
    let text = ''
    for await (const part of exports.rawExport(assignment.id)) text += part
    expect(JSON.parse(text).sessions[0].chat[0].content).toBe('Synthetic question')
    const zip = await exports.buildAssignmentZip(assignment.id, 'student_name\r\nSynthetic student\r\n')
    expect(zip.subarray(0, 2).toString()).toBe('PK')
  })
  it('refuses 2001 attempts explicitly, before yielding a partial raw export', async () => {
    await pool.query('insert into sessions(user_id, assignment_id) select $1,$2 from generate_series(1,2000)', [student.id, assignment.id])
    const iterator = exports.rawExport(assignment.id)
    await expect(iterator.next()).rejects.toThrow('2000 attempts')
    await expect(exports.buildAssignmentZip(assignment.id, '')).rejects.toThrow('2000 attempts')
  })
  it('skips and lists an oversized attempt instead of failing the class export', async () => {
    await pool.query("insert into chat_messages(session_id,role,content) values($1,'user',repeat('x',17*1024*1024))", [session.id])
    let text = ''
    for await (const part of exports.rawExport(assignment.id)) text += part
    const raw = JSON.parse(text)
    expect(raw.sessions).toHaveLength(0)
    expect(raw.skipped).toEqual([expect.objectContaining({ sessionId: session.id, reason: expect.stringContaining('size limit') })])
    const zip = await exports.buildAssignmentZip(assignment.id, 'student_name\r\n')
    expect(zip.includes(Buffer.from('SKIPPED_ATTEMPTS.txt'))).toBe(true)
  })

  // Course-scoped LMS access (security audit: "first toucher owns it").
  // Needs the course_memberships migration.
  it('scopes LMS assignments to course staff, and the list query agrees with ownsAssignment', async () => {
    vi.resetModules()
    vi.stubEnv('CANVAS_BASE_URL', 'https://canvas.test')
    vi.stubEnv('CANVAS_API_TOKEN', 'synthetic')
    const fetched: string[] = []
    let canvasAssignments: unknown[] = []
    vi.stubGlobal('fetch', async (u: string) => {
      fetched.push(String(u))
      return new Response(JSON.stringify(String(u).includes('/users') ? [] : canvasAssignments), { status: 200 })
    })
    try {
      const access = await import('../server/lib/assignmentAccess')
      const instructor = (await import('../server/routes/instructor')).default as any
      const studentRoutes = (await import('../server/routes/assignments')).default as any
      const invoke = async (router: any, method: string, path: string, user: any, body: any = {}, params: any = {}) => {
        const route = router.stack.find((s: any) => s.route?.path === path && s.route.methods[method]).route
        const res: any = { statusCode: 200, body: undefined, status(n: number) { this.statusCode = n; return this }, json(b: unknown) { this.body = b; return this } }
        await route.stack.at(-1).handle({ method: method.toUpperCase(), body, params, user, query: {} }, res, () => {})
        return res
      }
      const mk = async (handle: string, role: string) => (await db.insert(schema.users).values({ handle, role, name: handle }).returning())[0]
      const teacherA = await mk('lti_teacher_a', 'instructor')
      const taA = await mk('lti_ta_a', 'instructor')
      const firstStudent = await mk('lti_first', 'instructor') // a student in A, teaches elsewhere
      const teacherB = await mk('lti_teacher_b', 'instructor')
      const stale = await mk('lti_stale', 'instructor')
      const quizOwner = await mk('instr_owner', 'instructor')
      const studentA = await mk('lti_student_a', 'student')
      const old = new Date(Date.now() - 400 * 86_400_000)
      await db.insert(schema.courseMemberships).values([
        { userId: teacherA.id, contextId: 'ctx-A', canvasCourseId: 101, role: 'instructor' },
        { userId: taA.id, contextId: 'ctx-A', canvasCourseId: null, role: 'ta' },
        { userId: firstStudent.id, contextId: 'ctx-A', canvasCourseId: 101, role: 'student' },
        { userId: firstStudent.id, contextId: 'ctx-B', canvasCourseId: 202, role: 'instructor' },
        { userId: teacherB.id, contextId: 'ctx-B', canvasCourseId: 202, role: 'instructor' },
        { userId: stale.id, contextId: 'ctx-A', canvasCourseId: 101, role: 'instructor', lastLaunchAt: old },
        { userId: studentA.id, contextId: 'ctx-A', canvasCourseId: 101, role: 'student' },
      ])
      const ins = async (v: any) => (await db.insert(schema.assignments).values(v).returning())[0]
      const launched = await ins({ title: 'Launched first by a student', createdBy: firstStudent.id, ltiResourceLinkId: 'rl-1', ltiContextId: 'ctx-A', canvasAssignmentId: 1, canvasCourseId: 101 })
      const synced = await ins({ title: 'Synced only', createdBy: firstStudent.id, canvasAssignmentId: 2, canvasCourseId: 101 })
      const ctxOnly = await ins({ title: 'Context only', createdBy: firstStudent.id, ltiResourceLinkId: 'rl-3', ltiContextId: 'ctx-A' })
      const noKey = await ins({ title: 'No course key', createdBy: teacherA.id, ltiResourceLinkId: 'rl-4' })
      const standaloneQuiz = await ins({ title: 'Essay 1', createdBy: quizOwner.id, mode: 'quiz', timeLimitMin: 10 })
      const standaloneOther = await ins({ title: 'Standalone essay', createdBy: quizOwner.id })
      const all = [launched, synced, ctxOnly, noKey, standaloneQuiz, standaloneOther]
      const users = [teacherA, taA, firstStudent, teacherB, stale, quizOwner, studentA]
      const expected: Record<string, string[]> = {
        [teacherA.id]: [launched.id, synced.id, ctxOnly.id],
        [taA.id]: [launched.id, ctxOnly.id],
        [firstStudent.id]: [],
        [teacherB.id]: [],
        [stale.id]: [],
        [quizOwner.id]: [standaloneQuiz.id, standaloneOther.id],
        [studentA.id]: [],
      }
      for (const u of users) for (const mode of ['read', 'write'] as const) {
        const listed = (await db.select({ id: schema.assignments.id }).from(schema.assignments).where(access.accessibleAssignmentsWhere(u, mode))).map((r) => r.id).sort()
        const owned: string[] = []
        for (const a of all) if (await access.ownsAssignment(u, a.id, mode)) owned.push(a.id)
        expect(listed, `${u.handle} ${mode}`).toEqual(owned.sort())
        const want = mode === 'write' && u.id === taA.id ? [] : expected[u.id]
        expect(owned, `${u.handle} ${mode}`).toEqual([...want].sort())
      }

      // The instructor home shows course rows to the course's staff, read-only to TAs.
      const home = await invoke(instructor, 'get', '/assignments', taA)
      expect(home.body.assignments.map((r: any) => [r.title, r.canEdit]).sort()).toEqual([['Context only', false], ['Launched first by a student', false]])
      const patch = await invoke(instructor, 'patch', '/assignments/:id', taA, { wordTarget: 300 }, { id: launched.id })
      expect([patch.statusCode, patch.body.code]).toEqual([403, 'read_only'])
      expect((await invoke(instructor, 'patch', '/assignments/:id', teacherA, { wordTarget: 300 }, { id: launched.id })).statusCode).toBe(200)

      // Students see their own courses' assignments and anything they already attempted.
      await db.insert(schema.sessions).values({ userId: studentA.id, assignmentId: standaloneOther.id })
      const mine = await invoke(studentRoutes, 'get', '/mine', studentA)
      expect(mine.body.assignments.map((a: any) => a.title).sort()).toEqual(['Context only', 'Launched first by a student', 'Standalone essay', 'Synced only'])
      expect((await invoke(studentRoutes, 'get', '/mine', teacherB)).body.assignments).toEqual([])

      // Canvas sync: limited to the caller's courses; never adopts a standalone quiz by title.
      expect((await invoke(instructor, 'post', '/canvas-sync', teacherB, { courseId: 101 })).statusCode).toBe(403)
      canvasAssignments = [{ id: 900, name: 'Essay 1', description: null, due_at: null, unlock_at: null, lock_at: null, published: true }]
      fetched.length = 0
      const sync = await invoke(instructor, 'post', '/canvas-sync', teacherA)
      expect(sync.body).toMatchObject({ courses: 1, synced: 1, created: 1 })
      expect(fetched.some((u) => u.includes('/courses/101/assignments'))).toBe(true)
      expect(fetched.some((u) => u.includes('/courses/202/'))).toBe(false)
      const [quizAfter] = await db.select().from(schema.assignments).where(eq(schema.assignments.id, standaloneQuiz.id))
      expect(quizAfter.canvasAssignmentId).toBeNull()
      expect(quizAfter.canvasCourseId).toBeNull()
    } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals() }
  })
})

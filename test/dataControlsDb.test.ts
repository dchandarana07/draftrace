/** Data notice stamps and staff deletion against a DISPOSABLE local
 * PostgreSQL database (same contract as test/serverIntegrity.test.ts). It
 * always runs in its own database, drafttrace_data_controls_test on loopback:
 * suites run in parallel and each resets its public schema.
 *   - DRAFTTRACE_DATA_CONTROLS_TEST_URL names that database directly; or
 *   - with only DRAFTTRACE_ACCESS_TEST_URL / DRAFTTRACE_INTEGRITY_TEST_URL set
 *     (what CI sets for the other PostgreSQL suites), the suite connects to
 *     that server, creates drafttrace_data_controls_test if it is missing, and
 *     uses it. The other suites' databases are only connected to, never changed.
 * Needs the migration that adds sessions.notice_*, users.notice_* and
 * data_deletions (server/db/schema.ts).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { eq } from 'drizzle-orm'
import * as schema from '../server/db/schema'
import { NOTICE_VERSION } from '../src/lib/dataNotice'

const ownUrl = process.env.DRAFTTRACE_DATA_CONTROLS_TEST_URL
/** A sibling disposable test database on the same server, used only to create ours. */
const sharedUrl = process.env.DRAFTTRACE_ACCESS_TEST_URL || process.env.DRAFTTRACE_INTEGRITY_TEST_URL
const DB_NAME = 'drafttrace_data_controls_test'
const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]']

/** The URL of this suite's own database, creating it beside a shared one if needed. */
async function dataControlsUrl(): Promise<string> {
  if (ownUrl) return ownUrl
  const shared = new URL(sharedUrl!)
  if (!LOOPBACK.includes(shared.hostname) || !['/drafttrace_access_test', '/drafttrace_integrity_test'].includes(shared.pathname)) {
    throw new Error('Only a disposable loopback test database server is permitted')
  }
  const admin = new pg.Pool({ connectionString: sharedUrl, max: 1 })
  try {
    await admin.query(`CREATE DATABASE ${DB_NAME}`)
  } catch (err) {
    if ((err as { code?: string }).code !== '42P04') throw err // 42P04: already exists
  } finally {
    await admin.end()
  }
  shared.pathname = `/${DB_NAME}`
  return shared.toString()
}

describe.skipIf(!ownUrl && !sharedUrl)('data notice and deletion / real PostgreSQL', () => {
  let pool: pg.Pool
  let sessions: any
  let quiz: any
  let notice: any
  let controls: any
  let owner: typeof schema.users.$inferSelect
  let other: typeof schema.users.$inferSelect
  let assignment: typeof schema.assignments.$inferSelect

  async function invoke(router: any, method: string, path: string, body = {}, params = {}, user?: any) {
    const route = router.stack.find((s: any) => s.route?.path === path && s.route.methods[method]).route
    const res: any = {
      statusCode: 200, body: undefined,
      status(n: number) { this.statusCode = n; return this },
      json(b: unknown) { this.body = b; return this },
      setHeader() {}, cookie() {},
    }
    await route.stack.at(-1).handle({ body, params, user, query: {}, secure: false }, res, () => {})
    return res
  }
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows
  const n = async (table: string, where = 'true', args: unknown[] = []) => (await q(`select count(*)::int n from ${table} where ${where}`, args))[0].n
  async function user(handle: string, extra: Record<string, unknown> = {}) {
    return (await drizzle(pool, { schema }).insert(schema.users).values({ handle, name: 'Ada Example', role: 'student', ...extra }).returning())[0]
  }
  async function sealedAttempt(u: { id: string }, a = assignment) {
    const db = drizzle(pool, { schema })
    const [s] = await db.insert(schema.sessions).values({
      userId: u.id, assignmentId: a.id, title: 'x', submittedAt: new Date(Date.now() - 3_600_000), lastSeenAt: new Date(Date.now() - 3_600_000),
    }).returning()
    await db.insert(schema.events).values({ sessionId: s.id, ts: 1, source: 'input', delta: 1, steps: [] } as any)
    await db.insert(schema.snapshots).values({ sessionId: s.id, ts: 1, content: { type: 'doc' } })
    await db.insert(schema.submissions).values({ sessionId: s.id, content: { type: 'doc' }, plainText: 'secret answer text' } as any)
    await db.insert(schema.chatMessages).values({ sessionId: s.id, role: 'user', content: 'a question' } as any)
    return s
  }

  beforeAll(async () => {
    const url = await dataControlsUrl()
    const target = new URL(url)
    if (!LOOPBACK.includes(target.hostname) || target.pathname !== `/${DB_NAME}`) {
      throw new Error('Only the disposable loopback data-controls test database is permitted')
    }
    pool = new pg.Pool({ connectionString: url, max: 5 })
    await pool.query('drop schema public cascade; create schema public')
    for (const file of (await readdir('drizzle')).filter((f) => f.endsWith('.sql')).sort()) {
      await pool.query(await readFile(`drizzle/${file}`, 'utf8'))
    }
    vi.doMock('../server/db/client', () => ({ db: drizzle(pool, { schema }), schema, pool }))
    vi.doMock('../server/lib/heavy', () => ({ runHeavy: vi.fn(async () => ({ errors: [], mismatch: null })) }))
    sessions = (await import('../server/routes/sessions')).default
    quiz = (await import('../server/routes/quiz')).default
    notice = (await import('../server/routes/notice')).default
    controls = (await import('../server/routes/dataControls')).default
  }, 30_000)
  beforeEach(async () => {
    await pool.query('truncate users, assignments, sessions, events, snapshots, sources, submissions, session_metrics, session_category_metrics, chat_messages, data_deletions cascade')
    const db = drizzle(pool, { schema })
    ;[owner] = await db.insert(schema.users).values({ handle: randomUUID(), name: 'Teacher', role: 'instructor' }).returning()
    ;[other] = await db.insert(schema.users).values({ handle: randomUUID(), name: 'Other Teacher', role: 'instructor' }).returning()
    ;[assignment] = await db.insert(schema.assignments).values({ createdBy: owner.id, title: 'Quiz', mode: 'quiz', entryToken: randomUUID(), timeLimitMin: 15, questions: [{ prompt: 'P' }] }).returning()
  })
  afterAll(async () => { if (pool) await pool.end() })

  describe('notice stamps', () => {
    it('a blind quiz records the blind protocol even if the client claims an acknowledgement', async () => {
      await q('update assignments set blind=true where id=$1', [assignment.id])
      const r = await invoke(quiz, 'post', '/:token/start', { name: 'Ada', noticeVersion: NOTICE_VERSION }, { token: assignment.entryToken })
      expect(r.statusCode).toBe(200)
      expect((await q('select notice_version, notice_mode from sessions'))[0]).toEqual({ notice_version: NOTICE_VERSION, notice_mode: 'blind_protocol' })
      expect((await q('select notice_version_acked from users where name=$1', ['Ada']))[0].notice_version_acked).toBeNull()
    })
    it('a non-blind quiz started from the notice records the acknowledgement on the identity and the attempt', async () => {
      const r = await invoke(quiz, 'post', '/:token/start', { name: 'Ada', noticeVersion: NOTICE_VERSION }, { token: assignment.entryToken })
      expect(r.statusCode).toBe(200)
      expect((await q('select notice_mode from sessions'))[0].notice_mode).toBe('acknowledged')
      expect((await q('select notice_version_acked from users where name=$1', ['Ada']))[0].notice_version_acked).toBe(NOTICE_VERSION)
    })
    it('a start without the notice is never refused, only recorded as not recorded; a resume does not restamp', async () => {
      const first = await invoke(quiz, 'post', '/:token/start', { name: 'Ada' }, { token: assignment.entryToken })
      expect(first.statusCode).toBe(200)
      expect((await q('select notice_mode from sessions'))[0].notice_mode).toBe('not_recorded')
      const [u] = await drizzle(pool, { schema }).select().from(schema.users).where(eq(schema.users.name, 'Ada'))
      const again = await invoke(quiz, 'post', '/:token/start', { name: 'Ada', noticeVersion: NOTICE_VERSION }, { token: assignment.entryToken }, u)
      expect(again.body.resumed).toBe(true)
      expect(await n('sessions')).toBe(1)
      expect((await q('select notice_mode from sessions'))[0].notice_mode).toBe('not_recorded')
    })
    it('the editor path stamps from the identity\'s server acknowledgement', async () => {
      await q('update assignments set mode=null, entry_token=null where id=$1', [assignment.id])
      const s = await user('lti_student')
      const before = await invoke(sessions, 'post', '/', { assignmentId: assignment.id }, {}, s)
      expect(before.statusCode).toBe(200)
      expect(before.body.session.noticeMode).toBe('not_recorded')
      const stale = await invoke(notice, 'post', '/ack', { version: NOTICE_VERSION + 1 }, {}, s)
      expect(stale.statusCode).toBe(409)
      expect((await invoke(notice, 'post', '/ack', { version: NOTICE_VERSION }, {}, s)).statusCode).toBe(200)
      const [fresh] = await q('select notice_version_acked from users where id=$1', [s.id])
      expect(fresh.notice_version_acked).toBe(NOTICE_VERSION)
      const after = await invoke(sessions, 'post', '/assignment/:assignmentId', {}, { assignmentId: assignment.id }, { ...s, noticeVersionAcked: NOTICE_VERSION })
      // An open attempt exists, so this resumes it untouched.
      expect(after.body.created).toBe(false)
      await q('update sessions set submitted_at=now()')
      const next = await invoke(sessions, 'post', '/assignment/:assignmentId', {}, { assignmentId: assignment.id }, { ...s, noticeVersionAcked: NOTICE_VERSION })
      expect(next.body.created).toBe(true)
      expect(next.body.session.noticeMode).toBe('acknowledged')
    })
  })

  describe('deletion', () => {
    it('only the assignment\'s instructor (or the admin) may delete; nothing changes on refusal', async () => {
      const s = await sealedAttempt(await user('quiz-aaaa'))
      const r = await invoke(controls, 'delete', '/sessions/:id', {}, { id: s.id }, other)
      expect(r.statusCode).toBe(403)
      expect(await n('sessions')).toBe(1)
    })
    it('refuses an attempt still being written, and deletes nothing', async () => {
      const u = await user('quiz-bbbb')
      const [s] = await drizzle(pool, { schema }).insert(schema.sessions).values({ userId: u.id, assignmentId: assignment.id, title: 'x', deadlineAt: new Date(Date.now() + 600_000) }).returning()
      const r = await invoke(controls, 'delete', '/sessions/:id', {}, { id: s.id }, owner)
      expect(r.statusCode).toBe(409)
      expect(r.body.code).toBe('session_active')
      expect(await n('sessions')).toBe(1)
      expect(await n('data_deletions')).toBe(0)
    })
    it('a sealed attempt goes with everything recorded under it and its orphaned anonymous identity', async () => {
      const anon = await user('quiz-cccc')
      const keep = await sealedAttempt(await user('quiz-dddd'))
      const s = await sealedAttempt(anon)
      const r = await invoke(controls, 'delete', '/sessions/:id', {}, { id: s.id }, owner)
      expect(r.statusCode).toBe(200)
      expect(r.body).toEqual({ ok: true, sessions: 1, attempts: 0, users: 1 })
      for (const t of ['events', 'snapshots', 'submissions', 'chat_messages']) expect(await n(t, 'session_id=$1', [s.id])).toBe(0)
      expect(await n('users', 'id=$1', [anon.id])).toBe(0)
      expect(await n('sessions', 'id=$1', [keep.id])).toBe(1)
      const [audit] = await q('select * from data_deletions')
      expect(audit).toMatchObject({ actor_id: owner.id, scope: 'session', sessions: 1, users: 1, session_ids: [s.id] })
      expect(JSON.stringify(audit)).not.toMatch(/Ada Example|secret answer text/)
    })
    it('a browser asking for its deleted writing attempt is told it was deleted (410), any other missing id is not found', async () => {
      const named = await user('lti_ffff')
      const s = await sealedAttempt(named)
      expect((await invoke(controls, 'delete', '/sessions/:id', {}, { id: s.id }, owner)).statusCode).toBe(200)
      const gone = await invoke(sessions, 'get', '/:id', {}, { id: s.id }, named)
      expect(gone.statusCode).toBe(410)
      expect(gone.body).toEqual({ code: 'deleted', error: expect.stringMatching(/deleted by your instructor or the site administrator/) })
      const never = await invoke(sessions, 'get', '/:id', {}, { id: randomUUID() }, named)
      expect(never.statusCode).toBe(404)
    })
    it('named accounts and anonymous identities with other attempts are kept', async () => {
      const named = await user('lti_named')
      const anon = await user('quiz-eeee')
      const [other] = await drizzle(pool, { schema }).insert(schema.assignments).values({ createdBy: owner.id, title: 'Other' }).returning()
      await sealedAttempt(anon, other)
      await sealedAttempt(anon)
      await sealedAttempt(named)
      const r = await invoke(controls, 'delete', '/assignments/:id/data', {}, { id: assignment.id }, owner)
      expect(r.body).toEqual({ ok: true, sessions: 2, attempts: 0, users: 0 })
      expect(await n('users', 'id in ($1, $2)', [named.id, anon.id])).toBe(2)
      expect(await n('assignments', 'id=$1', [assignment.id])).toBe(1)
      expect(await n('sessions', 'assignment_id=$1', [other.id])).toBe(1)
    })
  })
})

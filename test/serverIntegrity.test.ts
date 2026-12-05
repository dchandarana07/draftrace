/** Integration regressions against a DISPOSABLE local PostgreSQL database.
 * DRAFTTRACE_INTEGRITY_TEST_URL must name drafttrace_integrity_test on loopback.
 * This suite resets that database's public schema; it never loads dotenv.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import * as schema from '../server/db/schema'
import { CATEGORY_METRICS_VERSION } from '../src/lib/categoryEngine'

const url = process.env.DRAFTTRACE_INTEGRITY_TEST_URL
const heavy = vi.fn()
const empty = { type: 'doc', content: [{ type: 'paragraph' }] }
const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })

describe.skipIf(!url)('server integrity / real PostgreSQL', () => {
  let pool: pg.Pool
  let sessions: any
  let quiz: any
  let instructor: any
  let metrics: typeof import('../server/lib/metricsQueue')
  let categories: typeof import('../server/lib/categoryMetrics')
  let sweeper: typeof import('../server/lib/deadlineSweeper')
  let replay: typeof import('../server/lib/exportDoc')
  let owner: typeof schema.users.$inferSelect
  let student: typeof schema.users.$inferSelect
  let assignment: typeof schema.assignments.$inferSelect

  async function invoke(router: any, method: string, path: string, body = {}, params = {}, user = student, query = {}) {
    const route = router.stack.find((s: any) => s.route?.path === path && s.route.methods[method]).route
    const res: any = {
      statusCode: 200, body: undefined,
      status(n: number) { this.statusCode = n; return this },
      json(body: unknown) { this.body = body; return this },
      send(body: unknown) { this.body = body; return this },
      setHeader() {}, cookie() {},
    }
    await route.stack.at(-1).handle({ body, params, user, query, secure: false }, res, () => {})
    return res
  }
  async function session(extra = {}) {
    return (await drizzle(pool, { schema }).insert(schema.sessions).values({
      userId: student.id, assignmentId: assignment.id, title: 'original', ...extra,
    }).returning())[0]
  }
  async function idle() {
    await vi.waitFor(() => expect(metrics.metricsQueueDepth().active).toBe(0))
  }
  async function waitingForLock() {
    await vi.waitFor(async () => {
      const r = await pool.query("select count(*)::int n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")
      expect(r.rows[0].n).toBeGreaterThan(0)
    })
  }

  beforeAll(async () => {
    const target = new URL(url!)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || target.pathname !== '/drafttrace_integrity_test') {
      throw new Error('Only the disposable loopback integrity-test database is permitted')
    }
    pool = new pg.Pool({ connectionString: url, max: 10 })
    await pool.query('drop schema public cascade; create schema public')
    for (const file of (await readdir('drizzle')).filter((n) => n.endsWith('.sql')).sort()) {
      await pool.query(await readFile(`drizzle/${file}`, 'utf8'))
    }
    vi.doMock('../server/db/client', () => ({ db: drizzle(pool, { schema }), schema, pool }))
    vi.doMock('../server/lib/heavy', () => ({ runHeavy: heavy }))
    sessions = (await import('../server/routes/sessions')).default
    quiz = (await import('../server/routes/quiz')).default
    instructor = (await import('../server/routes/instructor')).default
    metrics = await import('../server/lib/metricsQueue')
    categories = await import('../server/lib/categoryMetrics')
    sweeper = await import('../server/lib/deadlineSweeper')
    replay = await import('../server/lib/exportDoc')
  }, 30_000)
  beforeEach(async () => {
    await idle()
    await pool.query('truncate users, assignments, sessions, events, snapshots, sources, submissions, session_metrics, session_category_metrics cascade')
    heavy.mockReset().mockResolvedValue({ errors: [], mismatch: null, stepsSkipped: 0 })
    const db = drizzle(pool, { schema })
    ;[owner] = await db.insert(schema.users).values({ handle: randomUUID(), name: 'Teacher', role: 'instructor' }).returning()
    ;[student] = await db.insert(schema.users).values({ handle: randomUUID(), name: 'Writer', role: 'student' }).returning()
    ;[assignment] = await db.insert(schema.assignments).values({ createdBy: owner.id, title: 'Quiz', mode: 'quiz', entryToken: randomUUID(), timeLimitMin: 15, questions: [{ prompt: 'Original prompt' }] }).returning()
  })
  afterAll(async () => { if (pool) { await idle(); await pool.end() } })

  it('rejects both alternate quiz creators and leaves no attempt', async () => {
    for (const mode of ['quiz', null]) {
      await pool.query('update assignments set mode=$1 where id=$2', [mode, assignment.id])
      const generic = await invoke(sessions, 'post', '/', { assignmentId: assignment.id })
      const dedicated = await invoke(sessions, 'post', '/assignment/:assignmentId', {}, { assignmentId: assignment.id })
      expect([generic.statusCode, dedicated.statusCode]).toEqual([403, 403])
      expect(generic.body.code).toBe('quiz_start_required')
    }
    expect((await pool.query('select count(*)::int n from sessions')).rows[0].n).toBe(0)
  })

  it('concurrent starts return one attempt and one template anchor', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => invoke(quiz, 'post', '/:token/start', {}, { token: assignment.entryToken })))
    expect(new Set(results.map((r) => r.body.session.id)).size).toBe(1)
    expect(new Set(results.map((r) => r.body.session.deadlineAt.getTime())).size).toBe(1)
    for (const result of results) expect(result.body.questions).toEqual([{ prompt: 'Original prompt' }])
    expect((await pool.query('select count(*)::int n from snapshots')).rows[0].n).toBe(1)
  })

  it('preserves multiple standard assignment attempts and atomically resumes an open one', async () => {
    await pool.query('update assignments set mode=null,entry_token=null where id=$1', [assignment.id])
    const first = await invoke(sessions, 'post', '/', { assignmentId: assignment.id })
    const second = await invoke(sessions, 'post', '/', { assignmentId: assignment.id })
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    expect(first.body.session.id).not.toBe(second.body.session.id)
    await pool.query('update sessions set submitted_at=now()')
    const resumed = await Promise.all(Array.from({ length: 4 }, () => invoke(sessions, 'post', '/assignment/:assignmentId', {}, { assignmentId: assignment.id })))
    expect(new Set(resumed.map((r) => r.body.session.id)).size).toBe(1)
    expect(resumed.filter((r) => r.body.created)).toHaveLength(1)
    expect(resumed.map((r) => r.body.attempt)).toEqual([3, 3, 3, 3])
  })

  it('reads questions after acquiring the assignment lock', async () => {
    const blocker = await pool.connect()
    await blocker.query('begin')
    await blocker.query('select id from assignments where id=$1 for update', [assignment.id])
    const request = invoke(quiz, 'post', '/:token/start', {}, { token: assignment.entryToken })
    try {
      await waitingForLock()
      await blocker.query('update assignments set questions=$1 where id=$2', [JSON.stringify([{ prompt: 'Replacement prompt' }]), assignment.id])
      await blocker.query('commit')
      expect((await request).statusCode).toBe(200)
      expect(JSON.stringify((await pool.query('select content from snapshots')).rows)).toContain('Replacement prompt')
      const { updateAssignmentConfig } = await import('../server/lib/assignmentConfig')
      expect((await updateAssignmentConfig(assignment.id, { questions: [{ prompt: 'Too late' }] })).status).toBe('questions_locked')
    } finally { await blocker.query('rollback'); blocker.release(); await request }
  })

  it('returns a sealed attempt after close without creating identities or attempts', async () => {
    const s = await session({ submittedAt: new Date() })
    await pool.query("update assignments set lock_at=now()-interval '1 minute' where id=$1", [assignment.id])
    const resumed = await invoke(quiz, 'post', '/:token/start', {}, { token: assignment.entryToken })
    expect(resumed.statusCode).toBe(200)
    expect(resumed.body).toMatchObject({ resumed: true, sealed: true, session: { id: s.id } })
    expect((await invoke(quiz, 'post', '/:token/start', { name: 'Someone else' }, { token: assignment.entryToken })).statusCode).toBe(403)
    expect((await invoke(quiz, 'post', '/:token/start', { name: 'Anonymous' }, { token: assignment.entryToken }, null as any)).statusCode).toBe(403)
    await pool.query('update sessions set submitted_at=null where id=$1', [s.id])
    await pool.query("update assignments set lock_at=now()-interval '16 minutes' where id=$1", [assignment.id])
    expect((await invoke(quiz, 'post', '/:token/start', {}, { token: assignment.entryToken })).statusCode).toBe(403)
    expect((await pool.query('select count(*)::int n from sessions')).rows[0].n).toBe(1)
    expect((await pool.query('select count(*)::int n from users')).rows[0].n).toBe(2)
  })

  it('admits existing-owner frozen recovery within both ingestion graces without extending the attempt', async () => {
    const deadline = new Date(Date.now() - 5 * 60_000)
    const s = await session({ deadlineAt: deadline })
    await pool.query('update assignments set lock_at=$1 where id=$2', [deadline, assignment.id])
    const recovered = await invoke(quiz, 'post', '/:token/start', {}, { token: assignment.entryToken })
    expect(recovered.statusCode).toBe(200)
    expect(recovered.body).toMatchObject({
      resumed: true, sealed: false, recoveryOnly: true,
      session: { id: s.id, deadlineAt: deadline }, questions: [{ prompt: 'Original prompt' }],
    })
    const drained = await invoke(sessions, 'post', '/:id/events', {
      events: [{ ts: deadline.getTime() - 1, clientSeq: 1, source: 'input', delta: 0, steps: [] }],
    }, { id: s.id })
    expect(drained.body.ingested).toBe(1)
    expect((await invoke(sessions, 'patch', '/:id', { title: 'extend work' }, { id: s.id })).statusCode).toBe(403)
    for (const [name, user] of [['Someone else', student], ['Writer', { ...student, id: randomUUID() }], ['Anonymous', null]]) {
      expect((await invoke(quiz, 'post', '/:token/start', { name }, { token: assignment.entryToken }, user as any)).statusCode).toBe(403)
    }
    expect((await pool.query('select deadline_at,submitted_at from sessions where id=$1', [s.id])).rows).toEqual([{ deadline_at: deadline, submitted_at: null }])
    expect((await pool.query('select count(*)::int n from sessions')).rows[0].n).toBe(1)
    expect((await pool.query('select count(*)::int n from users')).rows[0].n).toBe(2)
  })

  it.each(['assignment', 'deadline'])('refuses recovery once the %s ingestion grace expires', async (expiredGate) => {
    const s = await session({ deadlineAt: new Date(Date.now() - (expiredGate === 'deadline' ? 16 : 5) * 60_000) })
    await pool.query('update assignments set lock_at=$1 where id=$2', [new Date(Date.now() - (expiredGate === 'assignment' ? 16 : 5) * 60_000), assignment.id])
    expect((await invoke(quiz, 'post', '/:token/start', {}, { token: assignment.entryToken })).statusCode).toBe(403)
    expect((await pool.query('select submitted_at from sessions where id=$1', [s.id])).rows[0].submitted_at).toBeNull()
  })

  it('resumes, records and submits an existing attempt after a reload while the quiz is unpublished', async () => {
    const started = await invoke(quiz, 'post', '/:token/start', {}, { token: assignment.entryToken })
    const sid = started.body.session.id
    await pool.query("update assignments set published='false' where id=$1", [assignment.id])
    const resumed = await invoke(quiz, 'post', '/:token/start', {}, { token: assignment.entryToken })
    expect(resumed.statusCode).toBe(200)
    expect(resumed.body).toMatchObject({ resumed: true, sealed: false, paused: 'unpublished', session: { id: sid }, questions: [{ prompt: 'Original prompt' }] })
    const ev = { ts: Date.now(), clientSeq: 1, source: 'input', delta: 0, steps: [] }
    expect((await invoke(sessions, 'post', '/:id/events', { events: [ev] }, { id: sid })).body.ingested).toBe(1)
    // New starts stay refused: a fresh identity gets nothing.
    expect((await invoke(quiz, 'post', '/:token/start', { name: 'New' }, { token: assignment.entryToken }, null as any)).statusCode).toBe(403)
    expect((await pool.query('select count(*)::int n from sessions')).rows[0].n).toBe(1)
    expect((await pool.query('select count(*)::int n from users')).rows[0].n).toBe(2)
    const rebuilt = await replay.buildSessionDoc(sid)
    const submitted = await invoke(sessions, 'post', '/:id/submit', { content: rebuilt.content, plainText: rebuilt.plainText }, { id: sid })
    expect(submitted.statusCode).toBe(200)
  })

  it('preserves anchored evidence and deduplicates document-changing recovery retries', async () => {
    const started = await invoke(quiz, 'post', '/:token/start', {}, { token: assignment.entryToken })
    const sid = started.body.session.id
    const anchor = (await pool.query('select * from snapshots where session_id=$1', [sid])).rows
    const { getSchema } = await import('@tiptap/core')
    const { extensions } = await import('../src/editor/extensions')
    const node = getSchema(extensions).nodeFromJSON(anchor[0].content)
    const pos = node.content.size - node.lastChild!.nodeSize + 1
    const ts = Date.now() - 6 * 60_000
    const event = (text: string, from: number, clientSeq: number, timestamp: number) => ({
      ts: timestamp, source: 'input', delta: 1, clientSeq,
      steps: [{ stepType: 'replace', from, to: from, slice: { content: [{ type: 'text', text }] } }],
    })
    await invoke(sessions, 'post', '/:id/events', { events: [event('A', pos, 1, ts)] }, { id: sid })
    const prior = (await pool.query('select * from events where session_id=$1', [sid])).rows
    // Synthetic clock setup only: make this fixture's existing attempt due.
    const deadline = new Date(Date.now() - 5 * 60_000)
    await pool.query('update sessions set deadline_at=$1 where id=$2', [deadline, sid])
    await pool.query('update assignments set lock_at=$1 where id=$2', [deadline, assignment.id])
    expect((await invoke(quiz, 'post', '/:token/start', {}, { token: assignment.entryToken })).body.recoveryOnly).toBe(true)
    const tail = event('B', pos + 1, 2, ts + 1000)
    const first = await invoke(sessions, 'post', '/:id/events', { events: [tail] }, { id: sid })
    const retry = await invoke(sessions, 'post', '/:id/events', { events: [tail] }, { id: sid })
    expect(first.body).toMatchObject({ ingested: 1, duplicates: 0 })
    expect(retry.body).toMatchObject({ ingested: 0, duplicates: 1 })
    expect((await pool.query('select * from snapshots where session_id=$1', [sid])).rows).toEqual(anchor)
    expect((await pool.query('select * from events where session_id=$1 and client_seq=1', [sid])).rows).toEqual(prior)
    const stored = (await pool.query('select ts,client_seq,steps from events where session_id=$1 and client_seq=2', [sid])).rows[0]
    expect(stored).toEqual({ ts: String(tail.ts), client_seq: '2', steps: tail.steps })
    const rebuilt = await replay.buildSessionDoc(sid)
    expect(rebuilt.plainText).toContain('Original prompt')
    expect(rebuilt.plainText.trim().endsWith('AB')).toBe(true)
    expect(rebuilt.stepsSkipped).toBe(0)
    expect((await pool.query('select deadline_at,submitted_at from sessions where id=$1', [sid])).rows).toEqual([{ deadline_at: deadline, submitted_at: null }])
  })

  it.each(['patch', 'insert source', 'delete source'])('%s serializes against a concurrent seal', async (action) => {
    const s = await session()
    const source = (await pool.query("insert into sources(session_id,source_type,title) values($1,'book','original') returning id", [s.id])).rows[0]
    const blocker = await pool.connect()
    await blocker.query('begin')
    await blocker.query('select id from sessions where id=$1 for update', [s.id])
    const request = action === 'patch'
      ? invoke(sessions, 'patch', '/:id', { title: 'changed' }, { id: s.id })
      : action === 'insert source'
        ? invoke(sessions, 'post', '/:id/sources', { sourceType: 'book', title: 'new', usage: 'quoted' }, { id: s.id })
        : invoke(sessions, 'delete', '/:id/sources/:sourceId', {}, { id: s.id, sourceId: source.id })
    try {
      await waitingForLock()
      await blocker.query('update sessions set submitted_at=now() where id=$1', [s.id])
      await blocker.query('commit')
      expect((await request).statusCode).toBe(409)
      expect((await pool.query('select title from sessions where id=$1', [s.id])).rows[0].title).toBe('original')
      expect((await pool.query('select title from sources where session_id=$1', [s.id])).rows).toEqual([{ title: 'original' }])
    } finally { await blocker.query('rollback'); blocker.release(); await request }
  })

  it('limits instructor session and citation reads to assignment owners', async () => {
    const s = await session()
    const outsider = { ...owner, id: randomUUID() }
    for (const path of ['/:id', '/:id/sources']) {
      expect((await invoke(sessions, 'get', path, {}, { id: s.id }, outsider)).statusCode).toBe(403)
      expect((await invoke(sessions, 'get', path, {}, { id: s.id }, owner)).statusCode).toBe(200)
      expect((await invoke(sessions, 'get', path, {}, { id: s.id })).statusCode).toBe(200)
    }
  })

  it('rejects malformed snapshots and accepts a valid document', async () => {
    const s = await session()
    for (const body of [{ ts: 1, content: { type: 'absent' } }, { ts: 1.5, content: empty }, { ts: 1, content: { type: 'doc', content: [{ type: 'text', text: 'invalid child' }] } }]) {
      expect((await invoke(sessions, 'post', '/:id/snapshots', body, { id: s.id })).statusCode).toBe(400)
    }
    expect((await invoke(sessions, 'post', '/:id/snapshots', { ts: 1, content: doc('valid') }, { id: s.id })).statusCode).toBe(200)
    expect((await pool.query('select count(*)::int n from snapshots')).rows[0].n).toBe(1)
  })

  it('stores, replays and submits a document containing U+0000 with a same-length replacement on every path', async () => {
    const s = await session()
    const step = (from: number, text: string) => ({ stepType: 'replace', from, to: from, slice: { content: [{ type: 'text', text }] } })
    const events = [
      { ts: 1, clientSeq: 1, source: 'paste', delta: 3, steps: [step(1, 'a\0b')] },
      { ts: 2, clientSeq: 2, source: 'input', delta: 1, steps: [step(4, 'Z')] },
    ]
    // Real sessions store an empty base snapshot when they open (src/store/doc.ts);
    // the replay starts from it.
    expect((await invoke(sessions, 'post', '/:id/snapshots', { ts: 0, content: empty }, { id: s.id })).statusCode).toBe(200)
    expect((await invoke(sessions, 'post', '/:id/events', { events }, { id: s.id })).body).toMatchObject({ ingested: 2 })
    expect((await invoke(sessions, 'post', '/:id/snapshots', { ts: 3, content: doc('a\0bZ') }, { id: s.id })).statusCode).toBe(200)
    const rebuilt = await replay.buildSessionDoc(s.id)
    expect(rebuilt.stepsSkipped).toBe(0)
    expect(rebuilt.plainText).toBe('a�bZ')
    const sealed = await invoke(sessions, 'post', '/:id/submit', { content: doc('a\0bZ'), plainText: 'a\0bZ' }, { id: s.id })
    expect(sealed.statusCode).toBe(200)
    expect((await pool.query('select plain_text from submissions where session_id=$1', [s.id])).rows[0].plain_text).toBe(rebuilt.plainText)
  })

  it('rejects malformed link/image attributes at snapshot and submit without sealing', async () => {
    const s = await session()
    const malformed = [
      { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'link', marks: [{ type: 'link', attrs: { href: { bad: true } } }] }] }] },
      { type: 'doc', content: [{ type: 'image', attrs: { src: ['bad.png'] } }] },
    ]
    for (const content of malformed) {
      expect((await invoke(sessions, 'post', '/:id/snapshots', { ts: 1, content }, { id: s.id })).statusCode).toBe(400)
      expect((await invoke(sessions, 'post', '/:id/submit', { content, plainText: 'answer' }, { id: s.id })).statusCode).toBe(400)
    }
    expect((await pool.query('select submitted_at from sessions where id=$1', [s.id])).rows[0].submitted_at).toBeNull()
    expect((await pool.query('select count(*)::int n from snapshots')).rows[0].n).toBe(0)
    expect((await pool.query('select count(*)::int n from submissions')).rows[0].n).toBe(0)
    const content = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'answer', marks: [{ type: 'link', attrs: { href: '/relative' } }] }] }] }
    const accepted = await invoke(sessions, 'post', '/:id/submit', { content, plainText: 'answer' }, { id: s.id })
    expect(accepted.statusCode).toBe(200)
    expect((await pool.query('select content from submissions where session_id=$1', [s.id])).rows[0].content).toEqual(content)
  })

  it('preserves null sequence IDs as legacy events and rejects unsafe numbers atomically', async () => {
    const s = await session()
    const event = { ts: 1, source: 'input', delta: 0, steps: [], clientSeq: null }
    const result = await invoke(sessions, 'post', '/:id/events', { events: [event, event] }, { id: s.id })
    expect(result.body).toMatchObject({ ingested: 2, duplicates: 0 })
    expect((await pool.query('select client_seq from events')).rows).toEqual([{ client_seq: null }, { client_seq: null }])
    for (const invalid of [{ ...event, ts: 1e100 }, { ...event, ts: null }, { ...event, clientSeq: 1e100 }, { ...event, clientSeq: 1.5 }]) {
      const refused = await invoke(sessions, 'post', '/:id/events', { events: [event, invalid] }, { id: s.id })
      expect(refused.statusCode).toBe(400)
    }
    expect((await pool.query('select count(*)::int n from events')).rows[0].n).toBe(2)
  })

  it('recovers an earlier valid historical snapshot but marks the replay incomplete', async () => {
    const s = await session()
    await pool.query('insert into snapshots(session_id,ts,content) values($1,1,$2),($1,2,$3)', [s.id, JSON.stringify(doc('saved')), JSON.stringify({ type: 'absent' })])
    const r = await replay.buildSessionDoc(s.id)
    expect(r.plainText).toBe('saved')
    expect(r.stepsSkipped).toBe(1)
  })

  it('preserves sealed empty exports and uses the worker for unsubmitted exports', async () => {
    const s = await session({ submittedAt: new Date() })
    await pool.query('insert into submissions(session_id,content,plain_text) values($1,$2,\'\')', [s.id, JSON.stringify(empty)])
    const sealed = await invoke(sessions, 'get', '/:id/export', {}, { id: s.id }, student, { format: 'txt' })
    expect(sealed.body).toBe('Writer\nQuiz\n\n')
    expect(heavy).not.toHaveBeenCalled()
    const open = await session()
    heavy.mockRejectedValueOnce(new Error('worker unavailable'))
    await expect(invoke(sessions, 'get', '/:id/export', {}, { id: open.id }, student, { format: 'txt' })).rejects.toThrow('worker unavailable')
  })

  it.each(['exact submitted answer', ''])('returns the exact sealed document (%j) only to its owner without replay', async (plainText) => {
    const s = await session({ submittedAt: new Date() })
    const content = plainText ? doc(plainText) : empty
    await pool.query('insert into submissions(session_id,content,plain_text) values($1,$2,$3)', [s.id, JSON.stringify(content), plainText])
    await pool.query('insert into snapshots(session_id,ts,content) values($1,1,$2)', [s.id, JSON.stringify(doc('different recorded document'))])
    const records = () => Promise.all(['sessions', 'submissions', 'snapshots', 'events'].map(async table =>
      (await pool.query(`select * from ${table} where ${table === 'sessions' ? 'id' : 'session_id'}=$1`, [s.id])).rows))
    const before = await records()
    heavy.mockRejectedValue(new Error('worker must not be needed'))
    const result = await invoke(sessions, 'get', '/:id/doc', {}, { id: s.id })
    expect(result.statusCode).toBe(200)
    expect(result.body).toEqual({ content, plainText })
    expect((await invoke(sessions, 'get', '/:id/doc', {}, { id: s.id }, owner)).statusCode).toBe(404)
    expect(heavy).not.toHaveBeenCalled()
    expect(await records()).toEqual(before)
  })

  it('fails closed when a sealed session is missing its submission record', async () => {
    const s = await session({ submittedAt: new Date() })
    const result = await invoke(sessions, 'get', '/:id/doc', {}, { id: s.id })
    expect(result.statusCode).toBe(503)
    expect(result.body.code).toBe('sealed_submission_missing')
    expect(result.body.content).toBeUndefined()
    expect(heavy).not.toHaveBeenCalled()
    expect((await pool.query('select count(*)::int n from submissions')).rows[0].n).toBe(0)
  })

  it.each([false, true])('prefers a submission that commits during replay (worker fails: %s)', async (workerFails) => {
    const s = await session()
    const content = doc('sealed during request')
    heavy.mockImplementationOnce(async () => {
      const db = drizzle(pool, { schema })
      await db.transaction(async tx => {
        await tx.insert(schema.submissions).values({ sessionId: s.id, content, plainText: 'sealed during request' })
        const { eq } = await import('drizzle-orm')
        await tx.update(schema.sessions).set({ submittedAt: new Date() }).where(eq(schema.sessions.id, s.id))
      })
      if (workerFails) throw new Error('worker failed after seal')
      return { content: doc('different replay'), plainText: 'different replay', stepsSkipped: 1 }
    })
    const result = await invoke(sessions, 'get', '/:id/doc', {}, { id: s.id })
    expect(result.statusCode).toBe(200)
    expect(result.body).toEqual({ content, plainText: 'sealed during request' })
  })

  it.each([false, true])('retains unsealed worker behavior (worker fails: %s)', async (workerFails) => {
    const s = await session()
    const failure = new Error('worker unavailable')
    const content = doc('live replay')
    if (workerFails) heavy.mockRejectedValueOnce(failure)
    else heavy.mockResolvedValueOnce({ content, plainText: 'live replay', stepsSkipped: 0 })
    const request = invoke(sessions, 'get', '/:id/doc', {}, { id: s.id })
    if (workerFails) await expect(request).rejects.toBe(failure)
    else expect((await request).body).toEqual({ content, plainText: 'live replay' })
    expect(heavy).toHaveBeenCalledExactlyOnceWith('buildDoc', { sessionId: s.id })
    expect((await pool.query('select submitted_at from sessions where id=$1', [s.id])).rows[0].submitted_at).toBeNull()
    expect((await pool.query('select count(*)::int n from submissions')).rows[0].n).toBe(0)
  })

  it.each([false, true])('rejects a missing submission discovered after replay (worker fails: %s)', async (workerFails) => {
    const s = await session()
    heavy.mockImplementationOnce(async () => {
      await pool.query('update sessions set submitted_at=now() where id=$1', [s.id])
      if (workerFails) throw new Error('worker failed')
      return { content: empty, plainText: '', stepsSkipped: 0 }
    })
    const result = await invoke(sessions, 'get', '/:id/doc', {}, { id: s.id })
    expect(result.statusCode).toBe(503)
    expect(result.body.code).toBe('sealed_submission_missing')
    expect(result.body.content).toBeUndefined()
    expect((await pool.query('select count(*)::int n from submissions')).rows[0].n).toBe(0)
  })

  it('never returns an incomplete replay as an editable document or export', async () => {
    const s = await session()
    heavy.mockResolvedValue({ content: doc('partial'), plainText: 'partial', stepsSkipped: 1 })
    for (const path of ['/:id/doc', '/:id/export']) {
      const result = await invoke(sessions, 'get', path, {}, { id: s.id }, student, { format: 'txt' })
      expect(result.statusCode).toBe(503)
      expect(result.body.code).toBe('replay_incomplete')
      expect(result.body.content).toBeUndefined()
    }
  })

  it('preserves submitted metrics when a queued live refresh executes after submission', async () => {
    const { upsertSessionMetrics } = await import('../server/lib/cohort')
    const s = await session()
    const opts = { sessionId: s.id, assignmentId: assignment.id, userId: student.id }
    const read = async () => (await pool.query('select submitted from session_metrics where session_id=$1', [s.id])).rows[0].submitted
    await upsertSessionMetrics({ ...opts, submitted: null })
    expect(await read()).toBeNull()
    const submitted = new Date('2026-09-05T12:00:00.000Z')
    await upsertSessionMetrics({ ...opts, submitted })
    expect(await read()).toEqual(submitted)
    await upsertSessionMetrics({ ...opts, submitted: null })
    expect(await read()).toEqual(submitted)
    await upsertSessionMetrics(opts)
    expect(await read()).toEqual(submitted)
  })

  it('stores the same session metrics the instructor report computes, even with same-millisecond events', async () => {
    const { upsertSessionMetrics } = await import('../server/lib/cohort')
    const { computeSessionMetrics, toSessionAggregate } = await import('../src/lib/sessionMetrics')
    const s = await session()
    const typed = (text: string, at: number) => JSON.stringify([{ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'text', text }] } }])
    // Inserted (heap/id order) differently from recording order: the keystroke
    // recorded after the paste (seq 3) is stored before it.
    for (const [ts, seq, source, steps, len] of [
      [1_000, 1, 'input', typed('Hello there', 1), null],
      [3_000, 3, 'input', typed('x', 30), null],
      [3_000, 2, 'paste', '[]', 18],
      [3_200, 4, 'input', typed('y', 31), null],
    ] as const) {
      await pool.query('insert into events (session_id, ts, client_seq, source, delta, steps, pasted_text_len) values ($1,$2,$3,$4,1,$5::jsonb,$6)', [s.id, ts, seq, source, steps, len])
    }
    await upsertSessionMetrics({ sessionId: s.id, assignmentId: assignment.id, userId: student.id })
    const asEvents = (rows: any[]) => rows.map((r) => ({ id: Number(r.id), sessionId: s.id, ts: Number(r.ts), source: r.source, delta: r.delta, steps: r.steps, pastedTextLen: r.pasted_text_len }))
    // The report's order: GET /instructor/sessions/:id sorts by ts, client_seq, id.
    const report = computeSessionMetrics(asEvents((await pool.query('select * from events where session_id=$1 order by ts, client_seq, id', [s.id])).rows))
    const byId = computeSessionMetrics(asEvents((await pool.query('select * from events where session_id=$1 order by id', [s.id])).rows))
    expect(byId.wpm).not.toBe(report.wpm) // the fixture really depends on order
    const stored = (await pool.query('select * from session_metrics where session_id=$1', [s.id])).rows[0]
    const want = toSessionAggregate(report)
    expect({
      activeMs: stored.active_ms, elapsedMs: Number(stored.elapsed_ms), typedChars: stored.typed_chars, pasteChars: stored.paste_chars,
      totalChars: stored.total_chars, typedWords: stored.typed_words, pastePct: stored.paste_pct, revisions: stored.revisions,
      sittings: stored.sittings, wpm: stored.wpm,
    }).toEqual({ ...want, pastePct: expect.closeTo(want.pastePct, 6) })
  })

  it('refuses supplied incomplete provenance before changing cached categories', async () => {
    const s = await session()
    await categories.upsertCategoryMetrics({ sessionId: s.id, assignmentId: assignment.id, userId: student.id })
    const before = (await pool.query('select * from session_category_metrics order by category')).rows
    const complete = await replay.buildSessionDoc(s.id)
    await expect(categories.upsertCategoryMetrics({ sessionId: s.id, assignmentId: assignment.id, userId: student.id,
      prov: { ...complete.prov!, stepsSkipped: 1 } })).rejects.toThrow('incomplete replay')
    expect((await pool.query('select * from session_category_metrics order by category')).rows).toEqual(before)
  })

  it('refuses historical invalid snapshots at shared category persistence without rewriting them', async () => {
    const s = await session()
    await pool.query('insert into snapshots(session_id,ts,content) values($1,1,$2)', [s.id, JSON.stringify({ type: 'doc', content: [{ type: 'unknown' }] })])
    const before = (await pool.query('select * from snapshots')).rows
    await expect(categories.upsertCategoryMetrics({ sessionId: s.id, assignmentId: assignment.id, userId: student.id })).rejects.toThrow('incomplete replay')
    expect((await pool.query('select * from snapshots')).rows).toEqual(before)
    expect((await pool.query('select * from session_category_metrics')).rows).toEqual([])
  })

  it('repairs partial instructor categories through worker and reuses a complete cache', async () => {
    const s = await session()
    await pool.query("insert into session_category_metrics(session_id,category) values($1,'typed')", [s.id])
    heavy.mockImplementationOnce(async (_kind, payload) => {
      await categories.upsertCategoryMetrics(payload)
      return { errors: [] }
    })
    const response = await invoke(instructor, 'get', '/sessions/:id/versus', {}, { id: s.id }, owner)
    expect(response.statusCode).toBe(200)
    expect(heavy).toHaveBeenCalledWith('metrics', { sessionId: s.id, assignmentId: assignment.id, userId: student.id, submitted: null })
    expect((await pool.query('select * from session_category_metrics')).rows).toHaveLength(5)
    heavy.mockClear()
    expect((await invoke(instructor, 'get', '/sessions/:id/versus', {}, { id: s.id }, owner)).statusCode).toBe(200)
    expect(heavy).not.toHaveBeenCalled()
  })

  it.each(['incomplete', 'missing-output', 'unavailable'])('does not inline replay or publish partial instructor categories when worker is %s', async failure => {
    const s = await session()
    await pool.query("insert into session_category_metrics(session_id,category) values($1,'typed')", [s.id])
    const before = (await pool.query('select * from session_category_metrics')).rows
    if (failure === 'unavailable') heavy.mockRejectedValueOnce(new Error('worker unavailable'))
    else heavy.mockResolvedValueOnce({ errors: failure === 'incomplete' ? ['replay: incomplete reconstruction'] : [] })
    const request = invoke(instructor, 'get', '/sessions/:id/versus', {}, { id: s.id }, owner)
    if (failure === 'unavailable') await expect(request).rejects.toThrow('worker unavailable')
    else expect((await request).statusCode).toBe(503)
    expect((await pool.query('select * from session_category_metrics')).rows).toEqual(before)
  })

  it('rolls back every category if a later category insert fails', async () => {
    const s = await session()
    await pool.query("alter table session_category_metrics add constraint test_failure check(category <> 'internal_ai')")
    try {
      await expect(categories.upsertCategoryMetrics({ sessionId: s.id, assignmentId: assignment.id, userId: student.id })).rejects.toThrow()
      expect((await pool.query('select count(*)::int n from session_category_metrics')).rows[0].n).toBe(0)
    } finally { await pool.query('alter table session_category_metrics drop constraint test_failure') }
    await categories.upsertCategoryMetrics({ sessionId: s.id, assignmentId: assignment.id, userId: student.id })
    expect((await pool.query('select count(*)::int n from session_category_metrics')).rows[0].n).toBe(5)
  })

  it('repairs partial categories, catches worker failures, and reports exhaustion', async () => {
    const s = await session({ submittedAt: new Date() })
    await pool.query("insert into session_metrics(session_id) values($1);", [s.id])
    await pool.query("insert into session_category_metrics(session_id,category) values($1,'typed')", [s.id])
    await pool.query("insert into submissions(session_id,content,plain_text,auto_submitted) values($1,$2,'',true)", [s.id, JSON.stringify(empty)])
    heavy.mockRejectedValue(new Error('worker unavailable'))
    for (let i = 0; i < 3; i++) { expect(await metrics.repairMissingMetrics()).toBe(1); await idle() }
    expect(await metrics.repairMissingMetrics()).toBe(0)
    expect(metrics.metricsQueueDepth().degraded).toBeGreaterThan(0)
    expect(heavy).toHaveBeenCalledTimes(3)
  })

  it('does not duplicate an active metrics job or spend repair attempts on it', async () => {
    const s = await session({ submittedAt: new Date() })
    let finish!: (value: unknown) => void
    heavy.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    const job = { sessionId: s.id, assignmentId: assignment.id, userId: student.id }
    expect(metrics.enqueueMetrics(job)).toBe(true)
    expect(metrics.enqueueMetrics(job)).toBe(false)
    for (let i = 0; i < 4; i++) expect(await metrics.repairMissingMetrics()).toBe(0)
    finish({ errors: ['deliberate failure'], mismatch: null })
    await idle()
    heavy.mockResolvedValue({ errors: [], mismatch: null })
    expect(await metrics.repairMissingMetrics()).toBe(1)
    await idle()
  })

  it('passes fifty incomplete replays and seals a healthy later attempt', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `00000000-0000-0000-0000-${String(i + 1).padStart(12, '0')}`)
    for (const id of ids) await session({ id, deadlineAt: new Date(Date.now() - 20 * 60_000) })
    heavy.mockImplementation(async (kind, payload) => kind === 'metrics' ? { errors: [], mismatch: null } : {
      content: empty, plainText: '', eventCount: 0, maxEventId: 0, stepsSkipped: payload.sessionId === ids[50] ? 0 : 1,
    })
    await sweeper.sweep()
    expect((await pool.query('select count(*)::int n from submissions')).rows[0].n).toBe(0)
    await sweeper.sweep()
    expect((await pool.query('select session_id from submissions')).rows).toEqual([{ session_id: ids[50] }])
    const n = heavy.mock.calls.length
    await sweeper.sweep() // wraps at the end
    await sweeper.sweep() // failed rows remain in backoff
    expect(heavy.mock.calls.length).toBe(n)
  })

  describe('student history across assignments (versus)', () => {
    const at = (d: number) => new Date(Date.UTC(2026, 8, d, 12))
    async function seedCategories(sessionId: string) {
      // Current-engine rows, so the Versus route serves them without a recompute.
      for (const category of ['typed', 'internal_ai', 'external_attributed', 'external_unattributed', 'residual']) {
        await pool.query('insert into session_category_metrics(session_id,category,words,pct,engine_version) values($1,$2,$3,$4,$5)',
          [sessionId, category, category === 'typed' ? 120 : 0, category === 'typed' ? 1 : 0, CATEGORY_METRICS_VERSION])
      }
    }
    async function seed() {
      const db = drizzle(pool, { schema })
      await pool.query("update users set lti_user_id='canvas-7' where id=$1", [student.id])
      const [other] = await db.insert(schema.users).values({ handle: randomUUID(), name: 'Other', role: 'instructor' }).returning()
      const mk = async (createdBy: string, title: string) => (await db.insert(schema.assignments).values({ createdBy, title }).returning())[0]
      const a1 = await mk(owner.id, 'Essay 1')
      const a2 = await mk(owner.id, 'Essay 2')
      const a4 = await mk(owner.id, 'Essay 4')
      const foreign = await mk(other.id, 'Their course')
      const s1 = await session({ assignmentId: a1.id, submittedAt: at(2) })
      await session({ assignmentId: a2.id, submittedAt: at(3) })
      const s2 = await session({ assignmentId: a2.id, submittedAt: at(4) })
      await session({ assignmentId: foreign.id, submittedAt: at(9) })
      await session({ assignmentId: a4.id })
      await session({ submittedAt: at(1) }) // an earlier attempt of the viewed assignment
      await session({ assignmentId: null, submittedAt: at(5) }) // a free document
      const later = await session({ assignmentId: a4.id, submittedAt: at(20) })
      const viewed = await session({ submittedAt: at(10), title: 'Writer' })
      await seedCategories(viewed.id)
      await seedCategories(s1.id)
      await pool.query('insert into session_metrics(session_id,active_ms,typed_words,wpm,revisions) values($1,600000,200,40,10)', [s1.id])
      await pool.query("insert into chat_messages(session_id,role,content) values($1,'user','q1'),($1,'assistant','a1'),($1,'user','q2')", [s2.id])
      return { s1, s2, later, viewed }
    }

    it('lists other assignments by date, latest attempt each, only those the viewer may see, without replaying them', async () => {
      const { s1, s2, later, viewed } = await seed()
      const r = await invoke(instructor, 'get', '/sessions/:id/versus', {}, { id: viewed.id }, owner)
      expect(r.statusCode).toBe(200)
      const h = r.body.history
      expect(h.identity).toBe('persistent')
      expect(h.entries.map((e: any) => [e.sessionId, e.relation])).toEqual([
        [s1.id, 'earlier'], [s2.id, 'earlier'], [viewed.id, 'this'], [later.id, 'later'],
      ])
      expect(h.entries[2].assignmentTitle).toBe('Quiz') // the assignment, not the typed name
      expect(h.entries[0]).toMatchObject({ assignmentTitle: 'Essay 1', process: { activeMs: 600000, typedWords: 200, wpm: 40, revisionsPer100Words: 5 } })
      expect(h.entries[0].product.words).toBe(120)
      expect(h.entries[1]).toMatchObject({ attempts: 2, product: null, process: null, interaction: { askAiQuestions: 2 } })
      expect(JSON.stringify(r.body)).not.toContain('Their course')
      expect(heavy).not.toHaveBeenCalled()
    })

    it('shows an admin every assignment', async () => {
      const { viewed } = await seed()
      const [admin] = await drizzle(pool, { schema }).insert(schema.users).values({ handle: 'pilot-instructor', name: 'Admin', role: 'instructor' }).returning()
      const r = await invoke(instructor, 'get', '/sessions/:id/versus', {}, { id: viewed.id }, admin)
      expect(r.body.history.entries.map((e: any) => e.assignmentTitle)).toContain('Their course')
    })

    it('never links a quiz-link identity across assignments', async () => {
      const { viewed } = await seed()
      await pool.query("update users set handle='quiz-0a1b2c3d4e5f', lti_user_id=null where id=$1", [student.id])
      const r = await invoke(instructor, 'get', '/sessions/:id/versus', {}, { id: viewed.id }, owner)
      expect(r.body.history).toEqual({ identity: 'anonymous', entries: [], omittedEarlier: 0, omittedLater: 0 })
    })
  })

  it('a different name on another quiz gets its own identity instead of relabelling the earlier student', async () => {
    const db = drizzle(pool, { schema })
    const quizFor = async (title: string) => (await db.insert(schema.assignments).values({
      createdBy: owner.id, title, mode: 'quiz', entryToken: randomUUID(), timeLimitMin: 15, questions: [{ prompt: 'Q' }],
    }).returning())[0]
    // The identity a quiz link mints (handle quiz-…): only such an identity takes a typed
    // name. (The suite's shared student has a sign-in style handle, an account whose own
    // name a typed one never changes; see routes/quiz.ts.)
    const [student] = await db.insert(schema.users).values({ handle: `quiz-${randomUUID().slice(0, 12)}`, name: 'Writer', role: 'student' }).returning()
    // No work yet: correcting the typed name is a rename, not a new person.
    const fixed = await invoke(quiz, 'post', '/:token/start', { name: 'Writer Jones' }, { token: assignment.entryToken }, student)
    expect(fixed.body.session.userId).toBe(student.id)
    const me = { ...student, name: 'Writer Jones' }
    await pool.query('update sessions set submitted_at=now() where id=$1', [fixed.body.session.id])

    const second = await quizFor('Quiz 2')
    const other = await invoke(quiz, 'post', '/:token/start', { name: 'Someone Else' }, { token: second.entryToken }, me)
    expect(other.statusCode).toBe(200)
    expect(other.body.session.userId).not.toBe(student.id)
    expect((await pool.query('select name from users where id=$1', [student.id])).rows[0].name).toBe('Writer Jones')

    const third = await quizFor('Quiz 3')
    const same = await invoke(quiz, 'post', '/:token/start', { name: 'Writer Jones' }, { token: third.entryToken }, me)
    expect(same.body.session.userId).toBe(student.id)
  })
})

/** A student whose page reloads while the instructor has the quiz unpublished
 *  (or has moved its unlockAt forward) gets the SAME attempt back and can keep
 *  writing and submit until its own deadline. Unpublishing stops new starts
 *  only. Stub DB: no Postgres here; serverIntegrity.test.ts has the same
 *  scenario against a real database. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { quizAttemptAccess, assignmentWriteBlock, LATE_WRITE_GRACE_MS } from '../server/lib/assignmentGate'

const state = vi.hoisted(() => ({
  assignment: null as Record<string, unknown> | null,
  session: null as Record<string, unknown> | null,
  writes: [] as string[],
}))

vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const query = (rows: (table: unknown) => unknown[]) => {
    let table: unknown
    const q: Record<string, unknown> = new Proxy({}, {
      get: (_t, key) => {
        if (key === 'then') return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(rows(table)).then(ok, bad)
        if (key === 'from') return (t: unknown) => { table = t; return q }
        return () => q
      },
    })
    return q
  }
  const rows = (table: unknown) =>
    table === schema.assignments ? (state.assignment ? [state.assignment] : [])
      : table === schema.sessions ? (state.session ? [state.session] : [])
      : []
  const write = (kind: string) => (table: unknown) => {
    state.writes.push(`${kind}:${table === schema.sessions ? 'sessions' : table === schema.users ? 'users' : table === schema.snapshots ? 'snapshots' : 'other'}`)
    const chain: Record<string, unknown> = new Proxy({}, {
      get: (_t, key) => {
        if (key === 'then') return (ok: (v: unknown) => unknown) => Promise.resolve([{ id: 'new', startedAt: new Date() }]).then(ok)
        return () => chain
      },
    })
    return chain
  }
  const tx = { select: () => query(rows), insert: write('insert'), update: write('update') }
  const db = { ...tx, transaction: async (cb: (t: typeof tx) => unknown) => cb(tx) }
  return { db, schema, pool: {} }
})
vi.mock('../server/lib/heavy', () => ({ runHeavy: vi.fn() }))

type Res = { statusCode: number; body: Record<string, unknown> }
async function call(method: 'get' | 'post', path: string, opts: { body?: object; user?: object | null } = {}): Promise<Res> {
  const router = (await import('../server/routes/quiz')).default as unknown as {
    stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }>
  }
  const route = router.stack.find((l) => l.route?.path === path && l.route.methods[method])!.route!
  const res = {
    statusCode: 200, body: undefined as unknown,
    status(n: number) { this.statusCode = n; return this },
    json(b: unknown) { this.body = b; return this },
    // Renewing the cookie of the identity that already holds the attempt is
    // not a write (a resume keeps that key alive: sessionCookie.ts); a cookie
    // for any other identity is.
    // asu_uid is the braced id, asu_uid_claims the v1 claims (sessionCookie.ts).
    cookie(n: string, v: string) { if (n === 'asu_uid' ? v !== '{u1}' : !String(v).startsWith('v1.u1.')) state.writes.push('cookie'); return this },
    setHeader() {},
  }
  const user = opts.user === undefined ? { id: 'u1', name: 'Writer', handle: 'quiz-abc', role: 'student' } : opts.user
  await route.stack.at(-1)!.handle({ params: { token: 'tok' }, body: opts.body ?? {}, user, secure: false }, res, () => {})
  return res as Res
}
const start = (opts?: { body?: object; user?: object | null }) => call('post', '/:token/start', opts)
const info = (opts?: { user?: object | null }) => call('get', '/:token', opts)

const min = 60_000
const questions = [{ prompt: 'Explain the result' }]
function quiz(extra: Record<string, unknown> = {}) {
  return { id: 'a1', title: 'Quiz', entryToken: 'tok', mode: 'quiz', published: 'false', unlockAt: null, lockAt: null, timeLimitMin: 15, questions, ...extra }
}
function attempt(extra: Record<string, unknown> = {}) {
  return { id: 's1', userId: 'u1', assignmentId: 'a1', submittedAt: null, deadlineAt: new Date(Date.now() + 10 * min), startedAt: new Date(), ...extra }
}

beforeEach(() => {
  state.assignment = quiz()
  state.session = attempt()
  state.writes = []
})

describe('reload while a quiz is unpublished', { timeout: 60_000 }, () => {
  it('hands the existing attempt back, writable, with its questions and the reason', async () => {
    const r = await start()
    expect(r.statusCode).toBe(200)
    expect(r.body).toMatchObject({ resumed: true, sealed: false, paused: 'unpublished', questions, session: { id: 's1' } })
    expect(r.body.recoveryOnly).toBeUndefined()
    // Nothing is created, renamed or extended.
    expect(state.writes).toEqual([])
  })

  it('the page is told up front, so it offers the attempt instead of the waiting screen', async () => {
    const r = await info()
    expect(r.body).toMatchObject({ resumable: true, attemptAccess: 'resume', named: true, quiz: { state: 'unpublished', questions: null } })
  })

  it('the same for a quiz whose unlockAt was moved forward under a live writer', async () => {
    state.assignment = quiz({ published: null, unlockAt: new Date(Date.now() + 30 * min) })
    const r = await start()
    expect(r.body).toMatchObject({ resumed: true, sealed: false, paused: 'locked_until', questions })
    expect((await info()).body).toMatchObject({ resumable: true, attemptAccess: 'resume' })
  })

  it('a resumed page can still record and submit (the grace gate passes while paused)', () => {
    expect(assignmentWriteBlock(quiz(), 'grace')).toBeNull()
    expect(assignmentWriteBlock(quiz({ published: null, unlockAt: new Date(Date.now() + min) }), 'grace')).toBeNull()
  })

  it('an untimed attempt resumes too', async () => {
    state.session = attempt({ deadlineAt: null })
    expect((await start()).body).toMatchObject({ resumed: true, sealed: false, paused: 'unpublished' })
  })

  it('after its deadline the attempt comes back frozen for the drain only, then not at all', async () => {
    state.session = attempt({ deadlineAt: new Date(Date.now() - 5 * min) })
    const frozen = await start()
    expect(frozen.body).toMatchObject({ resumed: true, sealed: false, recoveryOnly: true, questions })
    expect(frozen.body.paused).toBeUndefined()
    expect((await info()).body).toMatchObject({ resumable: true, attemptAccess: 'recovery' })
    state.session = attempt({ deadlineAt: new Date(Date.now() - 16 * min) })
    const gone = await start()
    expect(gone.statusCode).toBe(403)
    expect(gone.body.code).toBe('unpublished')
    expect((await info()).body).toMatchObject({ resumable: false, attemptAccess: null })
  })

  it('a submitted attempt shows the done screen', async () => {
    state.session = attempt({ submittedAt: new Date() })
    expect((await start()).body).toMatchObject({ resumed: true, sealed: true })
    expect((await info()).body).toMatchObject({ resumable: false, attemptAccess: 'sealed' })
  })

  it('still refuses every NEW start, and never mints an identity or an attempt', async () => {
    state.session = null
    const fresh = await start({ body: { name: 'Writer' } })
    expect(fresh.statusCode).toBe(403)
    expect(fresh.body).toMatchObject({ code: 'unpublished', error: 'this quiz is not open right now.' })
    state.session = attempt()
    expect((await start({ body: { name: 'Someone else' } })).statusCode).toBe(403)
    expect((await start({ user: null, body: { name: 'Writer' } })).statusCode).toBe(403)
    expect(state.writes).toEqual([])
  })

  it('an unpublished quiz whose window also ran out follows the closed rule', async () => {
    state.session = attempt({ deadlineAt: null })
    state.assignment = quiz({ lockAt: new Date(Date.now() - 5 * min) })
    expect((await start()).body).toMatchObject({ recoveryOnly: true })
    state.assignment = quiz({ lockAt: new Date(Date.now() - LATE_WRITE_GRACE_MS - min) })
    expect((await start()).statusCode).toBe(403)
  })

  it('an open quiz is unchanged: the attempt resumes without a pause marker', async () => {
    state.assignment = quiz({ published: null })
    const r = await start()
    expect(r.body).toMatchObject({ resumed: true, sealed: false, questions })
    expect(r.body.paused).toBeUndefined()
    expect((await info()).body).toMatchObject({ resumable: true, attemptAccess: 'resume' })
  })

  it('a closed quiz is unchanged: frozen recovery inside both graces', async () => {
    const deadline = new Date(Date.now() - 5 * min)
    state.assignment = quiz({ published: null, lockAt: deadline })
    state.session = attempt({ deadlineAt: deadline })
    expect((await start()).body).toMatchObject({ resumed: true, sealed: false, recoveryOnly: true })
    state.assignment = quiz({ published: null, lockAt: new Date(Date.now() - 16 * min) })
    expect((await start()).statusCode).toBe(403)
  })
})

describe('quizAttemptAccess', { timeout: 60_000 }, () => {
  const now = Date.now()
  it.each([
    ['no attempt', quiz(), null, null],
    ['sealed', quiz(), attempt({ submittedAt: new Date() }), 'sealed'],
    ['paused, before deadline', quiz(), attempt(), 'resume'],
    ['paused, inside ingest grace', quiz(), attempt({ deadlineAt: new Date(now - 5 * min) }), 'recovery'],
    ['paused, past ingest grace', quiz(), attempt({ deadlineAt: new Date(now - 16 * min) }), null],
    ['closed, inside both graces', quiz({ published: null, lockAt: new Date(now - 5 * min) }), attempt({ deadlineAt: new Date(now - 5 * min) }), 'recovery'],
    ['closed, window grace over', quiz({ published: null, lockAt: new Date(now - 16 * min) }), attempt({ deadlineAt: null }), null],
    ['open', quiz({ published: null }), attempt(), null],
  ] as const)('%s', (_label, a, s, want) => {
    expect(quizAttemptAccess(a as never, s as never)).toBe(want)
  })
})

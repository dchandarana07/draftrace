/** The quiz-link identity cookie is the only key to a student's attempt, and
 *  it lives 24 h from when it was minted. A student who opened the waiting
 *  screen the day before must not lose it halfway through the quiz, so a
 *  successful start or resume renews it; a refused start does not. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readUserCookie } from '../server/lib/sessionCookie'

const state = vi.hoisted(() => ({ results: [] as unknown[] }))
vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const chain = (): unknown => new Proxy({}, {
    get: (_t, key) => key === 'then'
      ? (ok: (v: unknown) => unknown) => Promise.resolve(state.results.shift() ?? []).then(ok)
      : () => chain(),
  })
  const db = { select: () => chain(), insert: () => chain(), update: () => chain(), transaction: async (cb: (tx: unknown) => unknown) => cb(db) }
  return { schema, pool: {}, db }
})

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }
async function start(user: Record<string, unknown>) {
  const router = (await import('../server/routes/quiz')).default as unknown as { stack: Layer[] }
  const route = router.stack.find((l) => l.route?.path === '/:token/start' && l.route.methods.post)!.route!
  const res = {
    statusCode: 200, body: undefined as unknown, cookies: [] as Array<[string, string, Record<string, unknown>]>,
    status(n: number) { this.statusCode = n; return this },
    json(b: unknown) { this.body = b; return this },
    cookie(n: string, v: string, o: Record<string, unknown>) { this.cookies.push([n, v, o]) },
  }
  await route.stack.at(-1)!.handle({ method: 'POST', params: { token: 'tok123' }, body: {}, user, secure: true }, res, () => {})
  return res
}

const USER = { id: '9e000000-0000-4000-8000-000000000001', handle: 'quiz-abc', name: 'Ana Lima', role: 'student', sessionEpoch: 0 }
const QUIZ = { id: 'q1', entryToken: 'tok123', published: 'true', unlockAt: null, lockAt: null, timeLimitMin: 20, questions: [{ prompt: 'p' }] }

beforeEach(() => { state.results = [] })

describe('quiz start renews the identity cookie', { timeout: 60_000 }, () => {
  it('a resume re-issues the same identity for another 24 h', async () => {
    state.results = [[QUIZ], [{ id: 's1', userId: USER.id, submittedAt: null, deadlineAt: new Date(Date.now() + 600_000) }]]
    const res = await start(USER)
    expect(res.statusCode).toBe(200)
    const [name, , opts] = res.cookies[0]
    expect(name).toBe('asu_uid')
    expect(readUserCookie(Object.fromEntries(res.cookies.map(([n, v]) => [n, v])))).toMatchObject({ kind: 'v1', uid: USER.id, epoch: 0 })
    expect(opts).toMatchObject({ maxAge: 24 * 60 * 60 * 1000, secure: true, sameSite: 'lax' })
  })

  it('a submitted attempt renews nothing (re-posting /start cannot keep a cookie alive)', async () => {
    state.results = [[QUIZ], [{ id: 's1', userId: USER.id, submittedAt: new Date(), deadlineAt: new Date(Date.now() - 600_000) }]]
    const res = await start(USER)
    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ sealed: true })
    expect(res.cookies).toEqual([])
  })

  it('a refused start (quiz not open, no attempt) issues nothing', async () => {
    state.results = [[{ ...QUIZ, unlockAt: new Date(Date.now() + 3_600_000) }], []]
    const res = await start(USER)
    expect(res.statusCode).toBe(403)
    expect(res.cookies).toEqual([])
  })
})

/** Review finding: the renewal ran for ANY signed-in account. An instructor
 *  trying their own quiz link lost their 30-day sign-in to a 24 h cookie, and
 *  an LMS student's SameSite=None cookie became a Lax one the Canvas iframe
 *  no longer receives. Only quiz-link identities are renewed. */
describe('other accounts keep the cookie their own sign-in issued', { timeout: 60_000 }, () => {
  const INSTRUCTOR = { id: '9e000000-0000-4000-8000-000000000002', handle: 'instr_abc', name: 'Dr A', role: 'instructor', sessionEpoch: 3 }
  const LTI = { id: '9e000000-0000-4000-8000-000000000003', handle: 'lti_s_abc1234', name: 'Sam S', role: 'student', ltiUserId: 'canvas-1', sessionEpoch: 0 }
  const ADMIN = { id: '9e000000-0000-4000-8000-000000000004', handle: 'pilot-instructor', name: 'Instructor', role: 'instructor', sessionEpoch: 0 }
  const open = () => [{ id: 's1', userId: 'x', submittedAt: null, deadlineAt: new Date(Date.now() + 600_000) }]

  it.each([['an instructor', INSTRUCTOR], ['an LMS student', LTI], ['the admin', ADMIN]])('%s resuming on an open quiz gets no cookie', async (_label, user) => {
    state.results = [[QUIZ], open()]
    const res = await start(user)
    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ resumed: true, sealed: false })
    expect(res.cookies).toEqual([])
  })

  it.each([['an instructor', INSTRUCTOR], ['an LMS student', LTI]])('%s resuming on a paused quiz gets no cookie', async (_label, user) => {
    state.results = [[{ ...QUIZ, published: 'false' }], open()]
    const res = await start(user)
    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ resumed: true, sealed: false, paused: 'unpublished' })
    expect(res.cookies).toEqual([])
  })

  it('a quiz-link identity on a paused quiz is still renewed', async () => {
    state.results = [[{ ...QUIZ, published: 'false' }], open()]
    const res = await start(USER)
    expect(res.statusCode).toBe(200)
    expect(res.cookies.map(([n]) => n)).toEqual(['asu_uid', 'asu_uid_claims'])
  })
})

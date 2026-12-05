/** Review finding (B): a demo guest's cookie is short-lived like a quiz-link
 *  identity's (sessionCookie.ts), so a guest taking a quiz could lose the key
 *  to their attempt halfway through. Starting or resuming an open attempt
 *  renews a guest's cookie too; an LMS identity still never is. */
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

const QUIZ = { id: 'q1', entryToken: 'tok123', published: 'true', unlockAt: null, lockAt: null, timeLimitMin: 20, questions: [{ prompt: 'p' }] }
const open = (userId: string) => [{ id: 's1', userId, submittedAt: null, deadlineAt: new Date(Date.now() + 600_000) }]

beforeEach(() => { state.results = [] })

describe('a demo guest resuming a quiz keeps its identity', { timeout: 60_000 }, () => {
  it('a guest resuming an open attempt gets its cookie renewed', async () => {
    const GUEST = { id: '9e000000-0000-4000-8000-0000000000a1', handle: 'guest-abc123', name: 'Guest', role: 'student', sessionEpoch: 0 }
    state.results = [[QUIZ], open(GUEST.id)]
    const res = await start(GUEST)
    expect(res.statusCode).toBe(200)
    expect(res.cookies.map(([n]) => n)).toContain('asu_uid')
    expect(readUserCookie(Object.fromEntries(res.cookies.map(([n, v]) => [n, v])))).toMatchObject({ kind: 'v1', uid: GUEST.id })
  })

  it('a guest-like handle with an LMS identity is not renewed', async () => {
    const LTI = { id: '9e000000-0000-4000-8000-0000000000a2', handle: 'guest-lti', name: 'X', role: 'student', ltiUserId: 'canvas-9', sessionEpoch: 0 }
    state.results = [[QUIZ], open(LTI.id)]
    const res = await start(LTI)
    expect(res.statusCode).toBe(200)
    expect(res.cookies).toEqual([])
  })
})

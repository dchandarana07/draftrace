/** Shared browser, different name, a different quiz: the second student must
 *  get their own identity. Renaming the first one relabelled their earlier
 *  submission and joined the new work to them. Stub DB; serverIntegrity.test.ts
 *  has the same scenario against real Postgres. */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  /** Attempts of THIS quiz by the cookie identity (the unfiltered `select()`). */
  existing: [] as Array<Record<string, unknown>>,
  /** Any session at all by the cookie identity (the `select({ id })` probe). */
  anyWork: [] as Array<Record<string, unknown>>,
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
  const assignment = { id: 'a2', title: 'Quiz 2', entryToken: 'tok', mode: 'quiz', published: 'true', unlockAt: null, lockAt: null, timeLimitMin: 15, questions: [] }
  const write = (kind: string) => (table: unknown) => {
    state.writes.push(`${kind}:${table === schema.sessions ? 'sessions' : table === schema.users ? 'users' : 'other'}`)
    const chain: Record<string, unknown> = new Proxy({}, {
      get: (_t, key) => {
        if (key === 'then') return (ok: (v: unknown) => unknown) => Promise.resolve([{ id: 'new', startedAt: new Date() }]).then(ok)
        return () => chain
      },
    })
    return chain
  }
  const tx = {
    select: (fields?: unknown) => query((table) =>
      table === schema.assignments ? [assignment]
        : table === schema.sessions ? (fields ? state.anyWork : state.existing)
        : []),
    insert: write('insert'),
    update: write('update'),
  }
  return { db: { ...tx, transaction: async (cb: (t: typeof tx) => unknown) => cb(tx) }, schema, pool: {} }
})
vi.mock('../server/lib/heavy', () => ({ runHeavy: vi.fn() }))

async function start(name: string) {
  const router = (await import('../server/routes/quiz')).default as unknown as {
    stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }>
  }
  const route = router.stack.find((l) => l.route?.path === '/:token/start' && l.route.methods.post)!.route!
  const res = {
    statusCode: 200, body: undefined as unknown,
    status(n: number) { this.statusCode = n; return this },
    json(b: unknown) { this.body = b; return this },
    // Record whose identity each cookie carries (v1.<uid>.<epoch>.<iat>.<exp>):
    // the open-attempt renewal re-issues the SAME identity, a split mints a new one.
    // Read from asu_uid_claims; asu_uid itself is the same id in braces.
    cookie(name: string, value: string) { if (name === 'asu_uid_claims') state.writes.push(`cookie:${String(value).split('.')[1]}`); return this },
    setHeader() {},
  }
  const user = { id: 'u1', name: 'Ada Writer', handle: 'quiz-abc', role: 'student' }
  await route.stack.at(-1)!.handle({ params: { token: 'tok' }, body: { name }, user, secure: false }, res, () => {})
  return res as { statusCode: number; body: Record<string, unknown> }
}

beforeEach(() => {
  state.existing = []
  state.anyWork = []
  state.writes = []
})

// The first test imports the quiz router and its server modules: quick alone,
// past 5 s under a full parallel run.
describe('quiz start on a shared browser', { timeout: 30_000 }, () => {
  it('gives a different name a fresh identity when this identity already has work on another quiz', async () => {
    state.anyWork = [{ id: 'quiz-1-attempt' }]
    const r = await start('Someone Else')
    expect(r.statusCode).toBe(200)
    expect(state.writes).toContain('insert:users')
    expect(state.writes).toContain('cookie:new')
    expect(state.writes).not.toContain('cookie:u1')
    expect(state.writes).not.toContain('update:users')
  })

  it('still lets a student fix their typed name before any work exists', async () => {
    const r = await start('Ada Writer-Jones')
    expect(r.statusCode).toBe(200)
    expect(state.writes).toContain('update:users')
    expect(state.writes).not.toContain('insert:users')
    // No new identity: at most the same identity's cookie is renewed.
    expect(state.writes.filter((w) => w.startsWith('cookie:') && w !== 'cookie:u1')).toEqual([])
  })

  it('keeps the same identity for the same name', async () => {
    state.anyWork = [{ id: 'quiz-1-attempt' }]
    const r = await start('Ada Writer')
    expect(r.statusCode).toBe(200)
    expect(state.writes.filter((w) => w.endsWith(':users'))).toEqual([])
    expect(state.writes).toContain('insert:sessions')
  })
})

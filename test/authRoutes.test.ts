/** server/routes/auth.ts, driven through the router with a stand-in database:
 *  who gets an identity cookie (and in what form), and what sign-out ends. */
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readUserCookie } from '../server/lib/sessionCookie'

const fake = vi.hoisted(() => ({
  /** Results handed to each awaited query, in order. */
  results: [] as unknown[],
  /** Every query: the builder methods called, e.g. ['update', 'set', 'where']. */
  calls: [] as Array<{ ops: string[]; args: unknown[][] }>,
}))
vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const start = (op: string) => (...a: unknown[]) => {
    const rec = { ops: [op], args: [a] }
    fake.calls.push(rec)
    const chain: Record<string, unknown> = new Proxy({}, {
      get: (_t, key) => {
        if (key === 'then') {
          const next = fake.results.shift()
          return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
            (next instanceof Error ? Promise.reject(next) : Promise.resolve(next ?? [])).then(ok, bad)
        }
        return (...b: unknown[]) => { rec.ops.push(String(key)); rec.args.push(b); return chain }
      },
    })
    return chain
  }
  return { schema, pool: {}, db: { select: start('select'), insert: start('insert'), update: start('update') } }
})

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }
type Res = {
  statusCode: number; body: unknown; location: string
  cookies: Array<[string, unknown, Record<string, unknown>]>; cleared: string[]
}
async function call(method: 'get' | 'post', path: string, req: Record<string, unknown> = {}) {
  const router = (await import('../server/routes/auth')).default as unknown as { stack: Layer[] }
  const route = router.stack.find((l) => l.route?.path === path && l.route.methods[method])!.route!
  const res = {
    statusCode: 200, body: undefined as unknown, location: '', cookies: [] as Res['cookies'], cleared: [] as string[],
    status(n: number) { this.statusCode = n; return this },
    json(b: unknown) { this.body = b; return this },
    type() { return this }, send(b: unknown) { this.body = b; return this },
    redirect(to: string) { this.statusCode = 302; this.location = to },
    cookie(n: string, v: unknown, o: Record<string, unknown>) { this.cookies.push([n, v, o]) },
    clearCookie(n: string) { this.cleared.push(n) },
    setHeader() {},
  }
  await route.stack.at(-1)!.handle({ method: method.toUpperCase(), query: {}, body: {}, ip: '203.0.113.9', ...req }, res, () => {})
  return res as unknown as Res
}

const TOKEN = 'a'.repeat(40)
const USER = { id: '1d2e3f40-0000-4000-8000-000000000001', handle: 'instr_abc', role: 'instructor', name: 'Dr A', sessionEpoch: 4 }

beforeEach(() => {
  fake.results = []
  fake.calls = []
  vi.stubEnv('ADMIN_LOGIN_TOKEN', TOKEN)
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})
afterEach(() => { vi.unstubAllEnvs() })

describe('sign-in issues a versioned, expiring cookie', { timeout: 60_000 }, () => {
  it('the admin token: identity cookie under the account epoch, plus the token binding', async () => {
    const admin = { id: '1d2e3f40-0000-4000-8000-000000000002', handle: 'pilot-instructor', role: 'instructor', sessionEpoch: 0 }
    fake.results = [[admin]]
    const res = await call('post', '/admin-login', { body: { token: TOKEN } })
    expect(res.location).toBe('/instructor')
    const [name, , opts] = res.cookies.find(([n]) => n === 'asu_uid')!
    expect(name).toBe('asu_uid')
    const parsed = readUserCookie(Object.fromEntries(res.cookies.map(([n, v]) => [n, v])))
    expect(parsed).toMatchObject({ kind: 'v1', uid: admin.id, epoch: 0 })
    if (parsed?.kind !== 'v1') throw new Error('unreachable')
    expect(parsed.exp - parsed.iat).toBe(opts.maxAge)
    expect(res.cookies.some(([n]) => n === 'asu_admin')).toBe(true)
  })

  it('an instructor code: the cookie carries that account’s current epoch', async () => {
    const code = 'c'.repeat(43)
    fake.results = [[{ code: { id: 'k', revokedAt: null, codeHash: createHash('sha256').update(code).digest('hex') }, user: USER }], []]
    const res = await call('post', '/admin-login', { body: { token: code } })
    expect(res.statusCode).toBe(302)
    expect(readUserCookie(Object.fromEntries(res.cookies.map(([n, v]) => [n, v])))).toMatchObject({ uid: USER.id, epoch: 4 })
  })

  it('a revoked code or a wrong token gets no cookie', async () => {
    fake.results = [[{ code: { id: 'k', revokedAt: new Date() }, user: USER }]]
    const revoked = await call('post', '/admin-login', { body: { token: 'r'.repeat(43) } })
    expect(revoked.statusCode).toBe(403)
    expect(revoked.cookies).toEqual([])
    const short = await call('post', '/admin-login', { body: { token: 'nope' } })
    expect(short.statusCode).toBe(403)
    expect(short.cookies).toEqual([])
  })

  it('dev-login does not exist in production', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const res = await call('get', '/dev-login', { query: { handle: 'alice', role: 'instructor' } })
    expect(res.statusCode).toBe(404)
    expect(res.cookies).toEqual([])
    expect(fake.calls).toEqual([])
  })
})

describe('sign-out', { timeout: 60_000 }, () => {
  const epochBumps = () => fake.calls.filter((c) => c.ops[0] === 'update')

  it('ends the account’s cookies in every browser, not only this one', async () => {
    const res = await call('post', '/logout', { user: USER })
    expect(res.body).toEqual({ ok: true })
    expect(res.cleared).toEqual(['asu_uid', 'asu_uid_claims', 'asu_admin'])
    expect(epochBumps()).toHaveLength(1)
    expect(epochBumps()[0].ops).toEqual(['update', 'set', 'where'])
    // The update raises session_epoch (and nothing else).
    expect(Object.keys(epochBumps()[0].args[1][0] as object)).toEqual(['sessionEpoch'])
  })

  it('the shared admin account clears only this browser (co-runners stay signed in)', async () => {
    const res = await call('post', '/logout', { user: { ...USER, handle: 'pilot-instructor' } })
    expect(res.cleared).toEqual(['asu_uid', 'asu_uid_claims', 'asu_admin'])
    expect(epochBumps()).toEqual([])
  })

  it('still signs this browser out when the database is unavailable', async () => {
    fake.results = [new Error('synthetic outage')]
    const res = await call('post', '/logout', { user: USER })
    expect(res.body).toEqual({ ok: true })
    expect(res.cleared).toContain('asu_uid')
  })

  it('a signed-out visitor touches nothing', async () => {
    const res = await call('post', '/logout')
    expect(res.cleared).toContain('asu_uid')
    expect(fake.calls).toEqual([])
  })
})

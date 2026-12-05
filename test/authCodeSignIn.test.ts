/** GET /api/auth/me reports whether code sign-in exists, so the signed-out
 *  instructor page does not have to probe /api/auth/admin-login (which logs a
 *  404 on every Canvas-only view). The flag and the route share one predicate. */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../server/db/client', () => ({ db: {}, schema: {}, pool: {} }))

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }
async function call(method: 'get', path: string, user: object | null = null) {
  const router = (await import('../server/routes/auth')).default as unknown as { stack: Layer[] }
  const route = router.stack.find((l) => l.route?.path === path && l.route.methods[method])!.route!
  const res = {
    statusCode: 200, body: undefined as unknown,
    status(n: number) { this.statusCode = n; return this },
    json(b: unknown) { this.body = b; return this },
    type() { return this }, send(b: unknown) { this.body = b; return this },
  }
  await route.stack.at(-1)!.handle({ method: 'GET', query: {}, body: undefined, user }, res, () => {})
  return res as { statusCode: number; body: Record<string, unknown> }
}

const saved = process.env.ADMIN_LOGIN_TOKEN
const savedAi = { key: process.env.ASKAI_API_KEY, base: process.env.ASKAI_BASE_URL, model: process.env.ASKAI_MODEL }
const restore = (name: string, v: string | undefined) => { if (v === undefined) delete process.env[name]; else process.env[name] = v }
afterEach(() => {
  restore('ADMIN_LOGIN_TOKEN', saved)
  restore('ASKAI_API_KEY', savedAi.key); restore('ASKAI_BASE_URL', savedAi.base); restore('ASKAI_MODEL', savedAi.model)
})

describe('codeSignIn on /api/auth/me', { timeout: 60_000 }, () => {
  it.each([
    ['unset', undefined, false],
    ['too short', 'short-token', false],
    ['long enough', 'x'.repeat(32), true],
  ])('token %s', async (_label, token, want) => {
    if (token === undefined) delete process.env.ADMIN_LOGIN_TOKEN; else process.env.ADMIN_LOGIN_TOKEN = token
    const signedOut = await call('get', '/me')
    expect(signedOut.body).toEqual({ user: null, codeSignIn: want, askAiAvailable: expect.any(Boolean), demo: expect.any(Boolean), demoExample: expect.any(Boolean) })
    const signedIn = await call('get', '/me', { id: 't', handle: 'instr_t', role: 'instructor', name: 'T' })
    expect(signedIn.body.codeSignIn).toBe(want)
    // The flag never disagrees with what the route itself does.
    const form = await call('get', '/admin-login')
    expect(form.statusCode).toBe(want ? 200 : 404)
  })
})

/** askAiAvailable lets the create-quiz dialog start Ask AI at Off on a server
 *  with no provider. It shares the chat route's predicate (openRouterConfig). */
describe('askAiAvailable on /api/auth/me', { timeout: 60_000 }, () => {
  it.each([
    ['no key', {}, false],
    ['key set', { ASKAI_API_KEY: 'k' }, true],
    ['key set, non-free model', { ASKAI_API_KEY: 'k', ASKAI_MODEL: 'openai/gpt-4o' }, false],
  ])('%s', async (_label, env: Record<string, string>, want) => {
    for (const name of ['ASKAI_API_KEY', 'ASKAI_BASE_URL', 'ASKAI_MODEL']) restore(name, env[name])
    expect((await call('get', '/me')).body.askAiAvailable).toBe(want)
    expect((await call('get', '/me', { id: 't', handle: 'instr_t', role: 'instructor', name: 'T' })).body.askAiAvailable).toBe(want)
  })
})

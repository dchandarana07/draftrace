/**
 * The public demo switch (DEMO_ENABLED, default off) and GET /api/demo/try's
 * refusal to replace a real identity. Driven through a real Express app on a
 * local port with a stand-in database that records every guest it mints.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import cookieParser from 'cookie-parser'
import { request, type Server } from 'node:http'

const minted = vi.hoisted(() => ({ users: [] as Array<Record<string, unknown>> }))
vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  return {
    schema,
    pool: {},
    db: {
      insert: () => ({
        values: (v: Record<string, unknown>) => ({
          returning: async () => {
            const user = { id: `00000000-0000-4000-8000-${String(minted.users.length + 1).padStart(12, '0')}`, sessionEpoch: 0, ...v }
            minted.users.push(user)
            return [user]
          },
        }),
      }),
    },
  }
})

let PORT = 0
let server: Server
let current: Record<string, unknown> | undefined

beforeAll(async () => {
  const demo = (await import('../server/routes/demo')).default
  const auth = (await import('../server/routes/auth')).default
  const app = express()
  app.use(cookieParser('test-secret'))
  app.use((req, _res, next) => { (req as { user?: unknown }).user = current; next() })
  app.use('/api/demo', demo)
  app.use('/api/auth', auth)
  await new Promise<void>((ok) => { server = app.listen(0, '127.0.0.1', () => ok()) })
  PORT = (server.address() as import('node:net').AddressInfo).port
})
afterAll(async () => { await new Promise((ok) => server.close(ok)) })
afterEach(() => {
  vi.unstubAllEnvs()
  minted.users = []
  current = undefined
})

const get = (path: string) => fetch(`http://127.0.0.1:${PORT}${path}`, { redirect: 'manual' })
const setsIdentity = (res: Response) => (res.headers.get('set-cookie') ?? '').includes('asu_uid')

describe('demoEnabled', () => {
  it('is off by default, on only with DEMO_ENABLED=1, never with PILOT_MODE=1', async () => {
    const { demoEnabled, demoExampleEnabled } = await import('../server/routes/demo')
    expect(demoEnabled({})).toBe(false)
    expect(demoEnabled({ DEMO_ENABLED: '' })).toBe(false)
    for (const on of ['1', 'true', 'on', 'yes', ' 1 ']) expect(demoEnabled({ DEMO_ENABLED: on })).toBe(true)
    for (const off of ['0', 'false', 'off', 'no', ' 0 ', 'maybe']) expect(demoEnabled({ DEMO_ENABLED: off })).toBe(false)
    expect(demoEnabled({ PILOT_MODE: '1' })).toBe(false)
    expect(demoEnabled({ PILOT_MODE: '1', DEMO_ENABLED: '1' })).toBe(false)
    expect(demoExampleEnabled({})).toBe(false)
    expect(demoExampleEnabled({ DEMO_SESSION_ID: 'abc' })).toBe(false)
    expect(demoExampleEnabled({ DEMO_SESSION_ID: 'abc', DEMO_ENABLED: '1' })).toBe(true)
  })
})

describe('demoContactEmail', () => {
  it('is the configured address only while the demo is on; none is built in', async () => {
    const { demoContactEmail } = await import('../server/routes/demo')
    expect(demoContactEmail({ DEMO_ENABLED: '1' })).toBeNull()
    expect(demoContactEmail({ DEMO_ENABLED: '1', DEMO_CONTACT_EMAIL: ' team@example.edu ' })).toBe('team@example.edu')
    expect(demoContactEmail({ DEMO_CONTACT_EMAIL: 'team@example.edu' })).toBeNull()
    expect(demoContactEmail({ DEMO_ENABLED: '1', PILOT_MODE: '1', DEMO_CONTACT_EMAIL: 'team@example.edu' })).toBeNull()
    for (const bad of ['not-an-address', 'a@b', 'a@b.c?cc=x@y.z', 'a b@c.d', '<a@b.c>']) {
      expect(demoContactEmail({ DEMO_ENABLED: '1', DEMO_CONTACT_EMAIL: bad })).toBeNull()
    }
  })
})

describe('GET /api/auth/me reports the demo', { timeout: 30_000 }, () => {
  it('DEMO_ENABLED=1: demo on, example only with DEMO_SESSION_ID', async () => {
    vi.stubEnv('DEMO_ENABLED', '1')
    vi.stubEnv('PILOT_MODE', undefined as unknown as string)
    vi.stubEnv('DEMO_SESSION_ID', undefined as unknown as string)
    expect(await (await get('/api/auth/me')).json()).toMatchObject({ user: null, demo: true, demoExample: false })
    vi.stubEnv('DEMO_SESSION_ID', '11111111-1111-4111-8111-111111111111')
    expect(await (await get('/api/auth/me')).json()).toMatchObject({ demo: true, demoExample: true })
  })
  it('unset or 0: demo off, no example, and the routes are gone', async () => {
    vi.stubEnv('DEMO_ENABLED', undefined as unknown as string)
    vi.stubEnv('DEMO_SESSION_ID', '11111111-1111-4111-8111-111111111111')
    expect(await (await get('/api/auth/me')).json()).toMatchObject({ demo: false, demoExample: false })
    vi.stubEnv('DEMO_ENABLED', '0')
    vi.stubEnv('DEMO_SESSION_ID', '11111111-1111-4111-8111-111111111111')
    expect(await (await get('/api/auth/me')).json()).toMatchObject({ demo: false, demoExample: false })
    const tried = await get('/api/demo/try')
    expect(tried.status).toBe(404)
    expect(setsIdentity(tried)).toBe(false)
    expect((await get('/api/demo/launch')).status).toBe(404)
    expect(minted.users).toHaveLength(0)
  })
  it('PILOT_MODE=1: demo off', async () => {
    vi.stubEnv('PILOT_MODE', '1')
    expect(await (await get('/api/auth/me')).json()).toMatchObject({ demo: false, demoExample: false })
    expect((await get('/api/demo/try')).status).toBe(404)
  })
})

describe('GET /api/demo/try never replaces a real identity', { timeout: 30_000 }, () => {
  beforeEach(() => { vi.stubEnv('DEMO_ENABLED', '1') })
  it('an anonymous visitor still gets a guest (today’s demo)', async () => {
    const res = await get('/api/demo/try')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/write')
    expect(setsIdentity(res)).toBe(true)
    expect(minted.users).toHaveLength(1)
    expect(String(minted.users[0].handle)).toMatch(/^guest-/)
    const client = await get('/api/demo/try?nav=client')
    expect(await client.json()).toEqual({ to: '/write' })
  })

  it.each([
    ['an LTI student', { id: 'u1', handle: 'lti_abc_1234567', role: 'student', ltiUserId: 'abc' }],
    ['a quiz-link student mid-attempt', { id: 'u2', handle: 'quiz-abc', role: 'student' }],
    ['a code-sign-in instructor', { id: 'u3', handle: 'instr_abc', role: 'instructor' }],
    ['the shared admin', { id: 'u4', handle: 'pilot-instructor', role: 'instructor' }],
  ])('%s keeps who they are (link and client fetch)', async (_label, user) => {
    current = user
    const link = await get('/api/demo/try')
    expect(link.status).toBe(302)
    expect(link.headers.get('location')).toBe('/')
    expect(setsIdentity(link)).toBe(false)
    const client = await get('/api/demo/try?nav=client')
    expect(client.status).toBe(200)
    expect(await client.json()).toMatchObject({ to: '/' })
    expect(setsIdentity(client)).toBe(false)
    expect(minted.users).toHaveLength(0)
  })

  it('a guest is replaced only by the chooser’s own “start over”, never by a plain link', async () => {
    current = { id: 'g1', handle: 'guest-0123456789ab', role: 'student' }
    const link = await get('/api/demo/try')
    expect(link.headers.get('location')).toBe('/')
    expect(setsIdentity(link)).toBe(false)
    expect(minted.users).toHaveLength(0)
    // fetch() will not send Sec-Fetch-Mode itself, so a raw request plays the browser's link.
    const disguised = await new Promise<import('node:http').IncomingMessage>((ok, bad) => {
      request({ host: '127.0.0.1', port: PORT, path: '/api/demo/try?nav=client', headers: { 'sec-fetch-mode': 'navigate' } }, ok).on('error', bad).end()
    })
    disguised.resume()
    expect(disguised.headers.location).toBe('/')
    expect(String(disguised.headers['set-cookie'] ?? '')).not.toContain('asu_uid')
    expect(minted.users).toHaveLength(0)
    const startOver = await get('/api/demo/try?nav=client')
    expect(await startOver.json()).toEqual({ to: '/write' })
    expect(setsIdentity(startOver)).toBe(true)
    expect(minted.users).toHaveLength(1)
  })
})

/** LTI 1.1 launch authentication (server/routes/lti.ts): the OAuth 1.0a
 *  checks that decide whether a POST may mint a signed-in identity at all.
 *  What a verified launch then does (membership, assignment binding) is
 *  covered elsewhere; here every launch is a course-navigation launch and the
 *  database stand-in answers every query with the same user row. */
import crypto from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readUserCookie } from '../server/lib/sessionCookie'

const USER = { id: '1a2b3c4d-0000-4000-8000-000000000011', handle: 'lti_s_abcdef0', name: 'Sam Student', role: 'student', ltiUserId: 'canvas-user-1', sessionEpoch: 0 }
vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const chain = (): unknown => new Proxy({}, {
    get: (_t, key) => key === 'then'
      ? (ok: (v: unknown) => unknown) => Promise.resolve([USER]).then(ok)
      : () => chain(),
  })
  return { schema, pool: {}, db: new Proxy({}, { get: () => () => chain() }) }
})

const KEY = 'oauth-test-key'
const SECRET = 'oauth-test-secret'
const HOST = 'tool.example'
const LAUNCH = `https://${HOST}/api/lti/launch`

const enc = (s: string) => encodeURIComponent(s).replace(/[!*'()]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
function form(over: Record<string, string> = {}, secret = SECRET): Buffer {
  const p: Record<string, string> = {
    lti_message_type: 'basic-lti-launch-request',
    lti_version: 'LTI-1p0',
    oauth_consumer_key: KEY,
    oauth_nonce: crypto.randomUUID(),
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_version: '1.0',
    user_id: USER.ltiUserId,
    roles: 'Learner',
    lis_person_name_full: USER.name,
    ...over,
  }
  const norm = Object.keys(p).sort().map((k) => `${enc(k)}=${enc(p[k])}`).join('&')
  p.oauth_signature = crypto.createHmac('sha1', `${enc(secret)}&`).update(`POST&${enc(LAUNCH)}&${enc(norm)}`).digest('base64')
  return Buffer.from(new URLSearchParams(p).toString())
}

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }
async function loadLaunch(env: Record<string, string | undefined>) {
  vi.resetModules()
  vi.unstubAllEnvs()
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v as string)
  const router = (await import('../server/routes/lti')).default as unknown as { stack: Layer[] }
  const handle = router.stack.find((l) => l.route?.path === '/launch')!.route!.stack.at(-1)!.handle
  return async (body: Buffer) => {
    const res = {
      statusCode: 200, body: '' as unknown, location: '', cookies: [] as Array<[string, string, Record<string, unknown>]>,
      status(n: number) { this.statusCode = n; return this },
      send(b: unknown) { this.body = b; return this },
      json(b: unknown) { this.body = b; return this },
      setHeader() {},
      cookie(n: string, v: string, o: Record<string, unknown>) { this.cookies.push([n, v, o]) },
      redirect(to: string) { this.statusCode = 302; this.location = to },
    }
    await handle({ body, protocol: 'https', get: () => HOST, originalUrl: '/api/lti/launch', secure: true }, res)
    return res
  }
}

beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('LTI 1.1 OAuth', { timeout: 60_000 }, () => {
  const env = { LTI_CONSUMER_KEY: KEY, LTI_SHARED_SECRET: SECRET, LTI_LAUNCH_URL: LAUNCH, NODE_ENV: 'test', CANVAS_BASE_URL: '', CANVAS_API_TOKEN: '' }

  it('a correctly signed launch signs the user in with an expiring in-iframe cookie', async () => {
    const launch = await loadLaunch(env)
    const res = await launch(form())
    expect(res.statusCode).toBe(302)
    const [name, , opts] = res.cookies[0]
    expect(name).toBe('asu_uid')
    expect(readUserCookie(Object.fromEntries(res.cookies.map(([n, v]) => [n, v])))).toMatchObject({ kind: 'v1', uid: USER.id })
    expect(opts).toMatchObject({ sameSite: 'none', secure: true, httpOnly: true, signed: true })
  })

  it('a captured launch cannot be replayed', async () => {
    const launch = await loadLaunch(env)
    const body = form()
    expect((await launch(body)).statusCode).toBe(302)
    const again = await launch(body)
    expect(again.statusCode).toBe(401)
    expect(again.body).toBe('Replayed nonce')
    expect(again.cookies).toEqual([])
  })

  it('a forged launch does not use up the nonce (recorded only after the signature checks out)', async () => {
    const launch = await loadLaunch(env)
    const nonce = crypto.randomUUID()
    const forged = await launch(form({ oauth_nonce: nonce }, 'wrong-secret'))
    expect(forged.statusCode).toBe(401)
    expect(forged.body).toBe('Invalid LTI signature')
    expect((await launch(form({ oauth_nonce: nonce }))).statusCode).toBe(302)
  })

  it('a signed launch whose fields were changed in transit is refused', async () => {
    const launch = await loadLaunch(env)
    const tampered = Buffer.from(form().toString().replace('roles=Learner', 'roles=Instructor'))
    const res = await launch(tampered)
    expect(res.statusCode).toBe(401)
    expect(res.cookies).toEqual([])
  })

  it.each([
    ['an old timestamp', { oauth_timestamp: String(Math.floor(Date.now() / 1000) - 11 * 60) }, 'Stale or invalid timestamp'],
    ['a future timestamp', { oauth_timestamp: String(Math.floor(Date.now() / 1000) + 11 * 60) }, 'Stale or invalid timestamp'],
    ['an unknown consumer key', { oauth_consumer_key: 'someone-else' }, 'Unknown consumer key'],
    ['an oversized nonce', { oauth_nonce: 'n'.repeat(257) }, 'Missing or invalid nonce'],
  ])('refuses %s', async (_label, over, message) => {
    const launch = await loadLaunch(env)
    const res = await launch(form(over))
    expect(res.statusCode).toBe(401)
    expect(res.body).toBe(message)
    expect(res.cookies).toEqual([])
  })

  it('production refuses every launch while the public dev credentials are configured', async () => {
    const launch = await loadLaunch({ ...env, NODE_ENV: 'production', LTI_CONSUMER_KEY: undefined, LTI_SHARED_SECRET: undefined })
    const devSigned = (() => {
      const p: Record<string, string> = { lti_message_type: 'basic-lti-launch-request', oauth_consumer_key: 'asu-writer-dev', oauth_nonce: 'x', oauth_timestamp: String(Math.floor(Date.now() / 1000)), user_id: 'u' }
      return Buffer.from(new URLSearchParams(p).toString())
    })()
    const res = await launch(devSigned)
    expect(res.statusCode).toBe(503)
    expect(res.cookies).toEqual([])
  })
})

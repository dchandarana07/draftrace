/**
 * GET /api/lti/config tells an admin the truth: ok is false whenever launches
 * are refused, the public dev key is never shown as configured, the secret is
 * never reported, and what is missing is listed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../server/db/client', async () => ({ schema: await import('../server/db/schema'), db: {}, pool: {} }))

async function config(env: Record<string, string | undefined>) {
  vi.resetModules()
  for (const k of ['NODE_ENV', 'LTI_CONSUMER_KEY', 'LTI_SHARED_SECRET', 'LTI_LAUNCH_URL', 'LTI_APP_BASE']) vi.stubEnv(k, env[k] as string)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const router = (await import('../server/routes/lti')).default as unknown as {
    stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }>
  }
  const route = router.stack.find((l) => l.route?.path === '/config' && l.route.methods.get)!.route!
  const res = { body: undefined as unknown, json(b: unknown) { this.body = b; return this }, setHeader() {} }
  await route.stack.at(-1)!.handle({}, res, () => {})
  return res.body as Record<string, unknown>
}
afterEach(() => { vi.unstubAllEnvs() })

describe('/api/lti/config', { timeout: 60_000 }, () => {
  it('production with no credentials: refused, not ok, and says why', async () => {
    const c = await config({ NODE_ENV: 'production' })
    expect(c).toMatchObject({ ok: false, launches: 'refused', consumerKey: null, launchUrl: null })
    expect((c.problems as string[]).join(' ')).toMatch(/LTI_CONSUMER_KEY is not set.*LTI_SHARED_SECRET is not set.*LTI_LAUNCH_URL.*LTI_APP_BASE/)
    expect(JSON.stringify(c)).not.toContain('asu-writer-dev')
  })
  it('production with the public dev defaults: refused, and the default key is not echoed', async () => {
    const c = await config({ NODE_ENV: 'production', LTI_CONSUMER_KEY: 'asu-writer-dev', LTI_SHARED_SECRET: 'asu-writer-dev-secret', LTI_LAUNCH_URL: 'https://t/api/lti/launch', LTI_APP_BASE: 'https://t' })
    expect(c).toMatchObject({ ok: false, launches: 'refused', consumerKey: null })
    expect(c.problems).toEqual([
      'LTI_CONSUMER_KEY is still the public development default.',
      'LTI_SHARED_SECRET is still the public development default.',
    ])
    expect(JSON.stringify(c)).not.toContain('asu-writer-dev')
  })
  it('production fully configured: ok, the key shown, the secret never', async () => {
    const c = await config({ NODE_ENV: 'production', LTI_CONSUMER_KEY: 'school-key', LTI_SHARED_SECRET: 'very-secret-value', LTI_LAUNCH_URL: 'https://t/api/lti/launch', LTI_APP_BASE: 'https://t' })
    expect(c).toMatchObject({ ok: true, launches: 'accepted', consumerKey: 'school-key', launchUrl: 'https://t/api/lti/launch', problems: [] })
    expect(JSON.stringify(c)).not.toContain('very-secret-value')
  })
  it('development with defaults: accepted (the sandbox works) but flagged as development only', async () => {
    const c = await config({ NODE_ENV: 'development' })
    expect(c).toMatchObject({ ok: true, launches: 'accepted', mode: 'development', consumerKey: null })
    expect(String(c.note)).toMatch(/Development only/)
  })
})

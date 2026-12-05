/** server/lib/canvasSync.ts against an unreachable or unhappy Canvas: every
 *  failure comes back as a value (never a throw into the launch path), writes
 *  nothing, and never repeats the API token. Which rows a successful sync
 *  creates or adopts is covered by the LMS suites. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const writes = vi.hoisted(() => ({ n: 0 }))
vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const chain = (): unknown => new Proxy({}, {
    get: (_t, key) => key === 'then' ? (ok: (v: unknown) => unknown) => Promise.resolve([]).then(ok) : () => chain(),
  })
  const write = () => { writes.n += 1; return chain() }
  return { schema, pool: {}, db: { select: () => chain(), insert: write, update: write } }
})

const TOKEN = 'synthetic-canvas-token-123'
async function load(env: Record<string, string>) {
  vi.resetModules()
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  return import('../server/lib/canvasSync')
}

beforeEach(() => { writes.n = 0 })
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('Canvas sync failure handling', { timeout: 60_000 }, () => {
  it('unconfigured: says so, calls nothing', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const m = await load({ CANVAS_BASE_URL: '', CANVAS_API_TOKEN: '' })
    expect(m.canvasSyncConfigured()).toBe(false)
    expect(await m.syncCourseAssignments(42, 'u')).toEqual({ error: expect.stringContaining('not configured') })
    expect(await m.courseStudentCount(42)).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('an error status from Canvas is reported and writes nothing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 401 })))
    const m = await load({ CANVAS_BASE_URL: 'https://canvas.test/', CANVAS_API_TOKEN: TOKEN })
    expect(await m.syncCourseAssignments(42, 'u')).toEqual({ error: 'Canvas API 401' })
    expect(writes.n).toBe(0)
  })

  it('an unreachable Canvas is reported without the token, and writes nothing', async () => {
    const seen: Array<{ url: string; auth: string | undefined }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({ url, auth: (init?.headers as Record<string, string>)?.Authorization })
      throw new TypeError('fetch failed')
    }))
    const m = await load({ CANVAS_BASE_URL: 'https://canvas.test/', CANVAS_API_TOKEN: TOKEN })
    const r = await m.syncCourseAssignments(42, 'u')
    expect(r).toEqual({ error: 'Canvas API unreachable: fetch failed' })
    expect(JSON.stringify(r)).not.toContain(TOKEN)
    // The token rides in a header, never in the URL (URLs reach logs).
    expect(seen[0].url).toBe('https://canvas.test/api/v1/courses/42/assignments?per_page=100&order_by=position')
    expect(seen[0].url).not.toContain(TOKEN)
    expect(seen[0].auth).toBe(`Bearer ${TOKEN}`)
    expect(writes.n).toBe(0)
  })

  it('roster count: null when Canvas fails, cached when it answers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const m = await load({ CANVAS_BASE_URL: 'https://canvas.test', CANVAS_API_TOKEN: TOKEN })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('x', { status: 500 })))
    expect(await m.courseStudentCount(7)).toBeNull()
    // A failure is remembered for a minute (test/b5ACanvasRoster.test.ts).
    vi.advanceTimersByTime(61_000)
    const ok = vi.fn(async () => new Response(JSON.stringify([{}, {}, {}]), { status: 200 }))
    vi.stubGlobal('fetch', ok)
    expect(await m.courseStudentCount(7)).toBe(3)
    expect(await m.courseStudentCount(7)).toBe(3)
    expect(ok).toHaveBeenCalledTimes(1)
    expect(await m.courseStudentCount(-1)).toBeNull()
  })
})

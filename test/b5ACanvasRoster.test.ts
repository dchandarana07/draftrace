/** courseStudentCount (server/lib/canvasSync.ts): follows Canvas's Link
 *  rel="next" pages to the end, never sends the token off Canvas's origin,
 *  gives null (not a short count) when the walk fails or hits its bound, and
 *  caches a failure briefly so an outage does not repeat the wait. */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../server/db/client', async () => ({ schema: await import('../server/db/schema'), pool: {}, db: {} }))

const TOKEN = 'synthetic-canvas-token-123'
async function load() {
  vi.resetModules()
  vi.stubEnv('CANVAS_BASE_URL', 'https://canvas.test')
  vi.stubEnv('CANVAS_API_TOKEN', TOKEN)
  return import('../server/lib/canvasSync')
}
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers() })

const page = (n: number, next?: string, extra = '') =>
  new Response(JSON.stringify(Array.from({ length: n }, (_v, i) => ({ id: i }))), {
    status: 200,
    headers: next ? { Link: `<https://canvas.test/api/v1/courses/7/users?page=1&per_page=100>; rel="current",${extra} <${next}>; rel="next", <https://canvas.test/x?page=1>; rel="first"` } : {},
  })

describe('Canvas roster count', { timeout: 60_000 }, () => {
  it('sums a 250-student course paged 100/100/50', async () => {
    const m = await load()
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      urls.push(url)
      expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`)
      if (url.includes('page=3')) return page(50)
      if (url.includes('page=2')) return page(100, 'https://canvas.test/api/v1/courses/7/users?page=3&per_page=100')
      return page(100, 'https://canvas.test/api/v1/courses/7/users?page=2&per_page=100')
    }))
    expect(await m.courseStudentCount(7)).toBe(250)
    expect(urls).toHaveLength(3)
    expect(await m.courseStudentCount(7)).toBe(250)
    expect(urls).toHaveLength(3) // cached
  })

  it('never follows a next link to another origin', async () => {
    const m = await load()
    const seen: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      seen.push(url)
      return page(100, 'https://evil.example/steal?page=2')
    }))
    expect(await m.courseStudentCount(8)).toBeNull()
    expect(seen.every((u) => u.startsWith('https://canvas.test/'))).toBe(true)
  })

  it('a page that fails part-way gives null, not a short count', async () => {
    const m = await load()
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('page=2')
      ? new Response('x', { status: 500 })
      : page(100, 'https://canvas.test/api/v1/courses/9/users?page=2')))
    expect(await m.courseStudentCount(9)).toBeNull()
  })

  it('stops at the page bound and gives null', async () => {
    const m = await load()
    let n = 0
    vi.stubGlobal('fetch', vi.fn(async () => { n++; return page(100, `https://canvas.test/api/v1/courses/10/users?page=${n + 1}`) }))
    expect(await m.courseStudentCount(10)).toBeNull()
    expect(n).toBe(m.ENROLLMENT_MAX_PAGES)
  })

  it('a failure is cached for a minute, then asked again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const m = await load()
    const fail = vi.fn(async () => { throw new TypeError('fetch failed') })
    vi.stubGlobal('fetch', fail)
    expect(await m.courseStudentCount(11)).toBeNull()
    expect(await m.courseStudentCount(11)).toBeNull()
    expect(fail).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(61_000)
    const ok = vi.fn(async () => page(3))
    vi.stubGlobal('fetch', ok)
    expect(await m.courseStudentCount(11)).toBe(3)
  })

  it('concurrent loads of one course share one walk', async () => {
    const m = await load()
    const f = vi.fn(async () => page(4))
    vi.stubGlobal('fetch', f)
    expect(await Promise.all([m.courseStudentCount(12), m.courseStudentCount(12)])).toEqual([4, 4])
    expect(f).toHaveBeenCalledTimes(1)
  })

  it('reads rel="next" among other links', async () => {
    const m = await load()
    expect(m.nextLink('<https://a/1>; rel="current", <https://a/2>; rel="next", <https://a/9>; rel="last"')).toBe('https://a/2')
    expect(m.nextLink('<https://a/9>; rel="last"')).toBeNull()
    expect(m.nextLink(null)).toBeNull()
  })
})

/** Review follow-up: the instructor home looks up every course's Canvas
 *  roster together. courseStudentCount runs at most ROSTER_WALK_CONCURRENCY
 *  walks at once (process-wide), so a burst cannot drain the shared Canvas
 *  token's throttle budget. Cache hits and a walk already in flight take no
 *  slot; a failed walk frees its slot. */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../server/db/client', async () => ({ schema: await import('../server/db/schema'), pool: {}, db: {} }))

async function load() {
  vi.resetModules()
  vi.stubEnv('CANVAS_BASE_URL', 'https://canvas.test')
  vi.stubEnv('CANVAS_API_TOKEN', 'synthetic-token')
  return import('../server/lib/canvasSync')
}
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

const students = (n: number) => new Response(JSON.stringify(Array.from({ length: n }, (_v, i) => ({ id: i }))), { status: 200 })

describe('roster walks are pooled', { timeout: 60_000 }, () => {
  it('twenty courses at once: never more than the limit in flight, every count right', async () => {
    const m = await load()
    let running = 0
    let peak = 0
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls += 1
      running += 1
      peak = Math.max(peak, running)
      await new Promise((r) => setTimeout(r, 5))
      running -= 1
      const id = Number(/courses\/(\d+)\//.exec(url)![1])
      // Course 13's walk fails: its slot must still be handed on.
      if (id === 13) throw new Error('network')
      return students(id)
    }))
    const ids = Array.from({ length: 20 }, (_v, i) => i + 1)
    // Each course asked twice at once: the second joins the walk in flight.
    const counts = await Promise.all([...ids, ...ids].map((id) => m.courseStudentCount(id)))
    expect(peak).toBeLessThanOrEqual(m.ROSTER_WALK_CONCURRENCY)
    expect(peak).toBeGreaterThan(1)
    expect(calls).toBe(20)
    expect(counts.slice(0, 20)).toEqual(ids.map((id) => (id === 13 ? null : id)))
    expect(counts.slice(20)).toEqual(counts.slice(0, 20))
    // Cached now: no slot, no fetch.
    expect(await m.courseStudentCount(5)).toBe(5)
    expect(calls).toBe(20)
    // The pool is free again afterwards.
    m.clearEnrollmentCache()
    expect(await m.courseStudentCount(7)).toBe(7)
  })

  it('a page waits at most its budget: a course still walking is unknown, and its walk fills the cache', async () => {
    const m = await load()
    const release: Array<() => void> = []
    let hang = true
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const id = Number(/courses\/(\d+)\//.exec(url)![1])
      // Canvas hangs for every course but 1 until released.
      if (id !== 1 && hang) await new Promise<void>((r) => release.push(r))
      return students(id)
    }))
    const t0 = Date.now()
    const counts = await m.courseStudentCounts([1, 2, 3, 4, 5, 6, 7, 8, 9], 50)
    expect(Date.now() - t0).toBeLessThan(2_000)
    expect(counts.get(1)).toBe(1)
    for (const id of [2, 3, 4, 5, 6, 7, 8, 9]) expect(counts.get(id)).toBeNull()
    // Canvas recovers: the walks still queued or hanging finish and fill the
    // cache for the next load.
    hang = false
    for (const r of release.splice(0)) r()
    const later = await m.courseStudentCounts([2, 9], 5_000)
    expect(later.get(2)).toBe(2)
    expect(later.get(9)).toBe(9)
  })
})

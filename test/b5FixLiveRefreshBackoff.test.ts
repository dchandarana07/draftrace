/** Review follow-up: a report of an attempt that is not final re-downloads
 *  the whole detail to look for new writing. An abandoned draft is never
 *  final, so a report left open on a visible screen pulled it every minute
 *  forever. After a few quiet checks the wait now doubles, up to 15 min. */
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { LIVE_REFRESH_MAX_MS, LIVE_REFRESH_MS, liveRefreshDelay } from '../src/components/reportEvidence'

describe('live refresh backs off when nothing changes', () => {
  it('once a minute at first, then longer, never past the cap', () => {
    expect(LIVE_REFRESH_MS).toBe(60_000)
    expect([0, 1, 2].map(liveRefreshDelay)).toEqual([60_000, 60_000, 60_000])
    expect(liveRefreshDelay(3)).toBe(120_000)
    expect(liveRefreshDelay(4)).toBe(240_000)
    expect(liveRefreshDelay(5)).toBe(480_000)
    expect(liveRefreshDelay(6)).toBe(LIVE_REFRESH_MAX_MS)
    expect(liveRefreshDelay(1_000)).toBe(LIVE_REFRESH_MAX_MS)
    // An hour-long quiet stretch costs a handful of downloads, not sixty.
    let t = 0
    let n = 0
    while (t < 60 * 60_000) { t += liveRefreshDelay(n); n += 1 }
    expect(n).toBeLessThanOrEqual(10)
  })

  it('a timed attempt: the check at its deadline is never put off', () => {
    const now = 1_000_000_000
    // Deadline in 5 minutes: a long quiet stretch still checks by then.
    expect(liveRefreshDelay(20, { now, deadlineAt: now + 5 * 60_000 })).toBe(5 * 60_000)
    // Deadline in under a minute, or passed (the sweeper seals it): once a minute.
    expect(liveRefreshDelay(20, { now, deadlineAt: now + 30_000 })).toBe(LIVE_REFRESH_MS)
    expect(liveRefreshDelay(20, { now, deadlineAt: now - 60_000 })).toBe(LIVE_REFRESH_MS)
    // No deadline: the plain backoff.
    expect(liveRefreshDelay(20, { now, deadlineAt: null })).toBe(LIVE_REFRESH_MAX_MS)
    // A far deadline does not shorten an early check.
    expect(liveRefreshDelay(0, { now, deadlineAt: now + 60 * 60_000 })).toBe(LIVE_REFRESH_MS)
  })

  it('the report polls with the backoff, not a fixed interval', () => {
    const src = readFileSync(new URL('../src/pages/InstructorDetail.tsx', import.meta.url), 'utf8')
    expect(src).toContain('setTimeout(tick, liveRefreshDelay(quiet, { now: Date.now(), deadlineAt: liveDeadline }))')
    // One download at a time.
    expect(src).toMatch(/if \(stopped \|\| busy \|\| hidden\(\)\) return/)
    expect(src).toMatch(/quiet = changed \? 0 : quiet \+ 1/)
    expect(src).not.toMatch(/setInterval\(\(\) => \{\s*if \(busy/)
  })
})

describe('the report’s last fetch, once the attempt became final by the clock, is retried when it fails', () => {
  it('waits 5 s, 15 s, then backs off like the live poll, never past its cap', async () => {
    const { finalFetchRetryDelay } = await import('../src/components/reportEvidence')
    expect([0, 1, 2, 3, 4].map(finalFetchRetryDelay)).toEqual([5_000, 15_000, 60_000, 120_000, 240_000])
    expect(finalFetchRetryDelay(50)).toBe(LIVE_REFRESH_MAX_MS)
  })

  it('a single failed fetch is tried again until one answers, and nothing more after that', async () => {
    const { retryFailedFetch } = await import('../src/components/reportEvidence')
    vi.useFakeTimers()
    try {
      const answers: Array<boolean | null> = [null, null, true]
      let calls = 0
      retryFailedFetch(async () => { calls++; return answers.length ? answers.shift()! : true })
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toBe(1)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(calls).toBe(2)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(calls).toBe(3)
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      expect(calls).toBe(3)
      // Cancelled (the page left): no retry after a failure.
      let more = 0
      const cancel = retryFailedFetch(async () => { more++; return null })
      await vi.advanceTimersByTimeAsync(0)
      cancel()
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      expect(more).toBe(1)
    } finally { vi.useRealTimers() }
  })

  it('the report uses it for that fetch', () => {
    const src = readFileSync(new URL('../src/pages/InstructorDetail.tsx', import.meta.url), 'utf8')
    expect(src).toContain('return retryFailedFetch(() => fetchNewer(true)')
    expect(src).toContain('.catch(() => null /* keep the loaded report */)')
  })
})

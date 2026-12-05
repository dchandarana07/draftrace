import { describe, expect, it } from 'vitest'
import { perUserAskAiRpm, UserStartWindow } from '../server/lib/askAiLimits'

describe('Ask AI per-user share of the provider budget', () => {
  it('is always comfortably below the global budget', () => {
    expect(perUserAskAiRpm(12)).toBe(4)
    expect(perUserAskAiRpm(20)).toBe(6)
    for (let rpm = 2; rpm <= 20; rpm++) expect(perUserAskAiRpm(rpm) * 2).toBeLessThanOrEqual(rpm)
    expect(perUserAskAiRpm(1)).toBe(1) // a budget of one cannot be shared
  })
  it('stops one user at their share without touching anyone else, then recovers', () => {
    const w = new UserStartWindow(perUserAskAiRpm(12))
    for (let i = 0; i < 4; i++) { expect(w.waitMs('greedy', i * 1000)).toBe(0); w.record('greedy', i * 1000) }
    expect(w.waitMs('greedy', 4000)).toBe(56_000) // until the first start leaves the window
    expect(w.waitMs('classmate', 4000)).toBe(0)
    expect(w.waitMs('greedy', 60_000)).toBe(0)
  })
})

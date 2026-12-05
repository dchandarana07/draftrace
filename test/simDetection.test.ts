/**
 * The scripted-typing flag against the human-typing simulator — and against
 * real writers when the KUPA-KEYS conversion is present (scripts/sim/data,
 * gitignored; see scripts/sim/kupa.ts). The rule: never fire on a human;
 * fire on simple/profile bots and the covered Markov boundary signature.
 * These fixtures do not establish universal sensitivity or false-positive rates.
 */
import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { runOne, measure } from '../scripts/sim/run'

// Seeded simulator runs take well under a second alone and many seconds under
// parallel load; the default 5 s timeout made them flaky.
const HEAVY = 60_000

const KUPA = 'scripts/sim/data/kupa-sessions.json'

describe('scripted flag vs simulated writers', () => {
  it('fires on fixed-delay (robotic) bots that pause like writers', () => {
    let fired = 0
    for (let i = 0; i < 12; i++) if (runOne({ model: 'robotic', words: 260, seed: 900 + i, revising: 0.7 }).measured.scriptedFired) fired++
    expect(fired).toBe(12)
  }, HEAVY)
  it('fires on Type-Simulator "expert" and most "human"-profile bots', () => {
    let expert = 0, human = 0
    for (let i = 0; i < 12; i++) {
      if (runOne({ model: 'profile:expert', words: 260, seed: 920 + i, revising: 0.7 }).measured.scriptedFired) expert++
      if (runOne({ model: 'profile:human', words: 260, seed: 940 + i, revising: 0.7 }).measured.scriptedFired) human++
    }
    expect(expert).toBe(12)
    expect(human).toBeGreaterThanOrEqual(5) // motorCV 0.15–0.29 straddles the 0.25 B5-strong line
  }, HEAVY)
  it('flags the Markov humanizer through timing evidence without conflating copy-typing', () => {
    for (let i = 0; i < 12; i++) {
      const m = runOne({ model: 'markov', words: 260, seed: 960 + i, revising: 0.7 }).measured
      expect(m.scriptedFired).toBe(true)
      expect(m.copyFired).toBe(false)
    }
  }, HEAVY)
  it('exposes motorCV in the features', () => {
    const r = runOne({ model: 'robotic', words: 260, seed: 1, revising: 0.7 })
    expect(r.measured.ikiCVmotor).toBeLessThan(0.2)
  })
})

describe.skipIf(!existsSync(KUPA))('scripted flag vs real writers (KUPA-KEYS)', () => {
  it('fires on none of the real humans', () => {
    const humans = JSON.parse(readFileSync(KUPA, 'utf8')) as Array<{ id: string; events: never[] }>
    const fired = humans.filter((h) => measure(h.id, 'human', h.events).scriptedFired)
    expect(fired.map((m) => m.label)).toEqual([])
  }, 4 * HEAVY) // ~150 real recordings
})

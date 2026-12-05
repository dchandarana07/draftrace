/**
 * The word-rhythm pattern must not decide alone on steady input slower than
 * keyboard speed. Before timing-patterns-v3 it fired on synthetic dwell
 * streams at 300-700 ms per key with 15-20% spread although the cadence score
 * had only one feature family (motor regularity) and held them back: the
 * pattern hit bypassed the two-family corroboration rule. Slow regular
 * timing now needs the cadence score's own second family, the same bound as
 * the B5 solo exception; humanized scripts at keyboard speed are still
 * caught. The space-delay pattern is NOT speed-bounded and can still fire
 * alone on slow input (test/typeDetectionSpaceDelaySpeed.test.ts).
 */
import { describe, expect, it } from 'vitest'
import { computeTypeDetection, TYPE_DETECTION_CONSTANTS as C } from '../src/lib/typeDetection'
import { AUTOMATION_PATTERN_LIMITS, AUTOMATION_PATTERN_VERSION, computeAutomationPatterns } from '../src/lib/automationPatterns'
import { dwellStream, offlineModel, randomDelayBot } from '../scripts/eval/synthetics'

describe('word-rhythm pattern speed gate', () => {
  it('steady dwell input at 300-700 ms per key with 15-20% spread does not fire on the pattern alone', () => {
    for (const mean of [300, 500, 700]) for (const spread of [0.15, 0.2]) for (const seed of [31, 32, 33, 34, 35]) {
      const d = computeTypeDetection(dwellStream(mean, spread, seed), { totalWords: 150 })
      expect(d.automation?.patterns.map(p => p.kind) ?? []).not.toContain('uniform_word_rhythm')
      // whatever still fires does so on the cadence score with two families
      if (d.scripted.fired) {
        expect(d.scripted.features.baselineFired).toBe(1)
        expect(d.scripted.features.families).toBeGreaterThanOrEqual(C.B_MIN_FAMILIES)
      }
    }
  }, 120_000)
  it('the pattern still reports its timing when the gate holds it back', () => {
    const p = computeAutomationPatterns(dwellStream(500, 0.2, 31))
    expect(p.eligible).toBe(true)
    expect(p.features.medianGapMs).toBeGreaterThanOrEqual(AUTOMATION_PATTERN_LIMITS.wordRhythmMaxMedianMs)
    expect(p.features.withinWordCV).toBeLessThan(AUTOMATION_PATTERN_LIMITS.withinWordCV) // would have matched
    expect(p.patterns).toEqual([])
  })
  it('uses the same speed bound as the motor-regularity solo exception', () => {
    expect(AUTOMATION_PATTERN_LIMITS.wordRhythmMaxMedianMs).toBe(C.B5_SOLO_MAX_MEDIAN_MS)
    expect(AUTOMATION_PATTERN_VERSION).toBe('timing-patterns-v3')
  })
  it('a humanized personality script at keyboard speed is still caught by the pattern', () => {
    // challenge-automation.ts fixtures, 40-97 wpm. 9/20 matched the rule before
    // the gate; the 5 lost had median intervals of 257-335 ms. 4/20 after.
    let caught = 0
    for (let seed = 0; seed < 20; seed++) {
      const d = computeTypeDetection(offlineModel('personality', seed))
      if (d.automation?.patterns.some(p => p.kind === 'uniform_word_rhythm')) {
        caught++
        expect(d.automation.features.medianGapMs!).toBeLessThan(AUTOMATION_PATTERN_LIMITS.wordRhythmMaxMedianMs)
        expect(d.scripted.fired).toBe(true)
      }
    }
    expect(caught).toBe(4)
  }, 60_000)
  it('metronomic slow input still fires through the cadence score (documented limit)', () => {
    const d = computeTypeDetection(dwellStream(700, 0.05, 31), { totalWords: 150 })
    expect(d.scripted.fired).toBe(true)
    expect(d.scripted.features.baselineFired).toBe(1)
  })
  it('known cost: a uniform 200-400 ms random-delay bot is no longer caught', () => {
    const d = computeTypeDetection(randomDelayBot(1, 200, 400), { totalWords: 450 })
    expect(d.automation?.features.medianGapMs!).toBeGreaterThanOrEqual(AUTOMATION_PATTERN_LIMITS.wordRhythmMaxMedianMs)
    expect(d.scripted.fired).toBe(false)
  })
})

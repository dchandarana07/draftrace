/**
 * timing-patterns-v3 bounds only the word-rhythm pattern by speed. The
 * repeated-space-delay pattern has no speed bound and still raises Flag B on
 * its own, without the cadence score's corroboration. Steady assistive or
 * one-finger input whose space key takes a steady, longer time than letters
 * (a far, fixed scan position for space) can trip it while its letter timing
 * is anything but regular. This is a known, documented exposure, not a
 * protected case, so the instructor-facing limitations text must not say
 * slow input is judged by the basic cadence check alone.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { computeTypeDetection } from '../src/lib/typeDetection'
import { computeSessionMetrics } from '../src/lib/sessionMetrics'
import { AUTOMATION_PATTERN_LIMITS } from '../src/lib/automationPatterns'
import { TypingAutomationPanel } from '../src/components/TypingAutomationPanel'
import { slowSpaceDwellStream } from '../scripts/eval/synthetics'

function limitationsText(): string {
  const html = renderToStaticMarkup(createElement(TypingAutomationPanel, {
    detection: {
      scripted: { score: 0, fired: false, features: {} },
      copyTyping: { score: 0, fired: false, features: {} },
      automation: { version: 'timing-patterns-v3', eligible: true, patterns: [], features: {} } as never,
    } as never,
    session: computeSessionMetrics([]),
    onReplay: () => {},
  }))
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
}

describe('space-delay pattern has no speed bound', () => {
  it('slow, uneven input with a steady, longer space reach fires Flag B through the space-delay pattern alone (known exposure)', () => {
    // letters 300 ms ±40%, space 2.4x letters ±20%, a 6 s pause before each sentence
    let fired = 0
    for (let seed = 31; seed < 36; seed++) {
      const d = computeTypeDetection(slowSpaceDwellStream(300, 0.4, 2.4, 0.2, seed), { totalWords: 150 })
      expect(d.automation?.features.medianGapMs!).toBeGreaterThanOrEqual(AUTOMATION_PATTERN_LIMITS.wordRhythmMaxMedianMs)
      expect(d.scripted.features.motorCV).toBeGreaterThan(0.4) // nothing regular about the letters
      if (d.scripted.fired) {
        fired++
        expect(d.scripted.features.baselineFired).toBe(0)
        expect(d.automation?.patterns.map((p) => p.kind)).toEqual(['repeated_space_delay'])
      }
    }
    expect(fired).toBe(5)
  }, 60_000)

  it('the panel limitations do not claim slow input is judged by the basic cadence check alone', () => {
    const text = limitationsText()
    expect(text).not.toMatch(/basic cadence check alone/)
    expect(text).toContain(`under ${AUTOMATION_PATTERN_LIMITS.wordRhythmMaxMedianMs} milliseconds`)
    expect(text).toMatch(/space-delay rule applies at any speed/i)
  })
})

/**
 * The assistive-technology note beside a fired typing-automation headline
 * must describe the evidence that actually fired. A fire on the repeated
 * space delay alone (the Markov humanizer: overall timing in the human range)
 * must not tell the instructor that assistive input "can produce regular
 * timing", because regular timing is not what was found.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { computeSessionMetrics } from '../src/lib/sessionMetrics'
import { TypingAutomationPanel } from '../src/components/TypingAutomationPanel'

type Kind = 'uniform_word_rhythm' | 'repeated_space_delay'
const session = computeSessionMetrics([])
function note(features: Record<string, number>, kinds: Kind[], fired = true): string {
  const html = renderToStaticMarkup(createElement(TypingAutomationPanel, {
    detection: {
      scripted: { score: fired ? 0.7 : 0, fired, features },
      copyTyping: { score: 0, fired: false, features: {} },
      automation: { version: 'test', eligible: true, patterns: kinds.map(kind => ({ scope: 'recording', kind, title: kind, explanation: '', matchingWindows: 3, totalWindows: 5, startTs: 0, endTs: 1 })), features: {} } as never,
    } as never,
    session, onReplay: () => {},
  }))
  const m = html.match(/<p role="note"[^>]*>([\s\S]*?)<\/p>/)
  return m ? m[1].replace(/<[^>]+>/g, '') : ''
}

describe('assistive-technology note matches the feature that fired', () => {
  it('space-delay-only fire: names the pause before spaces, not regular timing', () => {
    const n = note({ motorCV: 0.65, families: 0, baselineFired: 0 }, ['repeated_space_delay'])
    expect(n).toContain('Assistive input can produce similar timing')
    expect(n).not.toMatch(/regular/i)
    expect(n).toMatch(/before spaces/)
    expect(n).toContain('Check for an accommodation')
  })
  it('regular-timing fire (baseline or word rhythm): says regular timing, not the space pause', () => {
    for (const [features, kinds] of [
      [{ motorCV: 0.1, baselineFired: 1 }, []],
      [{ motorCV: 0.3, baselineFired: 0 }, ['uniform_word_rhythm']],
      [{ motorCV: 0.1 }, []], // older result: fired, no baselineFired, no pattern
    ] as Array<[Record<string, number>, Kind[]]>) {
      const n = note(features, kinds)
      expect(n).toContain('can produce regular timing')
      expect(n).not.toMatch(/before spaces/)
    }
  })
  it('both fired: mentions both', () => {
    const n = note({ motorCV: 0.1, baselineFired: 1 }, ['repeated_space_delay'])
    expect(n).toContain('can produce regular timing')
    expect(n).toMatch(/before spaces/)
  })
  it('no note when nothing fired', () => {
    expect(note({ motorCV: 0.5, baselineFired: 0 }, [], false)).toBe('')
  })
})

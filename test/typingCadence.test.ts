import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ServerEvent } from '../src/lib/api'
import { readFileSync } from 'node:fs'
import { typingCadence, TYPING_AUTOMATION_STATUS, typingAutomationStatus } from '../src/lib/typingCadence'
import { computeTypeDetection } from '../src/lib/typeDetection'
import { computeSessionMetrics } from '../src/lib/sessionMetrics'
import { TypingAutomationPanel } from '../src/components/TypingAutomationPanel'

function event(ts: number, text = 'a', source = 'input', delta = text.length): ServerEvent {
  return { id: ts, sessionId: 'test', ts, source, delta, steps: text ? [{ slice: { content: [{ type: 'text', text }] } }] : [] }
}

describe('transaction cadence boundaries', () => {
  it.each([
    event(150, '', 'input', -1), event(150, 'paste', 'paste'),
    event(150, '', 'focus', 0), event(150, '', 'blur', 0),
    event(150, 'chunk'), event(150, '', 'input', 2),
    event(150, 'x', 'input', 0),
  ])('does not bridge an intervening edit/input boundary %#', boundary => {
    expect(typingCadence([event(100), boundary, event(200, 'b'), event(310, 'c')]).gaps).toEqual([110])
  })
  it('preserves genuine adjacent fixed timing, excludes repeat and same-tick artifacts', () => {
    expect(typingCadence([event(0), event(100, 'b'), event(200, 'c')]).gaps).toEqual([100, 100])
    expect(typingCadence([event(0), event(0, 'b'), event(20, 'b')]).gaps).toEqual([])
  })
  it('abstains when many events provide no usable interval sample', () => {
    // Empty interval CV must not combine with constant word rate into a flag.
    const events = Array.from(('abcdef ').repeat(160)).map((ch, i) => event(i * 11_000, ch))
    const result = computeTypeDetection(events, { totalWords: 160 })
    expect(result.scripted.fired).toBe(false)
    expect(result.scripted.suppressedReason).toBe('insufficient_data')
  })
  it('rejects invalid times before metrics or score calculations', () => {
    expect(computeTypeDetection([event(NaN)]).scripted.suppressedReason).toBe('invalid_timestamps')
    expect(computeTypeDetection([event(Infinity)]).copyTyping.fired).toBe(false)
  })
  it('does not join different sessions', () => {
    expect(typingCadence([event(0), { ...event(100, 'b'), sessionId: 'other' }]).gaps).toEqual([])
  })
})

describe('typing automation report interpretation', () => {
  const session = computeSessionMetrics([])
  it.each([
    { score: 0, fired: false, features: {} },
    { score: .9, fired: true, features: { validGaps: 300, motorCV: .1, modeShare: .9 } },
    { score: 0, fired: false, suppressedReason: 'batched_or_chunked_input', features: {} },
  ])('shows limits for positive, negative and unavailable assessments %#', scripted => {
    const html = renderToStaticMarkup(createElement(TypingAutomationPanel, {
      detection: { scripted, copyTyping: { score: 0, fired: false, features: {} } }, session, onReplay: () => {},
    }))
    expect(html).toContain('This does not establish whether a human or a bot typed the text')
    expect(html).not.toContain('Likely original')
    expect(html).toContain(scripted.suppressedReason ? 'Insufficient evidence' : scripted.fired ? 'Typing timing matched an automation check' : 'No automation check triggered')
    expect(html).toContain(typingAutomationStatus(scripted))
    // retired headlines: one named a cause, the other claimed a measurement
    // that is false for space-delay-only fires
    for (const old of ['Automation indicators detected', 'Unusually regular typing timing', 'No unusually regular typing timing found']) expect(html).not.toContain(old)
    // the assistive-technology caveat sits beside a fired headline, outside the collapsed details
    const beforeDetails = html.slice(0, html.indexOf('<details'))
    expect(beforeDetails.includes('Assistive input can produce similar timing')).toBe(scripted.fired)
    expect(html).not.toContain('as regular as a script')
  })

  const render = (scripted: Parameters<typeof typingAutomationStatus>[0] & { score: number; features: Record<string, number> }, kinds: Array<'uniform_word_rhythm' | 'repeated_space_delay'>) =>
    renderToStaticMarkup(createElement(TypingAutomationPanel, {
      detection: {
        scripted, copyTyping: { score: 0, fired: false, features: {} },
        automation: { version: 'test', eligible: true, patterns: kinds.map(kind => ({ scope: 'recording', kind, title: kind, explanation: '', matchingWindows: 3, totalWindows: 5, startTs: 0, endTs: 1 })), features: {} } as never,
      }, session, onReplay: () => {},
    }))
  it('a fire on the repeated space delay alone does not claim regular timing', () => {
    // the Markov humanizer: motor CV in the human range, baseline families 0
    const html = render({ score: 0.68, fired: true, features: { motorCV: 0.65, families: 0, baselineFired: 0 } }, ['repeated_space_delay'])
    expect(html).toContain(TYPING_AUTOMATION_STATUS.fired)
    expect(html).not.toContain('more regular than')
    expect(html).toContain('delay before spaces')
    expect(html).toContain('did not meet the regular-timing check')
  })
  it('a fire on regular timing says so', () => {
    for (const [features, kinds] of [
      [{ motorCV: 0.1, baselineFired: 1 }, []],
      [{ motorCV: 0.3, baselineFired: 0 }, ['uniform_word_rhythm']],
    ] as const) {
      const html = render({ score: 0.7, fired: true, features }, [...kinds])
      expect(html).toContain('more regular than is typical')
      expect(html).not.toContain('did not meet the regular-timing check')
    }
  })
  it('a negative result names the check, not a measurement', () => {
    const html = render({ score: 0.7, fired: false, features: { motorCV: 0.244, families: 1, baselineFired: 0 } }, [])
    expect(html).toContain('No automation check triggered')
    expect(html).not.toContain('regular typing timing found')
  })
  it('the clock-conflict notice states what was measured, not a cause or an authorship conclusion', () => {
    const html = render({ score: 0, fired: false, suppressedReason: 'clock_discontinuity', features: {} }, [])
    expect(html).toContain('earlier times than edits recorded before them')
    expect(html).toContain('share a sequence number')
    expect(html).not.toMatch(/time-zone|time zone/)
    expect(html).not.toContain('says nothing about how the text was written')
  })
  it('the pilot audit scripts use the panel headline', () => {
    const validator = readFileSync('scripts/audit/validate-pilot-automation.ts', 'utf8')
    expect(validator).toContain('typingAutomationStatus(detection.scripted)')
    const browser = readFileSync('scripts/audit/browser-pilot-automation.mjs', 'utf8')
    // the .mjs cannot import TypeScript: its guard literal must be the fired headline
    expect(browser).toContain(`getByText('${TYPING_AUTOMATION_STATUS.fired}', { exact: true }).count(), 0)`)
    for (const old of ['Automation indicators detected', 'No automation indicators detected']) {
      expect(validator).not.toContain(old)
      expect(browser).not.toContain(old)
    }
  })
})


describe('cadence and word evidence use the same contiguous edits', () => {
  const positioned = (ts: number, from: number, text = 'a') => ({ ...event(ts, text), steps: [{ from, to: from, slice: { content: [{ type: 'text', text }] } }] })
  it('does not infer typing cadence across known cursor jumps', () => {
    const events = Array.from(('abcdef ').repeat(400)).map((ch, i) => positioned(i * 100, 999, ch))
    expect(typingCadence(events).gaps).toEqual([])
    expect(typingCadence(events).wordWpms).toEqual([])
    expect(computeTypeDetection(events, { totalWords: 400 }).scripted.fired).toBe(false)
  })
  it.each(['blur', 'focus', 'paste'])('cannot invent a word across %s', source => {
    const events = [event(0, 'a'), event(50, '', source, 0), event(100, 'b'), event(200, ' ')]
    expect(typingCadence(events).wordWpms).toEqual([])
  })
  it('cannot invent a word across sessions, chunks, or replacement steps', () => {
    expect(typingCadence([event(0), { ...event(100, 'b'), sessionId: 'other' }, event(200, ' ')]).wordWpms).toEqual([])
    expect(typingCadence([event(0), event(100, 'abc'), event(200, 'b'), event(300, ' ')]).wordWpms).toEqual([])
    const replacement = { ...positioned(100, 1, 'b'), steps: [{ from: 1, to: 2, slice: { content: [{ type: 'text', text: 'b' }] } }] }
    expect(typingCadence([positioned(0, 0), replacement, positioned(200, 2)]).gaps).toEqual([])
  })
  it('rejects contradictory clocks for every timing flag before sorting', () => {
    const events = [event(200), event(100, 'b')].map((e, i) => ({ ...e, clientSeq: i + 1 }))
    expect(typingCadence(events).clockDiscontinuity).toBe(true)
    const result = computeTypeDetection(events, { totalWords: 400 })
    expect(result.copyTyping.suppressedReason).toBe('clock_discontinuity')
    expect(result.scripted.suppressedReason).toBe('clock_discontinuity')
  })
})


it('rejects malformed known transaction positions while preserving absent historical ones', () => {
  for (const bad of [-1, 1.5, NaN, Infinity, '1', true]) {
    const damaged = { ...event(100, 'b'), steps: [{ from: bad, to: bad, slice: { content: [{ type: 'text', text: 'b' }] } }] }
    expect(typingCadence([event(0), damaged, event(200, 'c')]).gaps).toEqual([])
  }
  expect(typingCadence([event(0), event(100, 'b')]).gaps).toEqual([100])
})

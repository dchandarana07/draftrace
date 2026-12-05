/** Batch 5, track B2, metrics side.
 *  - 30: a departure the recorder marked as the page unloading (a reload or
 *    a closed tab) is counted as a reload with unknown time away, never as
 *    "0 ms away", and it no longer swallows the next real departure.
 *  - S: set-aside markers are not writing: no metric counts them. */
import { describe, expect, it } from 'vitest'
import { attentionCounts, attentionSummary, computeSessionMetrics, isSetAsideMarker, textBetweenOf, type MetricsEvent } from '../src/lib/sessionMetrics'
import { isAttentionOnly } from '../src/lib/recorderStopped'
import { setAsideMarker } from '../src/lib/recorderQuarantine'

const at = (ts: number, source: string, extra: Record<string, unknown> = {}): MetricsEvent =>
  ({ ts, source, delta: 0, steps: [], pastedTextLen: null, detectionPayload: Object.keys(extra).length ? extra : null })
const vis = { attention: 'visibility' }
const typed = (ts: number, text = 'a'): MetricsEvent =>
  ({ ts, source: 'input', delta: text.length, steps: [{ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text }] } }], pastedTextLen: null, detectionPayload: null })

describe('30: a reload is not a departure with 0 ms away', () => {
  it('a reload alone: one departure, one reload, no time away recorded', () => {
    const s = attentionSummary([typed(0), at(1_000, 'blur', { ...vis, unload: true }), typed(4_000)])
    expect(s).toMatchObject({ focusLosses: 1, reloads: 1, awayMs: 0 })
  })

  it('a reload no longer swallows the next real departure, nor lends it a made-up time away', () => {
    // Reload at 1 s; on the new page the student leaves at 600 s and is back at 660 s.
    const events = [typed(0), at(1_000, 'blur', { ...vis, unload: true }), typed(4_000), at(600_000, 'blur', vis), at(660_000, 'focus', vis)]
    const s = attentionSummary(events)
    // Before: one departure of 659 s.
    expect(s).toMatchObject({ focusLosses: 2, reloads: 1, awayMs: 60_000 })
  })

  it('back from the back/forward cache (a focus follows): measured as an ordinary departure', () => {
    const s = attentionSummary([at(1_000, 'blur', { ...vis, unload: true }), at(9_000, 'focus', vis)])
    expect(s).toMatchObject({ focusLosses: 1, reloads: 0, awayMs: 8_000 })
  })

  it('without the marker (older builds) the counting is exactly as before', () => {
    const events = [typed(0), at(1_000, 'blur'), typed(4_000), at(600_000, 'blur'), at(660_000, 'focus')]
    expect(attentionSummary(events)).toMatchObject({ focusLosses: 1, reloads: 0, awayMs: 659_000 })
  })

  it('a window departure on the next page is not merged into the reload, and an open window episode ends at the unload', () => {
    const win = { attention: 'window' }
    const events = [
      at(0, 'blur', win), // window lost focus, never regained on this page
      at(5_000, 'blur', { ...vis, unload: true }), // then the page reloaded
      typed(8_000),
      at(100_000, 'blur', win), at(110_000, 'focus', win), // the new page: a 10 s window departure
    ]
    const c = attentionCounts(events, textBetweenOf(events))
    expect(c.focusLosses).toBe(1)
    expect(c.reloads).toBe(1)
    // The first window episode is the same departure as the unload; the
    // second is its own, with its full 10 s.
    expect(c.windowFocusLosses).toBe(1)
    expect(c.windowAwayMs).toBe(10_000)
  })

  it('the report metrics carry reloads', () => {
    const m = computeSessionMetrics([typed(0), at(1_000, 'blur', { ...vis, unload: true }), typed(4_000)])
    expect(m.reloads).toBe(1)
    expect(m.focusLosses).toBe(1)
    expect(m.awayMs).toBe(0)
  })
})

describe('S: set-aside markers are not writing', () => {
  const marker = (ts: number) => ({ ...setAsideMarker({ ts, clientSeq: 9 }, 'too_large', 0, () => 1), pastedTextLen: null, detectionPayload: null })

  it('the marker has no steps, delta 0, and a set_aside source', () => {
    expect(setAsideMarker({ ts: 5, clientSeq: 9 }, 'invalid', 0, () => 1)).toEqual({ ts: 5, clientSeq: 9, source: 'set_aside:invalid', delta: 0, steps: [] })
    expect(setAsideMarker({ ts: -1, clientSeq: 'x' }, 'invalid', 42, () => 7)).toEqual({ ts: 42, clientSeq: 7, source: 'set_aside:invalid', delta: 0, steps: [] })
    expect(isSetAsideMarker(marker(1))).toBe(true)
  })

  it('every session metric is the same with or without markers', () => {
    const base = [typed(0, 'Hello'), typed(1_000, ' world'), typed(5_000, ' again'), typed(200_000, ' later')]
    const withMarkers = [...base, marker(500), marker(100_000), marker(900_000)].sort((a, b) => a.ts - b.ts)
    expect(computeSessionMetrics(withMarkers)).toEqual(computeSessionMetrics(base))
  })

  it('a marker is not an edit between a window blur and a tab hiding', () => {
    const events = [marker(2_000)]
    expect(textBetweenOf(events)(1_000, 3_000)).toBe(false)
  })

  it('an unsent marker is not counted as an unsent change when the recorder stops', () => {
    expect(isAttentionOnly(marker(1))).toBe(true)
    expect(isAttentionOnly(typed(1))).toBe(false)
  })
})

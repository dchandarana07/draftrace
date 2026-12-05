/** Two attention channels (builds from 2026-11-18): the writing tab hidden
 *  (attention 'visibility') is what "Left the tab" and time away count; the
 *  browser window losing focus while the tab stays visible (attention
 *  'window') is a weaker signal counted apart. Events from older builds carry
 *  no marker and count exactly as they always did. One departure is never
 *  counted on both channels. */
import { describe, expect, it, vi } from 'vitest'
import type { ServerEvent } from '../src/lib/api'
import { attentionDefinition, attentionDefinitionFromCounts, attentionSummary, computeSessionMetrics } from '../src/lib/sessionMetrics'
import { aggregateEvents } from '../src/lib/aggregate'

vi.mock('../server/db/client', async () => ({ db: {}, schema: await import('../server/db/schema'), pool: {} }))

const S = 1_000
const M = 60_000
let id = 0
const ev = (ts: number, source: string, attention?: 'visibility' | 'window' | 'bogus'): ServerEvent => ({
  id: ++id, sessionId: 's', ts, source, delta: 0, steps: [],
  detectionPayload: attention ? { attention } : null,
})
const typed = (ts: number): ServerEvent => ({
  id: ++id, sessionId: 's', ts, source: 'input', delta: 1,
  steps: [{ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text: 'a' }] } }],
})
const tab = (ts: number, source: 'blur' | 'focus') => ev(ts, source, 'visibility')
const win = (ts: number, source: 'blur' | 'focus') => ev(ts, source, 'window')

/** The pre-split pairing, verbatim: what every old session was measured with. */
function legacyPairing(events: ServerEvent[]) {
  let focusLosses = 0, awayMs = 0, awaySince: number | null = null
  for (const e of events.filter((x) => x.source === 'blur' || x.source === 'focus').sort((a, b) => a.ts - b.ts)) {
    if (e.source === 'blur' && awaySince === null) { awaySince = e.ts; focusLosses += 1 }
    else if (e.source === 'focus' && awaySince !== null) { awayMs += Math.max(0, e.ts - awaySince); awaySince = null }
  }
  return { focusLosses, awayMs }
}

describe('old sessions (no marker) are unchanged', () => {
  const sessions: ServerEvent[][] = [
    [ev(0, 'blur'), ev(5 * S, 'focus'), typed(6 * S), ev(10 * S, 'blur'), ev(10 * S + 5, 'blur'), ev(70 * S, 'focus'), ev(71 * S, 'focus')],
    [ev(0, 'focus'), ev(1 * S, 'blur')], // starts with a return, ends away
    [typed(0), ev(2 * S, 'blur'), typed(3 * S), ev(9 * S, 'focus'), ev(9 * S, 'blur'), ev(12 * S, 'focus')],
    // a value no build sends is treated as unmarked, never as window-only
    [ev(0, 'blur', 'bogus'), ev(4 * S, 'focus', 'bogus')],
  ]
  it.each(sessions.map((s, i) => [i, s] as const))('session %i counts as before', (_i, events) => {
    const m = computeSessionMetrics(events)
    expect({ focusLosses: m.focusLosses, awayMs: m.awayMs }).toEqual(legacyPairing(events))
    expect(m.windowFocusLosses).toBe(0)
    expect(m.windowAwayMs).toBe(0)
    expect(m.attentionDefinition).toBe('window_or_visibility')
  })
})

describe('new builds', () => {
  it('Left the tab counts the tab being hidden only', () => {
    const m = computeSessionMetrics([tab(0, 'blur'), tab(30 * S, 'focus'), typed(31 * S), tab(2 * M, 'blur'), tab(3 * M, 'focus')])
    expect([m.focusLosses, m.awayMs]).toEqual([2, 90 * S])
    expect([m.windowFocusLosses, m.windowAwayMs]).toEqual([0, 0])
    expect(m.attentionDefinition).toBe('visibility')
  })

  it('window focus lost while the tab stays visible is counted separately, never as leaving the tab', () => {
    const m = computeSessionMetrics([typed(0), win(10 * S, 'blur'), win(70 * S, 'focus'), typed(71 * S)])
    expect([m.focusLosses, m.awayMs]).toEqual([0, 0])
    expect([m.windowFocusLosses, m.windowAwayMs]).toEqual([1, 60 * S])
    expect(m.attentionDefinition).toBe('visibility')
  })

  it('a window blur and the tab hiding for the same departure count once, as leaving the tab', () => {
    // A client that did not hold the window blur back: blur 300 ms before
    // the tab hid, in either order, and the returns in either order.
    const cases: Array<[ServerEvent[], number]> = [
      [[win(10 * S, 'blur'), tab(10 * S + 300, 'blur'), tab(70 * S, 'focus'), win(70 * S + 20, 'focus')], 60 * S - 300],
      [[tab(10 * S, 'blur'), win(10 * S + 40, 'blur'), win(69 * S, 'focus'), tab(70 * S, 'focus')], 60 * S],
    ]
    for (const [events, away] of cases) {
      expect(attentionSummary(events)).toMatchObject({ focusLosses: 1, awayMs: away, windowFocusLosses: 0, windowAwayMs: 0 })
    }
  })

  it('a window blur held past the 2 s settle, then the tab hiding, with nothing typed between: one departure (challenger repro)', () => {
    // What the recorder actually sends when the tab hides 2.5 s after the
    // window lost focus: the held window blur is recorded, then the tab hides.
    const events = [win(3975, 'blur'), tab(6475, 'blur'), tab(11475, 'focus'), win(11475, 'focus')]
    const m = attentionSummary(events)
    expect([m.focusLosses, m.awayMs]).toEqual([1, 5_000])
    expect([m.windowFocusLosses, m.windowAwayMs]).toEqual([0, 0])
    // The timeline shows it once too.
    expect(aggregateEvents(events).map((r) => [r.type, r.attention])).toEqual([['blur', 'visibility'], ['focus', 'visibility']])
  })

  it('the same holds however long the window was unfocused first, while nothing was typed', () => {
    const m = attentionSummary([win(0, 'blur'), tab(20 * S, 'blur'), tab(80 * S, 'focus'), win(90 * S, 'focus')])
    expect([m.focusLosses, m.awayMs]).toEqual([1, 60 * S])
    expect([m.windowFocusLosses, m.windowAwayMs]).toEqual([0, 0])
  })

  it('writing while the window is unfocused (dictation into the page) separates the window episode from a later tab departure', () => {
    // Window unfocused at 0, text arrives at 5 s, tab hidden 20–80 s, window
    // focused at 90 s: two departures, no time counted twice.
    const events = [win(0, 'blur'), typed(5 * S), tab(20 * S, 'blur'), tab(80 * S, 'focus'), win(90 * S, 'focus')]
    const m = attentionSummary(events)
    expect([m.focusLosses, m.awayMs]).toEqual([1, 60 * S])
    expect([m.windowFocusLosses, m.windowAwayMs]).toEqual([1, 30 * S]) // 0–20 s and 80–90 s
    expect(aggregateEvents(events).filter((r) => r.attention === 'window')).toHaveLength(2)
  })

  it('a window episode that ended before the tab hid is its own departure', () => {
    const m = attentionSummary([win(0, 'blur'), win(10 * S, 'focus'), tab(11 * S, 'blur'), tab(20 * S, 'focus')])
    expect([m.focusLosses, m.windowFocusLosses, m.windowAwayMs]).toEqual([1, 1, 10 * S])
  })

  it('a window focus never closes a tab-hidden interval', () => {
    const m = attentionSummary([tab(0, 'blur'), win(5 * S, 'focus'), tab(40 * S, 'focus')])
    expect([m.focusLosses, m.awayMs]).toEqual([1, 40 * S])
    expect(m.windowFocusLosses).toBe(0)
  })

  it('a departure with no return counts with no time, on either channel', () => {
    expect(attentionSummary([win(0, 'blur')])).toMatchObject({ windowFocusLosses: 1, windowAwayMs: 0, focusLosses: 0 })
    expect(attentionSummary([tab(0, 'blur')])).toMatchObject({ focusLosses: 1, awayMs: 0, windowFocusLosses: 0 })
  })

  it('a session spanning an old tab and a new one is mixed, and its old events still count as before', () => {
    const events = [ev(0, 'blur'), ev(10 * S, 'focus'), tab(20 * S, 'blur'), tab(25 * S, 'focus'), win(30 * S, 'blur'), win(40 * S, 'focus')]
    const m = computeSessionMetrics(events)
    expect([m.focusLosses, m.awayMs]).toEqual([2, 15 * S])
    expect([m.windowFocusLosses, m.windowAwayMs]).toEqual([1, 10 * S])
    expect(m.attentionDefinition).toBe('mixed')
  })
})

describe('attention_definition', () => {
  it('from events and from counts', () => {
    expect(attentionDefinition([typed(0)])).toBeNull()
    expect(attentionDefinition([tab(0, 'blur'), win(1, 'blur')])).toBe('visibility')
    expect(attentionDefinition([ev(0, 'blur'), ev(1, 'focus')])).toBe('window_or_visibility')
    expect(attentionDefinition([ev(0, 'blur'), win(1, 'blur')])).toBe('mixed')
    expect([attentionDefinitionFromCounts(0, 0), attentionDefinitionFromCounts(4, 4), attentionDefinitionFromCounts(0, 3), attentionDefinitionFromCounts(1, 3)])
      .toEqual([null, 'visibility', 'window_or_visibility', 'mixed'])
  })
})

describe('the activity timeline names the channel', () => {
  it('keeps the channel on attention rows', () => {
    const rows = aggregateEvents([ev(0, 'blur'), ev(1, 'focus'), tab(2, 'blur'), tab(3, 'focus'), win(4, 'blur'), typed(5)])
    expect(rows.map((r) => r.attention)).toEqual(['legacy', 'legacy', 'visibility', 'visibility', 'window', undefined])
  })
})

describe('exports', () => {
  const bundle = (events: ServerEvent[]) => ({
    session: { id: 's1', startedAt: new Date('2026-11-18T10:00:00Z'), submittedAt: null, aiCondition: null },
    user: { name: 'Ana', handle: 'a' }, submission: null, cats: [], chat: [], snapshots: [], sources: [],
    events: events.map((e) => ({ ...e, ts: e.ts + 1_790_000_000_000, clientSeq: e.id, pastedTextLen: null })),
  })
  const kv = (csv: string) => Object.fromEntries(csv.trim().split('\r\n').map((l) => l.split(',')))

  it('typeflow.csv: the definition and the window channel sit next to tab_or_focus_losses / time_away_min', async () => {
    const { typeflowCsv } = await import('../server/lib/exportPackage')
    const text = typeflowCsv(bundle([tab(0, 'blur'), tab(M, 'focus'), win(2 * M, 'blur'), win(5 * M, 'focus')]) as never)
    const names = text.trim().split('\r\n').map((l) => l.split(',')[0])
    const at = names.indexOf('tab_or_focus_losses')
    expect(names.slice(at, at + 5)).toEqual(['tab_or_focus_losses', 'time_away_min', 'attention_definition', 'window_focus_losses', 'window_away_min'])
    expect(kv(text)).toMatchObject({ tab_or_focus_losses: '1', time_away_min: '1.0', attention_definition: 'visibility', window_focus_losses: '1', window_away_min: '3.0' })
    const old = kv(typeflowCsv(bundle([ev(0, 'blur'), ev(M, 'focus')]) as never))
    expect(old).toMatchObject({ tab_or_focus_losses: '1', time_away_min: '1.0', attention_definition: 'window_or_visibility', window_focus_losses: '0' })
    expect(kv(typeflowCsv(bundle([typed(0)]) as never)).attention_definition).toBe('')
  })

  it('timeflow.csv appends the channel of each attention row', async () => {
    const { timeflowCsv, PACKAGE_README } = await import('../server/lib/exportPackage')
    const lines = timeflowCsv(bundle([ev(0, 'blur'), tab(S, 'blur'), win(2 * S, 'blur'), typed(3 * S)]) as never).trim().split('\r\n').map((l) => l.split(','))
    expect(lines[0]).toEqual(['time_iso', 't_plus_s', 'action', 'chars_added', 'size_delta', 'pasted_len', 'gap_ms', 'attention'])
    expect(lines.slice(1).map((l) => [l[2], l[7]])).toEqual([['blur', ''], ['blur', 'visibility'], ['blur', 'window'], ['input', '']])
    expect(PACKAGE_README).toMatch(/attention \(last column\)/)
    expect(PACKAGE_README).toMatch(/window_focus_losses \/ window_away_min/)
  })

  it('comparison.csv keeps the tab count only; the window channel is not compared across the class', async () => {
    const { comparisonEntryFor } = await import('../server/lib/exportPackage')
    const row = comparisonEntryFor(bundle([win(0, 'blur'), win(M, 'focus'), tab(2 * M, 'blur'), tab(3 * M, 'focus')]) as never).row
    expect(row.tab_or_focus_losses).toBe(1)
    expect(Object.keys(row).some((k) => k.startsWith('window'))).toBe(false)
  })
})

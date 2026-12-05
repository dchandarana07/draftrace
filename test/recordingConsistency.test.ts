/**
 * Honest-writer regressions in the parts of the analysis that are not
 * provenance or the typing flags: word/sentence counting, the reload
 * sequence check, the replay base snapshot and the class-comparison label.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EditSim, schema, BODY, S1 } from './helpers/editSim'
import { computeProvenance } from '../src/lib/provenance'
import { buildInstructorReport } from '../src/lib/instructorReport'
import { computeCategoryTotals } from '../src/lib/categories'
import { computeTypeDetection } from '../src/lib/typeDetection'
import { computeWritingProcess } from '../src/lib/writingProcess'
import { hasClockDiscontinuity, TAB_SEQUENCE_SPAN } from '../src/lib/typingCadence'
import { computeDocAt } from '../src/lib/replay'
import { CohortCompare } from '../src/components/CohortCompare'
import { TypingAutomationPanel } from '../src/components/TypingAutomationPanel'
import { computeSessionMetrics } from '../src/lib/sessionMetrics'
import type { ServerEvent } from '../src/lib/api'

describe('word and sentence counts respect paragraph boundaries', () => {
  it('five one-sentence paragraphs of four words are 20 words and 5 sentences', () => {
    const s = new EditSim()
    s.type('One short line here.\nTwo short line here.\nThree short line here.\nFour short line here.\nFive short line here.')
    const report = buildInstructorReport(computeProvenance(schema, [], s.events), [])
    expect(report.totalWords).toBe(20)
    expect(report.totalSentences).toBe(5)
  })
  it('still counts a word split across an origin boundary inside one paragraph once', () => {
    const s = new EditSim()
    s.type('A docu')
    s.paste('ment about rivers and floods.', 'ai')
    const prov = computeProvenance(schema, [], s.events)
    const totals = computeCategoryTotals(prov.spans, [])
    expect(totals.typed.words + totals.internal_ai.words).toBe(6)
    expect(totals.typed.words).toBe(2) // "A", "document" (first character typed)
  })
  it('a paragraph that ends without punctuation does not merge into the next sentence', () => {
    const s = new EditSim()
    s.type('My heading\nFirst sentence here. Second one.')
    const report = buildInstructorReport(computeProvenance(schema, [], s.events), [])
    expect(report.totalWords).toBe(7)
    expect(report.totalSentences).toBe(2)
  })
})

describe('a page reload is not a timing conflict', () => {
  const reloaded = (secondBase: number) => {
    const s = new EditSim()
    s.seq = 5_000_000_000_000 // first tab's random base
    s.type(BODY)
    s.wait(5000)
    s.seq = secondBase // the reloaded tab draws a new random base
    s.type(S1)
    return s
  }
  it.each([['lower', 10_000_000], ['higher', 9_000_000_000_000]])('new sequence base %s than the old one', (_n, base) => {
    const s = reloaded(base)
    expect(hasClockDiscontinuity(s.events)).toBe(false)
    expect(computeTypeDetection(s.events, { totalWords: 200 }).scripted.suppressedReason).not.toBe('clock_discontinuity')
    const wp = computeWritingProcess(schema, s.events)
    expect(wp.reason).toBeUndefined()
    expect(wp.status).toBe('observed')
  })
  it('still reports a clock that runs backwards inside one tab', () => {
    const ev = (ts: number, clientSeq: number) => ({ id: clientSeq, sessionId: 's', ts, source: 'input', delta: 1, clientSeq, steps: [{ slice: { content: [{ type: 'text', text: 'a' }] } }] }) as unknown as ServerEvent
    expect(hasClockDiscontinuity([ev(200, 1), ev(100, 2)])).toBe(true)
    expect(hasClockDiscontinuity([ev(100, 7), ev(200, 7)])).toBe(true) // duplicated sequence number
    // the same two timestamps from two different tabs carry no order
    expect(hasClockDiscontinuity([ev(200, 1), ev(100, 1 + TAB_SEQUENCE_SPAN)])).toBe(false)
  })
  it('describes a remaining conflict without implying tampering', () => {
    const unavailable = { score: 0, fired: false, suppressedReason: 'clock_discontinuity', features: {} }
    const html = renderToStaticMarkup(createElement(TypingAutomationPanel, {
      detection: { scripted: unavailable, copyTyping: unavailable }, session: computeSessionMetrics([]), onReplay: () => {},
    }))
    expect(html).not.toContain('conflict')
    expect(html).toContain('device clock')
  })
})

describe('playback and the report start from the same base snapshot', () => {
  it('a client clock older than every snapshot replays onto the earliest snapshot', () => {
    const anchor = { id: 's1', ts: 1_000_000, content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Q1 ' }] }, { type: 'paragraph' }] } }
    const events = [{ id: 1, sessionId: 's', ts: 5, source: 'input', delta: 6, steps: [{ stepType: 'replace', from: 6, to: 6, slice: { content: [{ type: 'text', text: 'answer' }] } }] }] as unknown as ServerEvent[]
    const replayed = computeDocAt(schema, [anchor], events, 0)
    const prov = computeProvenance(schema, [anchor], events)
    expect(replayed.doc.textContent).toBe('Q1 answer')
    expect(replayed.doc.textContent).toBe(prov.finalDoc.textContent)
  })
})

describe('class comparison paste band', () => {
  const metric = (you: number) => ({ you, p25: 0.02, p50: 0.05, p75: 0.1 })
  it('says what the number measures and never highlights it', () => {
    const cohort = { available: true, n: 12, metrics: { activeMs: { you: 9e5, p25: 6e5, p50: 8e5, p75: 1e6 }, typedWords: { you: 400, p25: 300, p50: 380, p75: 450 }, pastePct: metric(0.6) } }
    const html = renderToStaticMarkup(createElement(CohortCompare, { cohort: cohort as never }))
    expect(html).not.toContain('>Pasted<')
    expect(html).toContain('moving their own text')
    expect(html).not.toContain('amber')
  })
  it('still highlights unusually low active time', () => {
    const cohort = { available: true, n: 12, metrics: { activeMs: { you: 1e5, p25: 6e5, p50: 8e5, p75: 1e6 }, typedWords: { you: 400, p25: 300, p50: 380, p75: 450 }, pastePct: metric(0.01) } }
    expect(renderToStaticMarkup(createElement(CohortCompare, { cohort: cohort as never }))).toContain('amber')
  })
})

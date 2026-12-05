/**
 * Instructor report wording rendered from the components themselves: the
 * headline does not call unmatched Ask AI text "transcript on record", the
 * class comparison never marks Words typed amber and says when it failed to
 * load, the replay scrubber draws a move of the student's own text neutral,
 * the hover card reads the paragraph's composition, and a help tip's hidden
 * description stays inside its own box.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EditSim, schema, S1 } from './helpers/editSim'
import { computeProvenance } from '../src/lib/provenance'
import { buildInstructorReport } from '../src/lib/instructorReport'
import { computeSessionMetrics } from '../src/lib/sessionMetrics'
import { headline } from '../src/components/InstructorReportHeader'
import { CohortCompare } from '../src/components/CohortCompare'
import { Scrubber } from '../src/components/Scrubber'
import { ParagraphTooltip } from '../src/components/ParagraphTooltip'
import { HelpTip } from '../src/components/HelpTip'
import { askAiReport } from '../src/lib/aiLevel'
import { alignInteraction } from '../src/lib/interactionAlign'
import { aiInsertMatches, keptAiInsertTs } from '../src/components/reportEvidence'
import type { ServerEvent } from '../src/lib/api'
import type { ParagraphMetrics } from '../src/lib/paragraphMetrics'

describe('Ask AI text with no saved answer', () => {
  const s = new EditSim()
  s.type(S1)
  s.paste('An answer that the assistant supposedly wrote, inserted into the essay in one go, with no saved answer behind it. ', 'ai')
  const report = buildInstructorReport(computeProvenance(schema, [], s.events), [])
  const session = computeSessionMetrics(s.events)

  it('the headline names the unmatched inserts instead of "transcript on record"', { timeout: 20_000 }, () => {
    expect(headline(report, session)).toMatch(/from Ask AI \(transcript on record\)/)
    const hedged = headline(report, session, { inserts: 1, unmatched: 1 })
    expect(hedged).toMatch(/labelled Ask AI \(1 of 1 insert still in the text matches no saved answer\)/)
    expect(hedged).not.toMatch(/transcript on record/)
    expect(hedged).toMatch(/Shares are of characters\.$/)
  })

  it('the side panel note shows whatever the on/off state, and not twice', () => {
    const on = askAiReport({ aiEnabled: true, chat: [], aiInserts: 1, unmatched: { unmatched: 1, unmatchedChars: 594 } })
    expect(on.unmatchedNote).toMatch(/^1 of 1 Ask AI insert \(594 characters\) is labelled Ask AI, but no saved answer contains its text/)
    const off = askAiReport({ aiEnabled: false, chat: [], aiInserts: 1, unmatched: { unmatched: 1, unmatchedChars: 594 } })
    expect(off.insertsUnverified).toBe(true)
    expect(off.unmatchedNote).toBeNull()
    expect(askAiReport({ aiEnabled: true, chat: [], aiInserts: 1 }).unmatchedNote).toBeNull()
  })
})

describe('class comparison', () => {
  const metric = (you: number, p25: number, p50: number, p75: number) => ({ you, p25, p50, p75 })
  it('never marks Words typed amber, and says what it leaves out', () => {
    const cohort = { available: true, n: 12, metrics: { activeMs: metric(9e5, 6e5, 8e5, 1e6), typedWords: metric(50, 300, 380, 450), pastePct: metric(0, 0, 0, 0) } }
    const html = renderToStaticMarkup(createElement(CohortCompare, { cohort: cohort as never }))
    expect(html).toContain('Words typed (incl. later deleted)')
    expect(html).toContain('Pasted and Ask AI text are not counted')
    expect(html).not.toContain('amber')
    expect(html).not.toContain('Words written')
  })
  it('says a failed load, with a retry, and shows a placeholder while loading', () => {
    const failed = renderToStaticMarkup(createElement(CohortCompare, { cohort: null, state: 'error', onRetry: () => {} }))
    expect(failed).toContain('The class comparison could not be loaded.')
    expect(failed).toContain('Try again')
    expect(renderToStaticMarkup(createElement(CohortCompare, { cohort: null, state: 'loading' }))).toContain('animate-pulse')
    expect(renderToStaticMarkup(createElement(CohortCompare, { cohort: null }))).toBe('')
  })
})

describe('replay scrubber', () => {
  const ev = (id: number, source: string): ServerEvent =>
    ({ id, sessionId: 's', ts: 1000 + id, source, delta: 120, steps: [], pastedTextLen: 120 }) as ServerEvent
  it('draws a paste of the student’s own text neutral, and a deleted paste as an uncited paste that was deleted', () => {
    const events = [ev(1, 'input'), ev(2, 'paste'), ev(3, 'paste')]
    const html = renderToStaticMarkup(createElement(Scrubber, {
      events, idx: 2, onChange: () => {},
      pasteOutcomes: new Map([[2, 'own' as const], [3, 'deleted' as const]]),
    }))
    expect(html).toContain('aria-label="Paste of text already in the document · +120 chars (keeps its earlier origin)"')
    expect(html).toContain('aria-label="Uncited paste · +120 chars (later deleted)"')
    expect(html).not.toContain('aria-label="Uncited paste · +120 chars"')
  })
})

describe('Type Flow hover card', () => {
  const metrics = {
    idx: 0, from: 1, to: 200, text: 'x', charCount: 198, keystrokeCount: 210, pasteEvents: 1, pasteCharsTotal: 194,
    pasteRatio: 0.98, revisionCount: 3, pausesPlanning: 2, ikiMean: 150, productProcessRatio: 0.9, activeMs: 40_000,
    largestSingleInsert: 194, detectionScore: null, hasAttributedSource: false, bin: 3, flag: false,
  } satisfies ParagraphMetrics
  it('reads the composition: own text moved by cut and paste is typed, not "Pasted 98%"', () => {
    const g = globalThis as { window?: unknown }
    const had = 'window' in g
    if (!had) g.window = { innerHeight: 800, innerWidth: 1200 }
    const html = renderToStaticMarkup(createElement(ParagraphTooltip, {
      metrics,
      composition: { typed: 198, internal_ai: 0, external_attributed: 0, external_unattributed: 0, residual: 0 },
      x: 0, y: 0,
    }))
    if (!had) delete g.window
    expect(html).not.toMatch(/Pasted|98%|fluency|Mixed signals/)
    expect(html).toContain('Typed in this recording. No pasted text.')
    // Counts something other than the side panel's "Pauses ≥2 s" tile (no
    // 3-minute cap, gaps spent in other paragraphs), so it is named apart.
    expect(html).toContain('Gaps ≥2 s between edits here')
    expect(html).not.toContain('Pauses ≥2 s')
  })
})

describe('HelpTip layout', () => {
  it('keeps its hidden description inside a positioned wrapper with the button', () => {
    const html = renderToStaticMarkup(createElement(HelpTip, { topic: 'Review priority', className: 'self-center' }, 'An advisory band.'))
    expect(html).toMatch(/^<span class="relative inline-flex align-middle self-center"><button/)
    expect(html).toMatch(/class="sr-only">An advisory band\.<\/span><\/span>$/)
  })
})

describe('Ask AI text that also appears in the student’s own question (annotate-only)', () => {
  // The answer repeated a passage the student put in the question. The insert
  // matches a saved answer and stays Ask AI; the report only notes where else
  // the text appears, never where it came from.
  const EXT = 'The Treaty of Westphalia in 1648 established the modern principle of state sovereignty, ending decades of religious war across Europe.'
  const s = new EditSim()
  s.type(S1)
  s.wait(5_000)
  s.paste(EXT, 'ai')
  const T = s.events[0].ts
  const events = s.events.map((e) => ({ ...e, receivedAt: new Date(e.ts + 50).toISOString() })) as ServerEvent[]
  const chat = [
    { id: 'q1', role: 'user', content: `Repeat this back to me exactly: ${EXT}`, createdAt: new Date(T + 1_000).toISOString() },
    { id: 'a1', role: 'assistant', content: `Sure: ${EXT}`, createdAt: new Date(T + 2_000).toISOString() },
  ]
  const prov = computeProvenance(schema, [], s.events)
  const report = buildInstructorReport(prov, [])
  const session = computeSessionMetrics(s.events)

  it('the headline keeps "transcript on record" and adds the note; the side panel says only what is known', { timeout: 20_000 }, () => {
    const links = alignInteraction(events, chat).links
    const aiId = events.find((e) => e.source === 'ai')!.id
    expect(links.get(aiId)).toMatchObject({ messageId: 'a1', echoesQuestion: 1 })
    const match = aiInsertMatches(events, links, keptAiInsertTs(prov))
    expect(match).toEqual({ inserts: 1, insertsKept: 1, unmatched: 0, unmatchedChars: 0, unmatchedKept: 0, echoes: 1, echoChars: EXT.length, echoesKept: 1 })
    const line = headline(report, session, { inserts: match.insertsKept, unmatched: match.unmatchedKept, echoes: match.echoesKept })
    expect(line).toMatch(/from Ask AI \(transcript on record; 1 of 1 insert still in the text shares text with the student’s own question\)/)
    const panel = askAiReport({ aiEnabled: true, chat, aiInserts: 1, unmatched: match })
    expect(panel.unmatchedNote).toBeNull()
    expect(panel.echoNote).toMatch(/^1 of 1 Ask AI insert has text that also appears, in whole or in part, in the student’s own earlier question \(the transcript shows which question and how much\)/)
    expect(panel.echoNote).toContain('still counted as Ask AI; the categories are unchanged')
    expect(`${line} ${panel.echoNote}`).not.toMatch(/not where|came from the student|only repeated|repeats the student/)
  })

  it('names both kinds when an attempt has both, and stays plain when neither', () => {
    expect(headline(report, session, { inserts: 3, unmatched: 1, echoes: 1 }))
      .toMatch(/labelled Ask AI \(1 of 3 inserts still in the text matches no saved answer; 1 shares text with the student’s own question\)/)
    expect(headline(report, session, { inserts: 2, unmatched: 0, echoes: 0 })).toMatch(/from Ask AI \(transcript on record\)/)
    expect(askAiReport({ aiEnabled: true, chat: [], aiInserts: 1, unmatched: { unmatched: 0, unmatchedChars: 0 } }).echoNote).toBeNull()
  })
})

describe('an unmatched Ask AI insert that is not in the final text', () => {
  // The challenger's repro: an 'ai' insert no saved answer contains, deleted
  // again; then an insert of a saved answer. All remaining Ask AI text matches.
  const OTHER = 'Text labelled Ask AI that no saved answer contains, inserted and then deleted again by the student.'
  const ANS = 'A strong thesis names a claim a fair reader could dispute, then says why the claim matters to the argument.'
  const s = new EditSim()
  s.type(S1)
  s.wait(5_000)
  s.paste(OTHER, 'ai')
  s.selectDelete(OTHER.length)
  s.wait(5_000)
  s.paste(ANS, 'ai')
  const T = s.events[0].ts
  const events = s.events.map((e) => ({ ...e, receivedAt: new Date(e.ts + 50).toISOString() })) as ServerEvent[]
  const chat = [
    { id: 'q1', role: 'user', content: 'What makes a thesis strong?', createdAt: new Date(T + 1_000).toISOString() },
    { id: 'a1', role: 'assistant', content: ANS, createdAt: new Date(T + 2_000).toISOString() },
  ]
  const prov = computeProvenance(schema, [], s.events)
  const report = buildInstructorReport(prov, [])
  const session = computeSessionMetrics(s.events)

  it('casts no doubt on the Ask AI share: the headline says "transcript on record" and the note says it was removed', { timeout: 20_000 }, () => {
    expect(prov.stepsSkipped).toBe(0)
    const links = alignInteraction(events, chat).links
    const match = aiInsertMatches(events, links, keptAiInsertTs(prov))
    expect(match).toMatchObject({ inserts: 2, insertsKept: 1, unmatched: 1, unmatchedChars: OTHER.length, unmatchedKept: 0 })
    const u = match.unmatchedKept > 0 || match.echoesKept > 0 ? { inserts: match.insertsKept, unmatched: match.unmatchedKept, echoes: match.echoesKept } : undefined
    expect(u).toBeUndefined()
    expect(headline(report, session, u)).toMatch(/from Ask AI \(transcript on record\)/)
    const note = askAiReport({ aiEnabled: true, chat, aiInserts: 2, unmatched: match }).unmatchedNote
    expect(note).toMatch(/^1 of 2 Ask AI inserts \(\d+ characters\) is labelled Ask AI, but no saved answer contains its text\. None of the final document’s Ask AI text comes from it, so it does not affect the Ask AI share\.$/)
    expect(note).not.toMatch(/Check the transcript/)
  })

  it('mixed: one unmatched insert deleted, one kept; the headline counts over the inserts still in the text', { timeout: 20_000 }, () => {
    const m = new EditSim()
    m.type(S1)
    m.paste(OTHER, 'ai')
    m.selectDelete(OTHER.length)
    m.paste(ANS, 'ai')
    const KEPT = ' Another passage labelled Ask AI that no saved answer contains, and the student kept this one.'
    m.paste(KEPT, 'ai')
    const p = computeProvenance(schema, [], m.events)
    const evs = m.events.map((e) => ({ ...e, receivedAt: new Date(e.ts + 50).toISOString() })) as ServerEvent[]
    const t0 = m.events[0].ts
    const match = aiInsertMatches(evs, alignInteraction(evs, [
      { id: 'q1', role: 'user', content: 'What makes a thesis strong?', createdAt: new Date(t0 + 1_000).toISOString() },
      { id: 'a1', role: 'assistant', content: ANS, createdAt: new Date(t0 + 2_000).toISOString() },
    ]).links, keptAiInsertTs(p))
    expect(match).toMatchObject({ inserts: 3, insertsKept: 2, unmatched: 2, unmatchedKept: 1 })
    const line = headline(buildInstructorReport(p, []), computeSessionMetrics(m.events), { inserts: match.insertsKept, unmatched: match.unmatchedKept, echoes: match.echoesKept })
    // "still in the text": the side panel counts all 3 inserts, the headline only those the final text holds.
    expect(line).toMatch(/labelled Ask AI \(1 of 2 inserts still in the text matches no saved answer\)/)
    const note = askAiReport({ aiEnabled: true, chat: [], aiInserts: 3, unmatched: match }).unmatchedNote
    expect(note).toMatch(/^2 of 3 Ask AI inserts \(\d+ characters\) are labelled Ask AI, but no saved answer contains their text\. Ask AI text in the final document comes from 1 of them\. Check the transcript before treating it as sanctioned help\.$/)
  })

  it('without a usable replay nothing is claimed about survival: the doubt stays', () => {
    const links = alignInteraction(events, chat).links
    const match = aiInsertMatches(events, links, keptAiInsertTs({ ...prov, stepsSkipped: 1 }))
    expect(match.unmatchedKept).toBe(1)
    expect(askAiReport({ aiEnabled: true, chat, aiInserts: 2, unmatched: match }).unmatchedNote).toMatch(/Check the transcript before treating it as sanctioned help\.$/)
  })
})

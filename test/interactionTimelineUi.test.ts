/**
 * The instructor-facing Ask AI timeline pieces render the alignment honestly:
 * questions in the Activity timeline, links between inserts and answers, the
 * clock caveat as visible text, and markers under the replay scrubber.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ServerEvent } from '../src/lib/api'
import { aggregateEvents } from '../src/lib/aggregate'
import { alignInteraction, type AlignableMessage } from '../src/lib/interactionAlign'
import {
  ActivityTimeline,
  AskAiPanel,
  PromptLane,
  ReplayAskAiStrip,
  clockNote,
  interleaveQuestions,
} from '../src/components/InteractionTimeline'

const T0 = 1_700_000_000_000
const OFFSET = 125_000 // device clock 2 m 5 s behind the server
const ANSWER = 'Start each paragraph with the claim it supports, then give the evidence.'

function ev(id: number, ts: number, source = 'input', text = 'a'): ServerEvent {
  const flushAt = T0 + (Math.floor((ts - T0) / 2000) + 1) * 2000
  return {
    id, sessionId: 's', ts, source, delta: text.length,
    steps: [{ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text }] } }],
    pastedTextLen: source === 'ai' ? text.length : null,
    receivedAt: new Date(flushAt + OFFSET + 30).toISOString(),
  }
}

/** Typing, a pause where the student asks Ask AI, the insert, more typing. */
function fixture() {
  const events: ServerEvent[] = []
  let id = 1
  for (let i = 0; i < 30; i++) events.push(ev(id++, T0 + i * 250))
  events.push(ev(id++, T0 + 60_000, 'ai', ANSWER)) // inserted after the answer
  events.push(ev(id++, T0 + 65_000, 'ai', 'Some words that no saved answer contains at all.'))
  for (let i = 0; i < 30; i++) events.push(ev(id++, T0 + 70_000 + i * 250))
  const chat: AlignableMessage[] & Array<{ sessionId: string; role: 'user' | 'assistant' }> = [
    { id: 'q1', sessionId: 's', role: 'user', content: 'How should I structure my paragraphs?', createdAt: new Date(T0 + 40_000 + OFFSET).toISOString() },
    { id: 'a1', sessionId: 's', role: 'assistant', content: ANSWER, createdAt: new Date(T0 + 45_000 + OFFSET).toISOString() },
    { id: 'q2', sessionId: 's', role: 'user', content: 'Can you write my conclusion?', createdAt: new Date(T0 + 67_000 + OFFSET).toISOString() },
  ]
  return { events, chat, alignment: alignInteraction(events, chat) }
}

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) =>
  renderToStaticMarkup(el).replace(/<!-- -->/g, '').replace(/&#x27;/g, "'").replace(/&quot;/g, '"')
/** Visible text only (markup stripped). */
const text = (el: Parameters<typeof renderToStaticMarkup>[0]) => html(el).replace(/<[^>]+>/g, '')

describe('Ask AI side panel', () => {
  it('links the matched insert to its answer and words the unmatched one as context', () => {
    const { events, chat, alignment } = fixture()
    const out = html(createElement(AskAiPanel, { events, chatMessages: chat, alignment, selectedTs: null, onRevealPaste: () => {}, onInspect: () => {} }))
    expect(out).toContain('Ask AI · 2 inserts · 2 questions')
    expect(out).toContain('Matches the answer to question #1')
    expect(out).toContain('View in transcript')
    expect(out).toContain('Not matched to a saved answer')
    expect(out).toContain('This does not change the report’s categories.')
    // Transcript: placed on the writing record, with the clock difference said in visible text.
    expect(out).toContain('about 2m 5s behind the server')
    expect(out).toContain('Student · question #1')
    expect(out).toContain('Ask AI · answer to #1')
    expect(out).toContain('Inserted into the document 1m in')
    expect(out).toContain('Show in replay')
    expect(out).toContain('No saved answer.') // q2 was never answered
    expect(out).toMatch(/Server time \d{1,2}:\d\d:\d\d [AP]M · on the writing record’s clock/)
  })

  it('says plainly when chat could not be corrected for the device clock', () => {
    const { events, chat } = fixture()
    const legacy = events.map((e) => ({ ...e, receivedAt: undefined }))
    const a = alignInteraction(legacy, chat)
    expect(clockNote(a)).toMatch(/^Chat times are server times\. This recording has no usable receive times/)
    const out = html(createElement(AskAiPanel, { events: legacy, chatMessages: chat, alignment: a, selectedTs: null, onRevealPaste: () => {} }))
    expect(out).toContain('not corrected for the device clock')
    expect(out).not.toContain('Show in replay') // no replay handler given
  })

  it('renders nothing when there was no Ask AI use', () => {
    const events = [ev(1, T0)]
    expect(html(createElement(AskAiPanel, { events, chatMessages: [], alignment: alignInteraction(events, []), selectedTs: null, onRevealPaste: () => {} }))).toBe('')
  })
})

describe('Activity timeline', () => {
  it('puts each question after the burst it followed, and tags AI inserts with their answer', () => {
    const { events, alignment } = fixture()
    const rows = interleaveQuestions(aggregateEvents(events), alignment.turns)
    const kinds = rows.map((r) => (r.kind === 'burst' ? r.burst.type : `${r.kind === 'question' ? 'Q' : 'A'}${r.turn.promptNo}`))
    expect(kinds).toEqual(['input', 'Q1', 'ai', 'ai', 'Q2', 'input'])
    const out = text(createElement(ActivityTimeline, { events, alignment, onInspect: () => {} }))
    expect(out).toContain('Activity timeline · edits and Ask AI questions')
    expect(out).toContain('Asked Ask AI (#1) · answered after 5s')
    expect(out).toContain('Asked Ask AI (#2) · no answer saved')
    expect(out).toContain('“How should I structure my paragraphs?”')
    expect(out).toContain('Ask AI insert · from the answer to #1')
    expect(out).toContain('Ask AI insert · not matched to a saved answer')
    expect(out.indexOf('Asked Ask AI (#1)')).toBeLessThan(out.indexOf('from the answer to #1'))
  })

  it('gives a slow answer its own row when the student was already writing again', () => {
    const { events, chat } = fixture()
    // The answer to #2 is saved only after the student typed on (T0 + 75 s).
    const slow = [...chat, { id: 'a2', sessionId: 's', role: 'assistant' as const, content: 'A late reply about conclusions.', createdAt: new Date(T0 + 75_000 + OFFSET).toISOString() }]
    const alignment = alignInteraction(events, slow)
    const kinds = interleaveQuestions(aggregateEvents(events), alignment.turns)
      .map((r) => (r.kind === 'burst' ? r.burst.type : `${r.kind === 'question' ? 'Q' : 'A'}${r.turn.promptNo}`))
    expect(kinds).toEqual(['input', 'Q1', 'ai', 'ai', 'Q2', 'input', 'A2'])
    const out = text(createElement(ActivityTimeline, { events, alignment }))
    expect(out).toContain('Asked Ask AI (#2) · answered after 8s')
    expect(out).toContain('Ask AI answered (#2)“A late reply about conclusions.”')
  })

  it('handles questions before the first edit and sessions with no edits', () => {
    const chat: AlignableMessage[] = [{ id: 'q0', role: 'user', content: 'hi', createdAt: new Date(T0 - 60_000).toISOString() }]
    const events = [ev(1, T0), ev(2, T0 + 100)]
    const rows = interleaveQuestions(aggregateEvents(events), alignInteraction(events, chat).turns)
    expect(rows[0].kind).toBe('question')
    expect(interleaveQuestions([], alignInteraction([], chat).turns).map((r) => r.kind)).toEqual(['question'])
  })
})

describe('replay', () => {
  it('marks each question under the scrubber at its edit index, as a labelled button', () => {
    const { events, alignment } = fixture()
    const out = html(createElement(PromptLane, { alignment, total: events.length, currentIdx: 40, onSeek: () => {} }))
    expect(out).toContain('aria-label="Ask AI questions on the timeline"')
    const q1 = alignment.turnById.get('q1')!
    expect(q1.afterIdx).toBe(29)
    expect(out).toContain(`left:${((q1.afterIdx + 1) / events.length) * 100}%`)
    expect(out).toMatch(/aria-label="Ask AI question #1, \d+s in: “How should I structure my paragraphs\?”\. Show the document at this point\."/)
    expect((out.match(/<button/g) ?? []).length).toBe(2)
  })

  it('merges questions too close to click apart into one marker with a count', () => {
    const events = Array.from({ length: 400 }, (_, i) => ev(i + 1, T0 + i * 1_000))
    const chat: AlignableMessage[] = [
      { id: 'q1', role: 'user', content: 'first', createdAt: new Date(T0 + 100_500 + OFFSET).toISOString() },
      { id: 'q2', role: 'user', content: 'second', createdAt: new Date(T0 + 103_500 + OFFSET).toISOString() },
      { id: 'q3', role: 'user', content: 'third', createdAt: new Date(T0 + 300_500 + OFFSET).toISOString() },
    ]
    const out = html(createElement(PromptLane, { alignment: alignInteraction(events, chat), total: events.length, currentIdx: 0, onSeek: () => {} }))
    expect((out.match(/<button/g) ?? []).length).toBe(2)
    expect(out).toContain('Ask AI questions #1–#2')
  })

  it('shows how many questions were asked by the playhead, and which answer an insert matches', () => {
    const { events, alignment } = fixture()
    const aiIdx = events.findIndex((e) => e.source === 'ai')
    const out = html(createElement(ReplayAskAiStrip, { alignment, events, currentIdx: aiIdx }))
    expect(out).toContain('Ask AI: 1 of 2 questions asked by this point · latest #1')
    expect(out).toContain('This insert matches the answer to question #1.')
    expect(out).toContain('Show answer')
    // Text is behind a click: the panel is hidden until asked for.
    expect(out).toMatch(/<div id="[^"]+" hidden=""/)
    const unmatched = html(createElement(ReplayAskAiStrip, { alignment, events, currentIdx: aiIdx + 1 }))
    expect(unmatched).toContain('No saved answer contains the text of this Ask AI insert.')
    const before = html(createElement(ReplayAskAiStrip, { alignment, events, currentIdx: 3 }))
    expect(before).toContain('0 of 2 questions asked by this point')
    expect(before).not.toContain('Show question')
  })

  it('renders nothing for a recording without Ask AI', () => {
    const events = [ev(1, T0)]
    expect(html(createElement(ReplayAskAiStrip, { alignment: alignInteraction(events, []), events, currentIdx: 0 }))).toBe('')
    expect(html(createElement(PromptLane, { alignment: alignInteraction(events, []), total: 1, currentIdx: 0, onSeek: () => {} }))).toBe('')
  })
})

// Audit batch 4, items 36 (report side) and 41.
describe('echo and clock-uncertainty notes', () => {
  it('an insert whose text also appears in the student’s own question says so, as context only', () => {
    const EXT = 'The Treaty of Westphalia in 1648 established the modern principle of state sovereignty, ending decades of religious war across Europe.'
    const events: ServerEvent[] = []
    let id = 1
    for (let i = 0; i < 30; i++) events.push(ev(id++, T0 + i * 250))
    events.push(ev(id++, T0 + 60_000, 'ai', EXT))
    const chat = [
      { id: 'q1', sessionId: 's', role: 'user' as const, content: `Repeat this back exactly: ${EXT}`, createdAt: new Date(T0 + 40_000 + OFFSET).toISOString() },
      { id: 'a1', sessionId: 's', role: 'assistant' as const, content: `Sure: ${EXT}`, createdAt: new Date(T0 + 45_000 + OFFSET).toISOString() },
    ]
    const alignment = alignInteraction(events, chat)
    const panel = text(createElement(AskAiPanel, { events, chatMessages: chat, alignment, selectedTs: null, onRevealPaste: () => {} }))
    expect(panel).toContain('also appears in the student’s own question #1')
    expect(panel).toContain('does not change the report’s categories')
    // Says only where else the text appears, never where it came from.
    expect(panel).not.toMatch(/not where|came from the student|only repeated/)
    const timeline = text(createElement(ActivityTimeline, { events, alignment }))
    expect(timeline).toContain('also in the student’s own question #1')
  })
  it('an answer that quotes one long sentence of the student inside a longer reply says "part of this text", in a muted colour', () => {
    // The run rule (one verbatim run of more than 20 words) marks this insert
    // even though the question holds only a small share of it.
    const Q = 'The industrial revolution changed how ordinary families in northern English towns earned their living because the new factories replaced the small workshops they had run for generations.'
    const advice = Array.from({ length: 12 }, (_, i) => `Point ${i + 1}: think about which evidence supports the claim, and say plainly why it matters to the argument you are making here.`).join(' ')
    const ANS = `You wrote: "${Q}" ${advice}`
    const events: ServerEvent[] = []
    let id = 1
    for (let i = 0; i < 30; i++) events.push(ev(id++, T0 + i * 250))
    events.push(ev(id++, T0 + 60_000, 'ai', ANS))
    const chat = [
      { id: 'q1', sessionId: 's', role: 'user' as const, content: `Feedback on: ${Q}`, createdAt: new Date(T0 + 40_000 + OFFSET).toISOString() },
      { id: 'a1', sessionId: 's', role: 'assistant' as const, content: ANS, createdAt: new Date(T0 + 45_000 + OFFSET).toISOString() },
    ]
    const alignment = alignInteraction(events, chat)
    const link = [...alignment.links.values()][0]
    expect(link.echoesQuestion).toBe(1)
    expect(link.echoShare).toBeLessThan(0.5)
    const markup = html(createElement(AskAiPanel, { events, chatMessages: chat, alignment, selectedTs: null, onRevealPaste: () => {} }))
    const panel = markup.replace(/<[^>]+>/g, '')
    expect(panel).toMatch(/Part of this text \(about \d+%\) also appears in the student’s own question #1/)
    expect(panel).not.toContain('This text also appears')
    // Context only: not styled as a warning.
    expect(markup).not.toMatch(/amber[^"]*">[^<]*also appears in the student/)
    const timeline = text(createElement(ActivityTimeline, { events, alignment }))
    expect(timeline).toMatch(/partly \(about \d+%\) in the student’s own question #1/)
  })
  it('the clock note no longer claims a bound, and a marked turn shows that its time is approximate', () => {
    const { events, chat, alignment } = fixture()
    expect(clockNote(alignment)).toContain('usually to within a few seconds')
    const marked = { ...alignment, turns: alignment.turns.map((t) => (t.id === 'q1' ? { ...t, clockUncertainMs: 60_000 } : t)) }
    expect(clockNote(marked)).toContain('Some turns are marked as uncertain')
    const panel = text(createElement(AskAiPanel, { events, chatMessages: chat, alignment: marked, selectedTs: null, onRevealPaste: () => {}, defaultTranscriptOpen: true }))
    expect(panel).toContain('placement uncertain by up to about 1m')
  })
})

/**
 * An Ask AI insert is never linked to an answer saved AFTER the insert reached
 * the server (src/lib/interactionAlign.ts). Answers are saved before they are
 * shown, and events.received_at and chat_messages.created_at come from the same
 * database clock, so with trusted receipt times a later answer cannot be the
 * source. Linking it anyway clamped that answer, and its question, back to the
 * insert's time on the timeline and in askai.csv.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ServerEvent } from '../src/lib/api'
import { alignInteraction, linkAiInserts, type AlignableEvent, type AlignableMessage } from '../src/lib/interactionAlign'
import { AskAiPanel, ReplayAskAiStrip } from '../src/components/InteractionTimeline'

const T0 = 1_700_000_000_000
const LAG = 500 // server − device, plus send wait: every batch arrives 500 ms after its last edit
const TEXT = 'Lead with the strongest evidence first, then explain why it supports the claim.'

function typed(n: number): AlignableEvent[] {
  // One edit per batch, every 500 ms: plenty of agreeing receipt batches.
  return Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    ts: T0 + i * 500,
    source: 'input',
    steps: [{ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text: 'a' }] } }],
    receivedAt: new Date(T0 + i * 500 + LAG).toISOString(),
  }))
}

function aiAt(ts: number, receivedMs: number, id = 100): AlignableEvent {
  return {
    id,
    ts,
    source: 'ai',
    steps: [{ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text: TEXT }] } }],
    receivedAt: new Date(receivedMs).toISOString(),
  }
}

const msg = (id: string, role: 'user' | 'assistant', serverMs: number, content: string): AlignableMessage => ({
  id, role, content, createdAt: new Date(serverMs).toISOString(),
})

const session = () => [...typed(40), aiAt(T0 + 21_000, T0 + 21_500)].sort((a, b) => a.ts - b.ts)

describe('Ask AI insert links respect causality on a trusted clock', () => {
  it('does not link an insert to an answer saved after the insert arrived, and leaves that turn in place', () => {
    const chat = [
      msg('q1', 'user', T0 + 1_000, 'How should I start?'),
      msg('a1', 'assistant', T0 + 2_000, 'Something unrelated about structure and topic sentences.'),
      msg('q2', 'user', T0 + 55_000, 'And the next paragraph?'),
      msg('a2', 'assistant', T0 + 60_000, `Here is a suggestion. ${TEXT} Keep it short.`),
    ]
    const a = alignInteraction(session(), chat)
    expect(a.clock).toMatchObject({ basis: 'device_corrected', offsetMs: LAG })

    const link = a.links.get(100)!
    expect(link).toMatchObject({ messageId: null, promptNo: null, candidates: 1, laterMatches: 1 })
    // Not counted as inserted from a2 (askai.csv inserted_count) …
    expect(a.turnById.get('a2')!.insertEventIds).toEqual([])
    // … and neither a2 nor its question is pulled back to the insert's time.
    expect(a.turnById.get('q2')!.alignedMs).toBe(T0 + 55_000 - LAG)
    expect(a.turnById.get('a2')!.alignedMs).toBe(T0 + 60_000 - LAG)
  })

  it('still links an answer saved before the insert arrived, within the clock slack', () => {
    // Saved 800 ms "after" the batch's receipt: rounding between two rows of the
    // same database clock, absorbed by the slack.
    const a = alignInteraction(session(), [
      msg('q1', 'user', T0 + 15_000, 'Give me an opening.'),
      msg('a1', 'assistant', T0 + 22_300, TEXT),
    ])
    expect(a.links.get(100)).toMatchObject({ messageId: 'a1', promptNo: 1, candidates: 1, laterMatches: 0 })
    expect(a.turnById.get('a1')!.insertEventIds).toEqual([100])
    // The answer is never drawn after the insert taken from it.
    expect(a.turnById.get('a1')!.alignedMs).toBeLessThanOrEqual(T0 + 21_000)
  })

  it('prefers the earlier answer when the same text is in one before and one after the insert', () => {
    const a = alignInteraction(session(), [
      msg('a-before', 'assistant', T0 + 10_000, TEXT),
      msg('a-after', 'assistant', T0 + 60_000, TEXT),
    ])
    expect(a.links.get(100)).toMatchObject({ messageId: 'a-before', candidates: 2, laterMatches: 0 })
    expect(a.turnById.get('a-after')!.alignedMs).toBe(T0 + 60_000 - LAG)
  })

  it('without usable receipt times keeps linking to the earliest matching answer', () => {
    const events = session()
    const turns = alignInteraction([], [msg('a2', 'assistant', T0 + 60_000, TEXT)]).turns
    expect(linkAiInserts(events, turns, { trustReceipts: false }).get(100)).toMatchObject({ messageId: 'a2', laterMatches: 0 })
    // An insert row with no receipt time cannot be ordered either.
    const noReceipt = events.map((e) => (e.id === 100 ? { ...e, receivedAt: null } : e))
    expect(linkAiInserts(noReceipt, turns).get(100)).toMatchObject({ messageId: 'a2', laterMatches: 0 })
  })
})

describe('Ask AI panel copy for an insert matching only a later answer', () => {
  it('says the later answer cannot be the source, not that no answer contains the text', () => {
    const events = session().map((e) => ({
      ...e, sessionId: 's', delta: 1, pastedTextLen: e.source === 'ai' ? TEXT.length : null,
    })) as unknown as ServerEvent[]
    const chat = [
      { ...msg('q2', 'user', T0 + 55_000, 'And the next paragraph?'), sessionId: 's' },
      { ...msg('a2', 'assistant', T0 + 60_000, TEXT), sessionId: 's' },
    ] as AlignableMessage[] & Array<{ sessionId: string; role: 'user' | 'assistant' }>
    const alignment = alignInteraction(events, chat)
    const text = (el: Parameters<typeof renderToStaticMarkup>[0]) =>
      renderToStaticMarkup(el).replace(/<!-- -->/g, '').replace(/<[^>]+>/g, '')
    const panel = text(createElement(AskAiPanel, { events, chatMessages: chat, alignment, selectedTs: null, onRevealPaste: () => {}, onInspect: () => {} }))
    expect(panel).toContain('the only answer containing this text was saved after this insert reached the server, so it cannot be its source')
    expect(panel).not.toContain('no saved answer contains this text')
    const strip = text(createElement(ReplayAskAiStrip, { alignment, events, currentIdx: events.findIndex((e) => e.source === 'ai') }))
    expect(strip).toContain('its text is only in an answer saved after the insert')
    expect(strip).not.toContain('No saved answer contains')
  })
})

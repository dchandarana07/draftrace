/**
 * Ask AI on the writing timeline: the clock estimate, chat placement, and the
 * insert-to-answer link (src/lib/interactionAlign.ts).
 */
import { describe, expect, it } from 'vitest'
import { Fragment, Slice } from '@tiptap/pm/model'
import { EditSim, schema, S1, S2 } from './helpers/editSim'
import {
  CLOCK_AGREE_MS,
  alignInteraction,
  estimateClockOffset,
  fmtElapsed,
  insertedTextDeep,
  linkAiInserts,
  type AlignableEvent,
  type AlignableMessage,
} from '../src/lib/interactionAlign'
import { insertedText } from '../src/lib/sessionMetrics'
import { clearAiMessages, matchesAiMessage, registerAiMessage } from '../src/lib/aiSourceRegistry'

const T0 = 1_700_000_000_000
const FLUSH_MS = 2_000

/** Stamp receipt times the way the recorder + server produce them: events are
 *  sent on a fixed device-clock flush tick; every row of a batch gets the
 *  server time at which that batch arrived. offsetMs = server − device. */
function withReceipts<E extends { ts: number }>(events: E[], offsetMs: number, latencyMs = 40): Array<E & { receivedAt: string }> {
  const start = events[0]?.ts ?? 0
  return events.map((e) => {
    const flushAt = start + (Math.floor((e.ts - start) / FLUSH_MS) + 1) * FLUSH_MS
    return { ...e, receivedAt: new Date(flushAt + offsetMs + latencyMs).toISOString() }
  })
}

/** n typing events every gapMs from `from` (device clock). */
function typing(from: number, n: number, gapMs = 300, idStart = 1): AlignableEvent[] {
  return Array.from({ length: n }, (_, i) => ({
    id: idStart + i,
    ts: from + i * gapMs,
    source: 'input',
    steps: [{ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text: 'a' }] } }],
  }))
}

const msg = (id: string, role: 'user' | 'assistant', serverMs: number, content = `${role} ${id}`): AlignableMessage => ({
  id, role, content, createdAt: new Date(serverMs).toISOString(),
})

describe('clock offset estimate', () => {
  it('recovers a device clock 90 s ahead to within the flush interval', () => {
    const offset = -90_000
    const events = withReceipts(typing(T0, 200), offset)
    const est = estimateClockOffset(events)
    expect(est.basis).toBe('device_corrected')
    // Upper bound on the true offset, by at most one flush + latency.
    expect(est.offsetMs).toBeGreaterThanOrEqual(offset)
    expect(est.offsetMs).toBeLessThanOrEqual(offset + FLUSH_MS + 100)
  })

  it('still corrects a device clock that is hours off', () => {
    const offset = 3 * 3_600_000 + 17_000
    const est = estimateClockOffset(withReceipts(typing(T0, 100), offset))
    expect(est.basis).toBe('device_corrected')
    expect(Math.abs(est.offsetMs - offset)).toBeLessThan(FLUSH_MS + 100)
  })

  it('ignores batches that arrived late, even when most of them did', () => {
    const offset = 12_000
    const honest = withReceipts(typing(T0, 40), offset) // 6 batches
    // 60 events recovered after an outage: each in its own batch, minutes late.
    const late = typing(T0 + 20_000, 60, 1_000, 1000).map((e, i) => ({
      ...e, receivedAt: new Date(e.ts + offset + 600_000 + i * 7_000).toISOString(),
    }))
    const est = estimateClockOffset([...honest, ...late].sort((a, b) => a.ts - b.ts))
    expect(est.basis).toBe('device_corrected')
    expect(est.offsetMs).toBeGreaterThanOrEqual(offset)
    expect(est.offsetMs).toBeLessThanOrEqual(offset + FLUSH_MS + 100)
  })

  it('is not dragged by one far-off device timestamp', () => {
    const offset = 5_000
    const events = withReceipts(typing(T0, 60), offset)
    // One edit stamped a day in the future, delivered in its own batch.
    events.push({ id: 999, ts: T0 + 86_400_000, source: 'input', steps: [], receivedAt: new Date(T0 + 30_000 + offset).toISOString() })
    const est = estimateClockOffset(events)
    expect(est.offsetMs).toBeGreaterThanOrEqual(offset)
    expect(est.offsetMs).toBeLessThanOrEqual(offset + FLUSH_MS + 100)
  })

  it('falls back to server time when every row shares one backfilled receipt time', () => {
    const backfill = new Date(T0 + 7 * 86_400_000).toISOString()
    const events = typing(T0, 50).map((e) => ({ ...e, receivedAt: backfill }))
    expect(estimateClockOffset(events)).toEqual({ basis: 'server', offsetMs: 0, batches: 1 })
  })

  it('falls back to server time without receipt times, and without enough agreeing batches', () => {
    expect(estimateClockOffset(typing(T0, 10)).basis).toBe('server')
    expect(estimateClockOffset([]).basis).toBe('server')
    // Two batches only.
    const two = withReceipts(typing(T0, 10, 300), 0)
    expect(new Set(two.map((e) => e.receivedAt)).size).toBe(2)
    expect(estimateClockOffset(two).basis).toBe('server')
    // Three batches that disagree by minutes.
    const scattered = typing(T0, 3, 10_000).map((e, i) => ({ ...e, receivedAt: new Date(e.ts + i * 60_000).toISOString() }))
    expect(estimateClockOffset(scattered).basis).toBe('server')
    expect(CLOCK_AGREE_MS).toBeLessThan(60_000)
  })

  it('uses the batches around a turn when the device clock was changed mid-session', () => {
    // 30 min with the device 60 s behind, then the clock is corrected (offset 0).
    const before = withReceipts(typing(T0, 600, 3_000), 60_000)
    const after = withReceipts(typing(T0 + 1_800_000 + 60_000, 600, 3_000, 5000), 0)
    const events = [...before, ...after].sort((a, b) => a.ts - b.ts)
    const early = estimateClockOffset(events, T0 + 60_000 + 300_000)
    const late = estimateClockOffset(events, T0 + 1_800_000 + 60_000 + 1_200_000)
    expect(early.offsetMs).toBeGreaterThanOrEqual(60_000)
    expect(early.offsetMs).toBeLessThan(60_000 + FLUSH_MS + 100)
    expect(late.offsetMs).toBeGreaterThanOrEqual(0)
    expect(late.offsetMs).toBeLessThan(FLUSH_MS + 100)
  })
})

describe('placing chat turns on the edit log', () => {
  it('anchors a question asked between two bursts after the first burst', () => {
    const offset = 45_000
    const burst1 = typing(T0, 20) // T0 .. T0+5.7s
    const burst2 = typing(T0 + 60_000, 20, 300, 100)
    const events = withReceipts([...burst1, ...burst2], offset)
    // Asked 30 s (device) after the first burst ended; answer saved 4 s later.
    const askedServer = T0 + 5_700 + 30_000 + offset
    const a = alignInteraction(events, [msg('q1', 'user', askedServer), msg('a1', 'assistant', askedServer + 4_000)])
    expect(a.clock.basis).toBe('device_corrected')
    const [q, ans] = a.turns
    expect(q.afterIdx).toBe(19)
    expect(ans.afterIdx).toBe(19)
    expect(q.promptNo).toBe(1)
    expect(q.replyId).toBe('a1')
    expect(q.replyAfterMs).toBe(4_000)
    expect(ans.questionId).toBe('q1')
    expect(ans.promptNo).toBe(1)
    // On the device clock, within the flush bound (moved earlier, never later).
    expect(q.alignedMs).toBeLessThanOrEqual(T0 + 35_700)
    expect(q.alignedMs).toBeGreaterThan(T0 + 35_700 - FLUSH_MS - 100)
    expect(fmtElapsed(q.elapsedMs)).toMatch(/^3\ds in$/)
    // About 35 s into a 65.7 s span (54%): the third quarter, as in the paper's split.
    expect(Math.floor(q.fraction * 4) + 1).toBe(3)
  })

  it('places turns before the first edit and after the last', () => {
    const events = withReceipts(typing(T0, 30), 0)
    const a = alignInteraction(events, [
      msg('q0', 'user', T0 - 120_000),
      msg('q9', 'user', T0 + 3_600_000),
    ])
    expect(a.turns[0].afterIdx).toBe(-1)
    expect(fmtElapsed(a.turns[0].elapsedMs)).toBe('before the first edit')
    expect(a.turns[1].afterIdx).toBe(events.length - 1)
    expect(a.turns[1].fraction).toBe(1)
  })

  it('pairs questions and answers, and tolerates a missing answer or a stray answer', () => {
    const events = withReceipts(typing(T0, 30), 0)
    const a = alignInteraction(events, [
      msg('a0', 'assistant', T0 + 500),
      msg('q1', 'user', T0 + 1_000),
      msg('q2', 'user', T0 + 2_000),
      msg('a2', 'assistant', T0 + 3_000),
    ])
    const byId = a.turnById
    expect(a.questions).toBe(2)
    expect(byId.get('a0')!.promptNo).toBeNull()
    expect(byId.get('q1')!.replyId).toBeNull()
    expect(byId.get('q1')!.replyAfterMs).toBeNull()
    expect(byId.get('q2')!.replyId).toBe('a2')
    expect(byId.get('a2')!.promptNo).toBe(2)
  })

  it('works with no events at all', () => {
    const a = alignInteraction([], [msg('q1', 'user', T0)])
    expect(a.clock.basis).toBe('server')
    expect(a.turns[0]).toMatchObject({ afterIdx: -1, elapsedMs: null, fraction: 0 })
  })

  it('keeps server order and monotone anchors when local offsets differ', () => {
    // Device clock jumps BACK by 5 minutes mid-session (offset 0 → +300 s):
    // per-window offsets would put a later turn before an earlier one.
    const before = withReceipts(typing(T0, 400, 3_000), 0) // 20 min
    const after = withReceipts(typing(T0 + 1_200_000 - 300_000 + 3_000, 400, 3_000, 5000), 300_000)
    const events = [...before, ...after].sort((x, y) => x.ts - y.ts)
    const msgs = Array.from({ length: 12 }, (_, i) => msg(`m${i}`, i % 2 ? 'assistant' : 'user', T0 + 1_700_000 + i * 20_000))
    const a = alignInteraction(events, msgs)
    expect(a.turns.map((t) => t.id)).toEqual(msgs.map((m) => m.id))
    // The scenario really does mix offsets (otherwise this test proves nothing).
    expect(new Set(a.turns.map((t) => Math.round(t.offsetMs / 60_000))).size).toBeGreaterThan(1)
    for (let i = 1; i < a.turns.length; i++) {
      expect(a.turns[i].alignedMs).toBeGreaterThanOrEqual(a.turns[i - 1].alignedMs)
      expect(a.turns[i].afterIdx).toBeGreaterThanOrEqual(a.turns[i - 1].afterIdx)
    }
  })

  it('never changes the recorded events', () => {
    const events = withReceipts(typing(T0, 40), 7_000)
    const copy = JSON.parse(JSON.stringify(events))
    alignInteraction(events, [msg('q1', 'user', T0 + 3_000), msg('a1', 'assistant', T0 + 5_000)])
    expect(events).toEqual(copy)
  })
})

// ── Insert ↔ answer links, on steps a real editor produces ──────────────────

const ANSWER_SHORT = 'Try a topic sentence.'
const ANSWER_MD = [
  '**Structure tip:** start each paragraph with its claim.',
  '',
  '- Lead with the strongest evidence first',
  '- Explain why it supports the claim',
  '',
  'Then link back to your thesis.',
].join('\n')

/** The slice ProseMirror builds for a plain-text paste: one paragraph per line. */
function plainTextPasteSlice(text: string): Slice {
  const blocks = text.split(/(?:\r\n?|\n)+/).map((line) => schema.node('paragraph', null, line ? [schema.text(line)] : []))
  return new Slice(Fragment.from(blocks), 1, 1)
}

/** Simulate a session with chat; events get receipt times, chat gets server times. */
function sessionWith(build: (sim: EditSim) => void, offsetMs = 20_000) {
  const sim = new EditSim()
  sim.t = T0
  build(sim)
  return withReceipts(sim.events, offsetMs)
}

describe('linking Ask AI inserts to saved answers', () => {
  const offset = 20_000

  it('links an Insert-button event to the answer with the same text', () => {
    let insertDevice = 0
    const events = sessionWith((sim) => {
      sim.type(S1.slice(0, 30))
      sim.wait(8_000)
      sim.paste(ANSWER_MD, 'ai') // tr.insertText(answer): one text node
      insertDevice = sim.t
      sim.type(' ok')
    }, offset)
    const chat = [msg('q1', 'user', insertDevice + offset - 9_000), msg('a1', 'assistant', insertDevice + offset - 6_000, ANSWER_MD)]
    const a = alignInteraction(events, chat)
    const aiEvent = events.find((e) => e.source === 'ai')!
    expect(a.links.get(aiEvent.id)).toMatchObject({ messageId: 'a1', promptNo: 1, candidates: 1 })
    expect(a.turnById.get('a1')!.insertEventIds).toEqual([aiEvent.id])
    expect(a.turnById.get('a1')!.afterIdx).toBeLessThan(events.indexOf(aiEvent))
  })

  it('links a manual multi-paragraph paste of a markdown answer through the nested slice', () => {
    const events = sessionWith((sim) => {
      sim.type(S2.slice(0, 20))
      sim.pasteSlice(plainTextPasteSlice(ANSWER_MD), 'ai')
    }, offset)
    const aiEvent = events.find((e) => e.source === 'ai')!
    // The top-level reader the metrics use sees nothing here — the reason for the deep one.
    expect(insertedText((aiEvent.steps as unknown[])[0])).toBe('')
    expect(insertedTextDeep(aiEvent.steps)).toContain('- Lead with the strongest evidence first - Explain why')
    const links = linkAiInserts(events, alignInteraction([], [msg('a1', 'assistant', T0, ANSWER_MD)]).turns)
    expect(links.get(aiEvent.id)?.messageId).toBe('a1')
  })

  it('links a part of an answer whose bullets and bold were lost in the paste', () => {
    const pasted = 'Lead with the strongest evidence first\nExplain why it supports the claim'
    const events = sessionWith((sim) => {
      sim.type('x')
      sim.pasteSlice(plainTextPasteSlice(pasted), 'ai')
    })
    const turns = alignInteraction([], [msg('a1', 'assistant', T0, ANSWER_MD)]).turns
    expect(linkAiInserts(events, turns).get(events.find((e) => e.source === 'ai')!.id)?.messageId).toBe('a1')
  })

  it('links a short Insert-button answer only on exact text', () => {
    const events = sessionWith((sim) => {
      sim.type('x')
      sim.paste(ANSWER_SHORT, 'ai')
      sim.paste('topic sentence', 'ai') // a short fragment: too common to attribute
    })
    const turns = alignInteraction([], [msg('a1', 'assistant', T0, ANSWER_SHORT)]).turns
    const ai = events.filter((e) => e.source === 'ai')
    const links = linkAiInserts(events, turns)
    expect(links.get(ai[0].id)?.messageId).toBe('a1')
    expect(links.get(ai[1].id)).toMatchObject({ messageId: null, candidates: 0 })
  })

  it('picks the latest identical answer saved before the insert reached the server', () => {
    let insertDevice = 0
    const events = sessionWith((sim) => {
      sim.type(S1.slice(0, 60)) // enough receipt batches for a corrected clock
      sim.wait(60_000)
      sim.paste(ANSWER_MD, 'ai')
      insertDevice = sim.t
    }, offset)
    expect(alignInteraction(events, []).clock.basis).toBe('device_corrected')
    const ins = insertDevice + offset
    const chat = [
      msg('a-old', 'assistant', ins - 50_000, ANSWER_MD),
      msg('a-new', 'assistant', ins - 5_000, ANSWER_MD),
      msg('a-after', 'assistant', ins + 120_000, ANSWER_MD), // saved after: never the source
    ]
    const a = alignInteraction(events, chat)
    const link = a.links.get(events.find((e) => e.source === 'ai')!.id)!
    expect(link.messageId).toBe('a-new')
    expect(link.candidates).toBe(3)
  })

  it('on a legacy recording (one backfilled receipt time) ties go to the earliest identical answer', () => {
    // receivedAt was backfilled weeks later for every row, so it is later than
    // every answer and cannot order them; the latest answer may postdate the insert.
    let insertDevice = 0
    const sim = new EditSim()
    sim.t = T0
    sim.type('abc')
    sim.wait(30_000)
    sim.paste(ANSWER_MD, 'ai')
    insertDevice = sim.t
    sim.type(S2.slice(0, 30))
    const backfill = new Date(T0 + 21 * 86_400_000).toISOString()
    const events = sim.events.map((e) => ({ ...e, receivedAt: backfill }))
    const a = alignInteraction(events, [
      msg('a-first', 'assistant', insertDevice - 10_000, ANSWER_MD),
      msg('a-later', 'assistant', insertDevice + 600_000, ANSWER_MD),
    ])
    expect(a.clock.basis).toBe('server')
    const link = a.links.get(events.find((e) => e.source === 'ai')!.id)!
    expect(link).toMatchObject({ messageId: 'a-first', candidates: 2 })
    // The later identical answer keeps its own place after the insert.
    expect(a.turnById.get('a-later')!.afterIdx).toBe(events.length - 1)
  })

  it('leaves an Ask AI event whose text is in no saved answer unlinked, and never throws', () => {
    const events: AlignableEvent[] = [
      ...sessionWith((sim) => { sim.type('x'); sim.paste('This text never appeared in any answer at all.', 'ai') }),
      { id: 900, ts: T0 + 99_000, source: 'ai', steps: 'garbage' },
      { id: 901, ts: T0 + 99_100, source: 'ai', steps: [{ slice: { content: [null, 5, { type: 'paragraph', content: 'x' }] } }] },
      { id: 902, ts: T0 + 99_200, source: 'ai', steps: [] },
    ]
    const turns = alignInteraction([], [
      msg('q1', 'user', T0, 'This text never appeared in any answer at all.'), // a QUESTION is never a source
      msg('a1', 'assistant', T0 + 1, 'Something else entirely, about structure.'),
    ]).turns
    const links = linkAiInserts(events, turns)
    expect([...links.values()].map((l) => l.messageId)).toEqual([null, null, null, null])
    // Only Ask AI events are linked.
    expect(links.size).toBe(4)
  })

  it('agrees with the recorder: every paste the registry calls Ask AI links to an answer', () => {
    clearAiMessages()
    registerAiMessage(ANSWER_MD)
    const norm = ANSWER_MD
    let checked = 0
    for (let start = 0; start < norm.length - 20; start += 7) {
      for (let len = 15; start + len <= norm.length; len += 11) {
        const piece = norm.slice(start, start + len)
        if (!matchesAiMessage(piece)) continue
        checked++
        const events: AlignableEvent[] = [{ id: 1, ts: T0, source: 'ai', steps: [{ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text: piece }] } }] }]
        const turns = alignInteraction([], [msg('a1', 'assistant', T0, ANSWER_MD)]).turns
        expect(linkAiInserts(events, turns).get(1)?.messageId, piece).toBe('a1')
      }
    }
    expect(checked).toBeGreaterThan(50)
    clearAiMessages()
  })
})

describe('an insert never appears before the answer it came from', () => {
  it('on the server-time fallback (no receipt times), the answer is moved before the insert', () => {
    // Device clock 5 minutes behind and no receivedAt: raw server times would
    // put the answer minutes AFTER the insert taken from it.
    let insertDevice = 0
    const sim = new EditSim()
    sim.t = T0
    sim.type(S1.slice(0, 40))
    sim.wait(20_000)
    sim.paste(ANSWER_MD, 'ai')
    insertDevice = sim.t
    sim.type(S2.slice(0, 40))
    const offset = 300_000
    const chat = [msg('q1', 'user', insertDevice + offset - 8_000), msg('a1', 'assistant', insertDevice + offset - 3_000, ANSWER_MD)]
    const a = alignInteraction(sim.events, chat)
    expect(a.clock.basis).toBe('server')
    const insIdx = sim.events.findIndex((e) => e.source === 'ai')
    expect(a.turnById.get('a1')!.afterIdx).toBeLessThan(insIdx)
    expect(a.turnById.get('q1')!.afterIdx).toBeLessThanOrEqual(a.turnById.get('a1')!.afterIdx)
  })

  it('holds across random clock offsets, delays and sessions', () => {
    let seed = 42
    const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31)
    for (let run = 0; run < 60; run++) {
      const offset = Math.round((rnd() - 0.5) * 4 * 3_600_000)
      const latency = Math.round(rnd() * 800)
      const useReceipts = rnd() > 0.2
      const sim = new EditSim()
      sim.t = T0
      const chat: AlignableMessage[] = []
      const answers = [ANSWER_MD, 'A second answer that is long enough to match by text.', ANSWER_MD]
      answers.forEach((ans, k) => {
        sim.type(S1.slice(0, 10 + Math.floor(rnd() * 30)), 100 + Math.floor(rnd() * 300))
        sim.wait(Math.floor(rnd() * 120_000))
        const savedServer = sim.t + offset
        chat.push(msg(`q${k}`, 'user', savedServer - 2_000), msg(`a${k}`, 'assistant', savedServer, ans))
        sim.wait(500 + Math.floor(rnd() * 30_000))
        sim.paste(ans, 'ai')
      })
      sim.type(S2.slice(0, 20))
      const events = useReceipts ? withReceipts(sim.events, offset, latency) : sim.events
      const a = alignInteraction(events, chat)
      for (const link of a.links.values()) {
        expect(link.messageId, `run ${run}`).not.toBeNull()
        const ans = a.turnById.get(link.messageId!)!
        expect(ans.afterIdx, `run ${run}`).toBeLessThan(link.eventIdx)
        expect(ans.alignedMs, `run ${run}`).toBeLessThanOrEqual(events[link.eventIdx].ts)
      }
      for (let i = 1; i < a.turns.length; i++) expect(a.turns[i].afterIdx).toBeGreaterThanOrEqual(a.turns[i - 1].afterIdx)
    }
  }, 20_000)
})

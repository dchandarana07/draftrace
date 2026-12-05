/**
 * How the session metrics read individual edits, and what that does to the
 * copy-typing advisory (Flag A):
 *  - a correction made by typing over a selection removes text, as much as
 *    the same correction made with Backspace (deletedChars, A2);
 *  - the product/process ratio (A3) is in text characters, so paragraph
 *    breaks alone do not move it;
 *  - pause locations shown to people (pauseLocations) follow pastes and
 *    Ask AI inserts and put pauses after a deletion in their own bucket,
 *    while the original reading (`pauses`, Flag A's ESL guard) is unchanged;
 *  - typing on at the end of a paste, an Ask AI insert or a dictated chunk
 *    is not a non-linear edit; moving the cursor elsewhere is.
 */
import { describe, expect, it } from 'vitest'
import { computeSessionMetrics } from '../src/lib/sessionMetrics'
import { computeTypeDetection, TYPE_DETECTION_CONSTANTS as C } from '../src/lib/typeDetection'
import type { ServerEvent } from '../src/lib/api'
import { EditSim, S1, S2, S3, S4 } from './helpers/editSim'

const ins = (from: number, text: string, to = from) => ({ stepType: 'replace', from, to, slice: { content: [{ type: 'text', text }] } })
const del = (from: number, to: number) => ({ stepType: 'replace', from, to })
const enter = (at: number) => ({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'paragraph' }, { type: 'paragraph' }], openStart: 1, openEnd: 1 } })

/** A fast, fluent writer (few pauses: A1 votes) with a typo every 12 kept
 *  characters, corrected in one of three ways. Only the correction style
 *  differs between the three streams. */
function fluentWriter(style: 'backspace' | 'typeover' | 'wordover'): ServerEvent[] {
  const ev: ServerEvent[] = []
  let ts = 1_000_000, pos = 1, id = 1
  const push = (e: Partial<ServerEvent>) => ev.push({ id: id, sessionId: 's', clientSeq: id++, ...e } as ServerEvent)
  for (let i = 0; i < 2400; i++) {
    if (i % 12 === 11) {
      ts += 110; push({ ts, source: 'input', delta: 1, steps: [ins(pos, 'q')] }); pos++
      if (style === 'backspace') {
        ts += 160; push({ ts, source: 'input', delta: -1, steps: [del(pos - 1, pos)] }); pos--
      } else if (style === 'typeover') {
        // select the wrong letter and type the right one over it
        ts += 400; push({ ts, source: 'input', delta: 0, steps: [ins(pos - 1, 'e', pos)] })
        continue
      } else {
        // accept a spellcheck suggestion: the 5-letter word is replaced whole
        ts += 600; push({ ts, source: 'input', delta: 0, steps: [ins(pos - 5, 'abcde', pos)] })
        continue
      }
    }
    const ch = i % 6 === 5 ? ' ' : 'abcdefghij'[(i * 7) % 10]
    ts += 100 + ((i * 37) % 60)
    push({ ts, source: 'input', delta: 1, steps: [ins(pos, ch)] }); pos++
    if (i % 300 === 0) ts += 1500
  }
  return ev
}

describe('typing over a selection removes text (deletedChars, Flag A vote A2)', () => {
  it('a type-over correction removes what it replaced, like Backspace', () => {
    const back = computeSessionMetrics(fluentWriter('backspace'))
    const over = computeSessionMetrics(fluentWriter('typeover'))
    const word = computeSessionMetrics(fluentWriter('wordover'))
    expect(back.deletedChars).toBe(200)
    expect(over.deletedChars).toBe(200)
    expect(word.deletedChars).toBe(1000) // 200 replaced words of 5 letters
  })

  it('the same writer gets the same Flag A decision whichever way they fix typos', () => {
    const d = (s: Parameters<typeof fluentWriter>[0]) => computeTypeDetection(fluentWriter(s), { totalWords: 400 }).copyTyping
    const back = d('backspace'), over = d('typeover'), word = d('wordover')
    expect(back.suppressedReason).toBeUndefined()
    expect(back.features.longPauseRate).toBeLessThan(C.A1_LOW_PAUSE_RATE) // the pause vote is on for all three
    for (const f of [back, over, word]) {
      expect(f.features.deletionRate).toBeGreaterThanOrEqual(C.A2_LOW_DELETION_RATE)
      expect(f.fired).toBe(false)
    }
    expect(over.features.deletionRate).toBe(back.features.deletionRate)
  }, 30_000)

  it('in a real editor: select-and-retype and Backspace corrections count the same', () => {
    const run = (style: 'backspace' | 'typeover') => {
      const s = new EditSim()
      s.type(S1 + S2)
      for (let k = 0; k < 10; k++) {
        s.type('x')
        if (style === 'backspace') { s.backspace(1); s.type('e') } else {
          const p = s.state.selection.from
          s.sel(p - 1, p)
          s.type('e') // typed over the selected wrong letter
        }
      }
      expect(s.text().endsWith('e'.repeat(10))).toBe(true)
      return computeSessionMetrics(s.events).deletedChars
    }
    expect(run('backspace')).toBe(10)
    expect(run('typeover')).toBe(10)
  })
})

/** A writer near the A3 line: fast (A1 votes), a typo fixed with Backspace
 *  every ~11.5 kept characters (deletion rate ~7.7 per 100, far above A2's
 *  line), split into `paragraphs` paragraphs. Only the breaks differ. */
function paragraphWriter(paragraphs: number, keptPerPara: number): ServerEvent[] {
  const ev: ServerEvent[] = []
  let ts = 1_000_000, pos = 1, id = 1, sinceTypo = 0, pauses = 0
  const push = (e: Partial<ServerEvent>) => ev.push({ id, sessionId: 's', clientSeq: id++, ...e } as ServerEvent)
  for (let p = 0; p < paragraphs; p++) {
    for (let i = 0; i < keptPerPara; i++) {
      if (++sinceTypo >= 11.5) {
        sinceTypo = 0
        ts += 110; push({ ts, source: 'input', delta: 1, steps: [ins(pos, 'q')] }); pos++
        ts += 160; push({ ts, source: 'input', delta: -1, steps: [del(pos - 1, pos)] }); pos--
      }
      const ch = i % 6 === 5 ? ' ' : 'abcdefghij'[(i * 7 + p) % 10]
      ts += 100 + ((i * 37) % 60)
      push({ ts, source: 'input', delta: 1, steps: [ins(pos, ch)] }); pos++
    }
    if (p % Math.max(1, Math.floor(paragraphs / 8)) === 0 && pauses < 8) { ts += 1500; pauses++ }
    if (p < paragraphs - 1) { ts += 140; push({ ts, source: 'input', delta: 2, steps: [enter(pos)] }); pos += 2 }
  }
  return ev
}

describe('product/process (A3) is measured in text characters', () => {
  it('paragraph breaks alone never change the ratio or the Flag A decision', () => {
    const results = ([[1, 2400], [6, 400], [15, 160], [30, 80]] as const).map(([p, k]) =>
      computeTypeDetection(paragraphWriter(p, k), { totalWords: 400 }).copyTyping)
    for (const r of results) {
      expect(r.suppressedReason).toBeUndefined()
      expect(r.features.productProcessRatio).toBe(results[0].features.productProcessRatio)
      expect(r.features.productProcessRatio).toBeLessThanOrEqual(C.A3_HIGH_PP_RATIO)
      expect(r.fired).toBe(false)
    }
  }, 30_000)

  it('in a real editor: Enter adds nothing, and deleting across paragraphs then undoing nets to the boundary tokens', () => {
    const write = (breaks: boolean) => {
      const s = new EditSim()
      s.type([S1, S2, S3, S4].join(breaks ? '\n' : ''), 500)
      return s
    }
    const pp = (s: EditSim) => computeTypeDetection(s.events, { totalWords: 130 }).copyTyping.features.productProcessRatio
    const flat = write(false), paras = write(true)
    expect(pp(flat)).toBeGreaterThan(0)
    expect(pp(paras)).toBe(pp(flat)) // three Enters: same text, same ratio
    const inserted = (S1 + S2 + S3 + S4).length
    paras.cut(paras.find('village'), paras.find('remembers')) // crosses one paragraph boundary
    paras.undo()
    expect(paras.text()).toBe(flat.text())
    // the cut removed text plus 2 boundary tokens; the undo puts the text back
    expect(pp(paras)).toBeCloseTo(pp(flat) - 2 / inserted, 3)
  }, 30_000)

  it('records without step positions keep the size-delta reading', () => {
    // timing-only adapters (scripts/eval) carry `from` and the text, no `to`
    const legacy = (n: number) => Array.from({ length: n }, (_, i) =>
      ({ id: i, sessionId: 's', ts: 1000 + i * 150, source: 'input', delta: 1, steps: [{ from: i + 1, slice: { content: [{ type: 'text', text: 'a' }] } }] }) as unknown as ServerEvent)
    const evs = legacy(10)
    // a replacement the adapter logged as one event: 1 char in, 3 out (delta -2)
    evs.push({ id: 99, sessionId: 's', ts: 4000, source: 'input', delta: -2, steps: [{ from: 3, slice: { content: [{ type: 'text', text: 'b' }] } }] } as unknown as ServerEvent)
    expect(computeSessionMetrics(evs).deletedChars).toBe(2)
  })
})

describe('pause locations', () => {
  const typed = (start: number, s: string, t0: number, dt = 150) =>
    [...s].map((c, i) => ({ id: t0 + i, sessionId: 's', ts: t0 + i * dt, source: 'input', delta: 1, steps: [ins(start + i, c)] }) as unknown as ServerEvent)

  it('a pause right after a deletion has its own bucket; the original reading still counts it within a word', () => {
    const ev = typed(1, 'abc ', 0)
    ev.push({ id: 50, sessionId: 's', ts: 700, source: 'input', delta: -1, steps: [del(4, 5)] } as unknown as ServerEvent)
    ev.push(...typed(4, ' d', 4000))
    const m = computeSessionMetrics(ev)
    expect(m.pauses).toEqual({ withinWord: 1, beforeWord: 0, beforeSentence: 0, beforeParagraph: 0 })
    expect(m.pauseLocations).toEqual({ withinWord: 0, beforeWord: 0, beforeSentence: 0, beforeParagraph: 0, afterDeletion: 1 })
  })

  for (const source of ['paste', 'ai'] as const) {
    it(`a pause after ${source === 'ai' ? 'an Ask AI insert' : 'a paste'} that ends a sentence is before a sentence`, () => {
      const ev = typed(1, 'abc', 0)
      ev.push({ id: 50, sessionId: 's', ts: 1000, source, delta: 15, pastedTextLen: 15, steps: [ins(4, ' Next sentence.')] } as unknown as ServerEvent)
      ev.push(...typed(19, ' Then', 5000))
      const m = computeSessionMetrics(ev)
      expect(m.pauses.withinWord).toBe(1) // original reading: the 'c' typed before it
      expect(m.pauseLocations.beforeSentence).toBe(1)
      expect(m.pauseLocations.withinWord).toBe(0)
    })
  }

  it('a multi-paragraph paste is located by its last character', () => {
    const ev = typed(1, 'abc', 0)
    ev.push({ id: 50, sessionId: 's', ts: 1000, source: 'paste', delta: 20, pastedTextLen: 12,
      steps: [{ stepType: 'replace', from: 4, to: 4, slice: { content: [{ type: 'paragraph', content: [{ type: 'text', text: 'One.' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'Two words ' }] }], openStart: 1, openEnd: 1 } }] } as unknown as ServerEvent)
    ev.push(...typed(24, 'x', 5000))
    expect(computeSessionMetrics(ev).pauseLocations.beforeWord).toBe(1)
  })

  it('both readings sum to planningPauses', () => {
    const s = new EditSim()
    s.type(S1)
    s.wait(3000); s.backspace(3); s.wait(2500); s.type('ts. ')
    s.paste('Pasted words end here.'); s.wait(4000); s.type(' ' + S2)
    s.wait(2200); s.type(S3 + S4)
    const m = computeSessionMetrics(s.events)
    const sum = (p: Record<string, number>) => Object.values(p).reduce((a, b) => a + b, 0)
    expect(sum(m.pauses)).toBe(m.planningPauses)
    expect(sum(m.pauseLocations)).toBe(m.planningPauses)
    expect(m.pauseLocations.afterDeletion).toBe(1)
    expect(m.pauseLocations.beforeSentence).toBeGreaterThanOrEqual(1)
  })
})

describe('non-linear edits follow the cursor', () => {
  const typed = (start: number, s: string, t0: number, dt = 150) =>
    [...s].map((c, i) => ({ id: t0 + i, sessionId: 's', ts: t0 + i * dt, source: 'input', delta: 1, steps: [ins(start + i, c)] }) as unknown as ServerEvent)

  for (const source of ['paste', 'ai'] as const) {
    it(`typing on at the end of a 200-character ${source === 'ai' ? 'Ask AI insert' : 'paste'} is not a jump`, () => {
      const ev = typed(1, 'abcdefghij klmnopqr ', 0)
      ev.push({ id: 900, sessionId: 's', ts: 4000, source, delta: 200, pastedTextLen: 200, steps: [ins(21, 'x'.repeat(200))] } as unknown as ServerEvent)
      ev.push(...typed(221, ' more words', 5000))
      expect(computeSessionMetrics(ev).nonLinearEdits).toBe(0)
    })
  }

  it('typing on after a 40-character dictated chunk is not a jump', () => {
    const ev = typed(1, 'abcdefghij ', 0)
    ev.push({ id: 900, sessionId: 's', ts: 3000, source: 'input', delta: 40, steps: [ins(12, 'w'.repeat(40))] } as unknown as ServerEvent)
    ev.push(...typed(52, ' next', 3500))
    expect(computeSessionMetrics(ev).nonLinearEdits).toBe(0)
  })

  it('in a real editor: a paste, then typing on, is linear; going back to edit the first sentence is one jump', () => {
    const s = new EditSim()
    s.type(S1)
    s.paste(S2 + S3)
    s.type('More of my own words. ')
    expect(computeSessionMetrics(s.events).nonLinearEdits).toBe(0)
    s.selectDelete(10) // select back from the cursor and delete: at the cursor
    expect(computeSessionMetrics(s.events).nonLinearEdits).toBe(0)
    s.sel(s.find('river') + 5)
    s.type('s')
    expect(computeSessionMetrics(s.events).nonLinearEdits).toBe(1)
    s.type(' and lakes') // typing on where it now is
    expect(computeSessionMetrics(s.events).nonLinearEdits).toBe(1)
  })

  it('Enter and new paragraphs are not jumps', () => {
    const s = new EditSim()
    s.type(S1 + '\n' + S2 + '\n\n' + S3)
    expect(computeSessionMetrics(s.events).nonLinearEdits).toBe(0)
  })
})

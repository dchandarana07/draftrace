/**
 * Undo groups the engine cannot see exactly, and short removals under a full
 * ghost store.
 *
 * J1, J2. prosemirror-history groups edits by the transaction's own time
 *     (tr.time, set when the transaction is made). The recorder stamps the
 *     event later, after the transaction ran, so two keys 501 ms apart for the
 *     editor (a new undo group) can be logged 498 ms apart. When the engine
 *     joined such keys into one undo item, one undo needed whole newer pieces
 *     plus part of the joined one: the restore failed (honest typed text came
 *     back as "history", J2), or a joined piece whose text matched was taken
 *     over the newer pieces, handing an AI letter the typed letter's origin
 *     (J1). A recorded gap near the delay now counts as a new group. Keeping
 *     apart pieces the editor merged is cheaper, as an undo takes back several
 *     whole pieces together; it still costs when a boundary the log does not
 *     show also cuts that undo item (part of the text then comes back as
 *     "history").
 * J3. Held-key repeats (about 33 ms) still join into one piece.
 * J4, J5. Keys the editor does put in one undo group across a 400-450 ms
 *     pause: the engine keeps them apart and the one undo takes the pieces
 *     back together, each with its own origin.
 * J6. Kept apart that way, then cut by a boundary the log does not show
 *     (closeHistory stands in for it): an undo of only the newest key must
 *     not take an older piece of the same possible undo item that happens to
 *     hold the same letter (a typed Q for a pasted Q).
 * R1-R3, L1. Hand taps whose gaps straddle 350 ms, right after typing (the
 *     cursor one character past the typed word, or one forward Delete). The
 *     editor puts the first tap in the typing's undo item and the next one in
 *     a new item; the engine, allowing for lag, put the first in a new item
 *     and joined the next to it. One undo then needed whole pieces plus part
 *     of the joined one: the writer's own letters came back as "history",
 *     and Ask AI letters could come back as typed (L1). A key now joins the
 *     previous one only when the editor's own delay also puts the two in one
 *     item.
 * Q1, Q2. The same taps, but the first one is 480-495 ms after the typing
 *     for the editor and logged 10-25 ms later, just over 500 ms. The editor
 *     puts it in the typing's item and the next tap in a new one; the engine
 *     started a new item at the first tap under both of its trackers and
 *     joined the next tap to it, with the same result as R1 and L1 (typed
 *     letters back as "history", an Ask AI letter labelled typed). A key now
 *     joins only when a delay of 500 ms plus the slack also puts it in the
 *     previous key's item.
 * K1-K3. Typo-sized removals that are each their own undo item, made after
 *     about 2050 sentence-sized removals filled the store. The cap evicts short
 *     pieces first, so every cap pass wiped all short pieces but the current
 *     one, and their undos came back as "history". The newest pieces are now
 *     kept by that pass.
 * K4. Slow hand taps the engine keeps as separate pieces but the editor
 *     undoes as one: the cap keeps or drops them together, so 260 of them
 *     still come back in one undo with a full store.
 * K5, K6. That protection is bounded (300 pieces of recent short removals in
 *     all): 2100 keys in one undo item, one piece each, cannot shield
 *     themselves and push the ghost of a cut paste out of the store.
 */
import { describe, expect, it } from 'vitest'
import type { Transaction } from '@tiptap/pm/state'
import { closeHistory } from '@tiptap/pm/history'
import { EditSim, schema, S1, S2, S3, S4 } from './helpers/editSim'
import { computeProvenance, ProvenancePainter } from '../src/lib/provenance'
import type { ServerEvent } from '../src/lib/api'

const BODY = S1 + S2 + S3 + S4

/** EditSim whose key events can be logged `lag` ms after the transaction's own time. */
class LagSim extends EditSim {
  key(make: (s: LagSim) => Transaction, lag: number) {
    const before = this.state.doc
    const tr = make(this)
    tr.setTime(this.t)
    this.state = this.state.apply(tr)
    this.events.push({
      id: this.events.length + 1, sessionId: 's', ts: this.t + lag, source: 'input',
      delta: this.state.doc.nodeSize - before.nodeSize, steps: tr.steps.map((st) => st.toJSON()), clientSeq: this.seq++,
    } as unknown as ServerEvent)
  }
  del(lag = 0) { this.key((s) => { const p = s.state.selection.from; return s.state.tr.delete(p, p + 1) }, lag) }
  bs(lag = 0) { this.key((s) => { const p = s.state.selection.from; return s.state.tr.delete(p - 1, p) }, lag) }
}

const totals = (s: EditSim) => computeProvenance(schema, [], s.events).totals

/** BODY typed, then K sentence-sized removals, each its own undo item. */
function withSentenceGhosts(K: number, legacyHistory: boolean) {
  const s = new EditSim(undefined, { legacyHistory })
  s.type(BODY, 20)
  s.wait(3000); s.sel(s.end()); s.type('\n', 100)
  let seg = ''
  for (let i = 0; i < K; i++) seg += `Segment ${String(i).padStart(4, '0')} text here. `
  s.wait(3000); s.paste(seg)
  for (let i = K - 1; i >= 0; i--) {
    s.wait(3000)
    const tx = `Segment ${String(i).padStart(4, '0')} text here. `
    const at = s.find(tx)
    s.cut(at, at + tx.length)
  }
  return s
}

/** Push P's cut out of the ring of recent sentence-sized removals, so only its ghost can restore it. */
function flushRing(s: EditSim) {
  for (let i = 0; i < 25; i++) {
    s.wait(3000); s.sel(s.end()); s.type(`Filler line number ${i} goes here. `)
    s.wait(3000); s.undo()
  }
}

for (const legacyHistory of [false, true]) {
  describe(legacyHistory ? 'legacy (no recorded direction)' : 'recorded direction', () => {
    it('J1: Delete, a 501 ms pause logged as 498 ms, Backspace + Delete; each undo gives the AI letter back as AI', { timeout: 60_000 }, () => {
      const s = new LagSim(undefined, { legacyHistory })
      s.type(S1)
      s.type('fb')
      s.wait(3000); s.sel(s.end()); s.paste('b', 'ai') // Ask AI puts "b" right after the typed "fb"
      s.wait(3000); s.sel(1 + S1.length + 1) // between the typed f and the typed b
      s.t += 100; s.del(3) // removes the typed b; logged 3 ms late
      s.t += 501; s.bs(0) // removes the typed f: a new undo group for the editor
      s.t += 33; s.del(0) // removes the AI b
      s.wait(3000); s.undo() // the editor puts back "f" + the AI "b"
      expect(s.text()).toBe(S1 + 'fb')
      expect(totals(s)).toMatchObject({ typed: S1.length + 1, ai: 1, history: 0 })
      s.wait(3000); s.undo() // and then the typed b
      expect(s.text()).toBe(S1 + 'fbb')
      expect(totals(s)).toMatchObject({ typed: S1.length + 2, ai: 1, history: 0 })
    })

    it('J2: a held Backspace through earlier typo fixes, with a 501 ms pause logged under 500 ms, comes back typed', { timeout: 60_000 }, () => {
      const s = new LagSim(undefined, { legacyHistory })
      s.type(S1)
      s.type('alpha beta gamma delta ')
      // earlier typo fixes inside the run: removals remembered at those places
      const base = 1 + S1.length
      for (const off of [20, 14, 8]) { s.wait(3000); s.sel(base + off); s.type('x'); s.wait(3000); s.bs(0) }
      s.wait(3000); s.sel(s.end())
      for (let i = 0; i < 6; i++) { s.t += 33; s.bs(i === 5 ? 3 : 0) }
      s.t += 501; s.bs(0)
      for (let i = 0; i < 14; i++) { s.t += 33; s.bs(0) }
      s.wait(3000); s.undo() // the second group comes back
      expect(totals(s)).toMatchObject({ typed: s.text().length, history: 0 })
      s.wait(3000); s.undo() // the first group
      expect(s.text()).toBe(S1 + 'alpha beta gamma delta ')
      expect(totals(s)).toMatchObject({ typed: s.text().length, history: 0 })
    })

    it('J3: a held Backspace (33 ms repeats, jittery logging) is still one piece and one undo', { timeout: 60_000 }, () => {
      const s = new LagSim(undefined, { legacyHistory })
      s.type(BODY, 20)
      s.wait(3000); s.sel(s.end())
      for (let i = 0; i < 120; i++) { s.t += 33; s.bs(i % 7) }
      const painter = new ProvenancePainter(schema, [], s.events)
      painter.seek(s.events.length - 1)
      const ghosts = (painter as unknown as { engine: { ghosts: { text: string }[] } }).engine.ghosts
      expect(ghosts.some((g) => g.text.length === 120)).toBe(true)
      s.wait(3000); s.undo()
      expect(s.text()).toBe(BODY)
      expect(totals(s)).toMatchObject({ typed: BODY.length, history: 0 })
    })

    it('J4: the same burst with a real 450 ms pause (one undo group for the editor) comes back typed in one undo', { timeout: 60_000 }, () => {
      const s = new LagSim(undefined, { legacyHistory })
      s.type(S1)
      s.type('alpha beta gamma delta ')
      const base = 1 + S1.length
      for (const off of [20, 14, 8]) { s.wait(3000); s.sel(base + off); s.type('x'); s.wait(3000); s.bs(0) }
      s.wait(3000); s.sel(s.end())
      for (let i = 0; i < 6; i++) { s.t += 33; s.bs(0) }
      s.t += 450; s.bs(0)
      for (let i = 0; i < 14; i++) { s.t += 33; s.bs(0) }
      s.wait(3000); s.undo()
      expect(s.text()).toBe(S1 + 'alpha beta gamma delta ')
      expect(totals(s)).toMatchObject({ typed: s.text().length, history: 0 })
    })

    it('J5: pauses of 400 ms between held runs, Delete then Backspace, through AI text: one undo, every origin kept', { timeout: 60_000 }, () => {
      const s = new LagSim(undefined, { legacyHistory })
      s.type(S1)
      s.type('one two ')
      s.wait(3000); s.sel(s.end()); s.paste('three four ', 'ai')
      s.wait(3000); s.sel(s.end()); s.type('five six')
      s.wait(3000); s.sel(1 + S1.length + 'one two three'.length)
      for (let i = 0; i < 6; i++) { s.t += 33; s.del(i % 3) }
      s.t += 400
      for (let i = 0; i < 9; i++) { s.t += i ? 33 : 0; s.bs(i % 4) }
      s.t += 400
      for (let i = 0; i < 4; i++) { s.t += i ? 33 : 0; s.del(0) }
      s.wait(3000); s.undo()
      expect(s.text()).toBe(S1 + 'one two three four five six')
      expect(totals(s)).toMatchObject({ typed: S1.length + 'one two five six'.length, ai: 'three four '.length, history: 0 })
    })

    it('J6: a burst split by the engine at a 499 ms pause, then cut by a boundary it cannot see: the undo of the last key gives the pasted letter back as paste', { timeout: 60_000 }, () => {
      // The editor puts every key below in one undo group (499 ms <= 500) but
      // the engine, allowing for logging lag, keeps the first key apart. The
      // last key then lands in an undo item of its own (closeHistory stands in
      // for a boundary the log does not show), so the first undo puts back
      // only that key: the pasted Q, not the typed Q the first key removed.
      const s = new LagSim(undefined, { legacyHistory })
      s.type(S1)
      s.wait(3000); s.sel(s.end()); s.paste('Q')
      s.wait(3000); s.sel(s.end()); s.type('xyQ')
      s.wait(3000); s.sel(s.end())
      s.t += 33; s.bs(0) // the typed Q
      s.t += 499; s.bs(0) // y
      s.t += 33; s.bs(0) // x
      s.t += 33
      const p = s.state.selection.from
      ;(s as unknown as { rec: (tr: unknown, src: string) => void }).rec(closeHistory(s.state.tr.delete(p - 1, p)), 'input') // the pasted Q
      s.wait(3000); s.undo()
      expect(s.text()).toBe(S1 + 'Q')
      expect(totals(s)).toMatchObject({ typed: S1.length, paste: 1, history: 0 })
      s.wait(3000); s.undo()
      expect(s.text()).toBe(S1 + 'QxyQ')
      expect(totals(s)).toMatchObject({ typed: S1.length + 3, paste: 1, history: 0 })
    })

    // R1-R3, L1: hand taps whose gaps straddle 350 ms, right after typing.
    // The first tap (420 ms) joins the typing's undo item for the editor but
    // starts a new item for the engine's slack tracker; the next tap (300 ms)
    // cannot join the editor's item, which is now a replace step, but did join
    // the engine's, so the two keys became one piece the editor undoes apart.
    const tapAfterTyping = (s: EditSim, gaps: number[], firstForward = false) => {
      s.type(S1 + S2)
      const m = 1 + 40
      s.wait(3000); s.sel(m); s.type('xyz', 150)
      if (firstForward) s.forwardDelete(1, gaps[0]) // removes S1[40]
      else { s.sel(m + 4); s.backspace(1, gaps[0]) } // Right arrow, then removes S1[40]
      for (const g of gaps.slice(1)) s.backspace(1, g)
      s.wait(3000); s.undo()
    }
    for (const gaps of [[420, 300, 420, 420, 420, 300, 420], [420, 300, 33, 33, 420, 33, 33], [460, 200, 480, 200, 480, 200, 480]]) {
      it(`R1: type a word mid-sentence, Right arrow, Backspace taps ${gaps.join('/')} ms back into older text, undo: all typed`, { timeout: 60_000 }, () => {
        const s = new EditSim(undefined, { legacyHistory })
        tapAfterTyping(s, gaps)
        expect(s.text()).toBe(S1 + S2)
        expect(totals(s)).toMatchObject({ typed: (S1 + S2).length, history: 0 })
      })
    }

    it('R2: the same with one forward Delete first, then Backspace taps: all typed', { timeout: 60_000 }, () => {
      const s = new EditSim(undefined, { legacyHistory })
      tapAfterTyping(s, [420, 300, 420, 420, 420, 300, 420], true)
      expect(s.text()).toBe(S1 + S2)
      expect(totals(s)).toMatchObject({ typed: (S1 + S2).length, history: 0 })
    })

    it('R3: Ask AI word, typed letters after it, irregular Backspace taps back through both, undo x2: AI stays AI, typed stays typed', { timeout: 60_000 }, () => {
      const s = new EditSim(undefined, { legacyHistory })
      s.type(S1 + S2)
      const m = 1 + 40
      s.wait(3000); s.sel(m); s.paste('aab', 'ai')
      s.wait(3000); s.sel(m + 3); s.type('ab', 150)
      s.sel(m + 6)
      for (const g of [420, 300, 420, 420, 300, 420, 420]) s.backspace(1, g)
      s.wait(3000); s.undo()
      expect(totals(s)).toMatchObject({ ai: 3, typed: (S1 + S2).length, history: 0 })
      s.wait(3000); s.undo()
      expect(s.text()).toBe(S1 + S2)
      expect(totals(s)).toMatchObject({ ai: 0, typed: (S1 + S2).length, history: 0 })
    })

    it('L1: Ask AI "xy" removed, the writer types "xyz" there, Right, irregular taps, undo x2: the AI letters come back as AI', { timeout: 60_000 }, () => {
      const s = new EditSim(undefined, { legacyHistory })
      s.type(S1 + S2)
      const m = 1 + 40
      s.wait(3000); s.sel(m); s.paste('xy', 'ai')
      s.wait(3000); s.sel(m + 2); s.backspace(2, 33)
      s.wait(3000); s.sel(m); s.type('xyz', 150)
      s.sel(m + 4)
      for (const g of [420, 300, 420, 420]) s.backspace(1, g)
      s.wait(3000); s.undo()
      expect(s.text()).toBe(S1 + S2)
      expect(totals(s)).toMatchObject({ typed: (S1 + S2).length, history: 0 })
      s.wait(3000); s.undo()
      expect(s.text()).toBe(S1.slice(0, 40) + 'xy' + S1.slice(40) + S2)
      expect(totals(s)).toMatchObject({ typed: (S1 + S2).length, ai: 2, history: 0 })
    })

    // Q1, Q2: as R1 and L1, but the first tap comes 480-495 ms after the
    // typing by the editor's clock and is logged 10-25 ms later than that, so
    // the logged gap is just over 500 ms. The editor puts that tap in the
    // typing's undo item; the next quick tap then starts a new item.
    const lateFirstTap = (s: LagSim, gaps: readonly number[], lag: number) => {
      s.sel(1 + 40 + 4) // Right arrow past the typed "xyz"
      gaps.forEach((g, i) => { s.t += g; s.bs(i === 0 ? lag : 0) })
    }
    for (const [gaps, lag] of [[[490, 300, 420, 420, 420, 300, 420], 20], [[495, 200, 480, 200, 480, 200, 480], 10], [[480, 300, 33, 33, 420, 33, 33], 25]] as const) {
      it(`Q1: type a word mid-sentence, Right, Backspace taps ${gaps.join('/')} ms with the first logged ${lag} ms late, undo: all typed`, { timeout: 60_000 }, () => {
        const s = new LagSim(undefined, { legacyHistory })
        s.type(S1 + S2)
        s.wait(3000); s.sel(1 + 40); s.type('xyz', 150)
        lateFirstTap(s, gaps, lag)
        s.wait(3000); s.undo()
        expect(s.text()).toBe(S1 + S2)
        expect(totals(s)).toMatchObject({ typed: (S1 + S2).length, history: 0 })
      })
    }

    it('Q2: Ask AI "xy" removed, "xyz" typed there, Right, taps 490/300/420/420 ms with the first logged 20 ms late, undo x2: the AI letters come back as AI', { timeout: 60_000 }, () => {
      const s = new LagSim(undefined, { legacyHistory })
      s.type(S1 + S2)
      const m = 1 + 40
      s.wait(3000); s.sel(m); s.paste('xy', 'ai')
      s.wait(3000); s.sel(m + 2); s.t += 33; s.bs(0); s.t += 33; s.bs(0)
      s.wait(3000); s.sel(m); s.type('xyz', 150)
      lateFirstTap(s, [490, 300, 420, 420], 20)
      s.wait(3000); s.undo()
      expect(s.text()).toBe(S1 + S2)
      expect(totals(s)).toMatchObject({ typed: (S1 + S2).length, history: 0 })
      s.wait(3000); s.undo()
      expect(s.text()).toBe(S1.slice(0, 40) + 'xy' + S1.slice(40) + S2)
      expect(totals(s)).toMatchObject({ typed: (S1 + S2).length, ai: 2, history: 0 })
    })

    it('K1: 60 scattered single Backspaces, each its own undo, after 2050 sentence cuts, come back typed', { timeout: 300_000 }, () => {
      const s = withSentenceGhosts(2050, legacyHistory)
      for (let i = 0; i < 60; i++) { s.wait(3000); s.sel(5 + i * 5); s.backspace(1) }
      for (let i = 0; i < 60; i++) { s.wait(3000); s.undo() }
      expect(s.text().startsWith(BODY)).toBe(true)
      expect(totals(s)).toMatchObject({ typed: BODY.length, history: 0, unknown: 0 })
    })

    it('K2: 60 slow Backspace taps at one place (600 ms apart), after 2050 sentence cuts, come back typed', { timeout: 300_000 }, () => {
      const s = withSentenceGhosts(2050, legacyHistory)
      s.wait(3000); s.sel(1 + BODY.length)
      s.backspace(60, 600)
      for (let i = 0; i < 60; i++) { s.wait(3000); s.undo() }
      expect(s.text().startsWith(BODY)).toBe(true)
      expect(totals(s)).toMatchObject({ typed: BODY.length, history: 0, unknown: 0 })
    })

    it('K3: 60 word-sized select-deletes, each its own undo, after 2050 sentence cuts, come back typed', { timeout: 300_000 }, () => {
      const s = withSentenceGhosts(2050, legacyHistory)
      for (let i = 0; i < 60; i++) { s.wait(3000); s.sel(10 + i); s.selectDelete(5) }
      for (let i = 0; i < 60; i++) { s.wait(3000); s.undo() }
      expect(s.text().startsWith(BODY)).toBe(true)
      expect(totals(s)).toMatchObject({ typed: BODY.length, history: 0, unknown: 0 })
    })

    it('K4: 260 hand-tapped Backspaces 400 ms apart (one undo group) after 2050 sentence cuts come back typed in one undo', { timeout: 300_000 }, () => {
      const s = withSentenceGhosts(2050, legacyHistory)
      const own = (S1 + S2 + S3).slice(0, 260)
      s.wait(3000); s.sel(s.end()); s.type(own, 40)
      s.wait(3000); s.backspace(260, 400)
      s.wait(3000); s.undo()
      expect(s.text().endsWith(own)).toBe(true)
      expect(totals(s)).toMatchObject({ typed: BODY.length + 260, history: 0, unknown: 0 })
    })

    it('K5: 2100 alternating Backspace / Delete keys (one undo group, a piece per key) cannot push a cut paste out', { timeout: 300_000 }, () => {
      const P = 'When the flood finally came in the night the people of the town moved their things to the roof and waited there. They waited until the morning light showed how far the water had come. '
      const s = new EditSim(undefined, { legacyHistory })
      s.type(S1)
      s.wait(3000); s.sel(s.end()); s.paste(P)
      s.wait(3000); const at = s.find(P); s.cut(at, at + P.length)
      flushRing(s)
      s.wait(3000); s.sel(s.end()); s.type('ab'.repeat(1100), 5)
      s.wait(3000); s.sel(1 + S1.length + 1100)
      for (let i = 0; i < 2100; i++) {
        s.t += 33
        const p = s.state.selection.from
        ;(s as unknown as { rec: (tr: unknown, src: string) => void }).rec(i % 2 ? s.state.tr.delete(p, p + 1) : s.state.tr.delete(p - 1, p), 'input')
      }
      s.wait(3000); s.undo() // the junk comes back
      s.wait(3000); s.undo() // the junk goes
      s.wait(3000); s.undo() // the cut of P is undone
      expect(s.text()).toBe(S1 + P)
      expect(totals(s)).toMatchObject({ typed: S1.length, paste: P.length, history: 0 })
    })

    it('K6: 2100 Backspace taps 400 ms apart (one undo group, a piece per key) cannot push a cut paste out', { timeout: 300_000 }, () => {
      const P = 'When the flood finally came in the night the people of the town moved their things to the roof and waited there. They waited until the morning light showed how far the water had come. '
      const s = new EditSim(undefined, { legacyHistory })
      s.type(S1)
      s.wait(3000); s.sel(s.end()); s.paste(P)
      s.wait(3000); const at = s.find(P); s.cut(at, at + P.length)
      flushRing(s)
      s.wait(3000); s.sel(s.end()); s.type('ab'.repeat(1050), 5)
      s.wait(3000); s.backspace(2100, 400)
      s.wait(3000); s.undo() // the junk comes back
      s.wait(3000); s.undo() // the junk goes
      s.wait(3000); s.undo() // the cut of P is undone
      expect(s.text()).toBe(S1 + P)
      expect(totals(s)).toMatchObject({ typed: S1.length, paste: P.length, history: 0 })
    })
  })
}

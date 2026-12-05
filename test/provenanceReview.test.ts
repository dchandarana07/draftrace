/**
 * Regressions from an adversarial review of the provenance engine. Each block
 * names the finding it pins. Two rules, as in provenanceMoves.test.ts:
 *   1. an honest writer's own text comes back as typed, however it was moved,
 *      copied, undone or redone;
 *   2. no sequence makes more characters "typed" than were keyed, and pasted
 *      or assistant text keeps its origin.
 */
import { describe, expect, it } from 'vitest'
import { EditSim, schema, BODY, S1, S2, S3, S4 } from './helpers/editSim'
import { computeProvenance, ProvenancePainter } from '../src/lib/provenance'

const EXTERNAL = 'When the flood finally came in the night the people of the town moved their things to the roof and waited there. '

const keyedOf = (s: EditSim) => s.events.filter((e) => e.source === 'input' && e.delta > 0).length

function analyse(s: EditSim) {
  const prov = computeProvenance(schema, [], s.events)
  const painter = new ProvenancePainter(schema, [], s.events)
  painter.seek(s.events.length - 1)
  expect(painter.spans().map((x) => [x.from, x.to, x.origin])).toEqual(prov.spans.map((x) => [x.from, x.to, x.origin]))
  expect(prov.stepsSkipped).toBe(0)
  expect(prov.finalDoc.textContent).toBe(s.text())
  expect(prov.totals.typed).toBeLessThanOrEqual(keyedOf(s))
  const metas = prov.liveMetas.filter(Boolean)
  expect(new Set(metas).size).toBe(metas.length)
  return prov
}
// Every block runs twice: with the undo / redo direction the recorder writes
// on history steps (historyDir), and as a legacy recording without it, which
// is how every session recorded before that field replays.
const MODES = [
  { name: 'recorded direction', legacyHistory: false },
  { name: 'legacy recording (no direction)', legacyHistory: true },
] as const

describe.each(MODES)('$name', ({ legacyHistory }) => {
  const sim = () => new EditSim(undefined, { legacyHistory })
  const typedBody = () => { const s = sim(); s.type(BODY); return s }

  // ── HIGH: pairing used to swap in fresh metadata objects for the originals ──
  describe('a pasted duplicate of your own text never counts as typed', () => {
    it('drag a sentence, paste a copy, undo both, paste it again', () => {
      const s = typedBody()
      const p = s.find(S2)
      s.dragMove(p, p + S2.length, s.end())
      s.sel(1); s.paste(S2)
      s.undo(); s.undo()
      expect(s.text()).toBe(BODY)
      expect(analyse(s).totals.typed).toBe(BODY.length)
      s.sel(s.end()); s.paste(S2)
      let t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, S2.length])
      s.sel(1); s.paste(S2)
      t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, 2 * S2.length])
    })
    it('cut, paste, paste a copy, undo three times, paste it again', () => {
      const s = typedBody()
      const p = s.find(S2)
      const text = s.cut(p, p + S2.length)
      s.sel(s.end()); s.paste(text)
      s.sel(1); s.paste(S2)
      s.undo(); s.undo(); s.undo()
      expect(s.text()).toBe(BODY)
      s.sel(s.end()); s.paste(S2)
      const t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, S2.length])
    })
    it('cut plus backspaces in one undo group, undo, paste a phrase, paste the sentence', () => {
      const s = typedBody()
      const p = s.find(S2)
      s.wait(3000); s.cut(p, p + S2.length); s.backspace(14, 100)
      s.wait(3000); s.undo()
      expect(s.text()).toBe(BODY)
      const phrase = 'the water always remembers'
      s.sel(s.end()); s.paste(phrase)
      s.sel(s.end()); s.paste(S2)
      const t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, phrase.length + S2.length])
    })
    it('cut plus backspaces, undo, paste two sentences, paste one of them again', () => {
      const s = typedBody()
      const p = s.find(S2)
      s.wait(3000); s.cut(p, p + S2.length); s.backspace(14, 100)
      s.wait(3000); s.undo()
      s.sel(s.end()); s.paste(S2 + S3)
      s.sel(s.end()); s.paste(S2)
      const t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, 2 * S2.length + S3.length])
    })
    it('pasted and assistant text keep their origin through the same sequence', () => {
      for (const src of ['paste', 'ai'] as const) {
        const s = sim()
        s.type('Intro line one. ')
        s.paste(EXTERNAL, src)
        s.type('Outro line two. ')
        const p = s.find(EXTERNAL)
        s.dragMove(p, p + EXTERNAL.length, s.end())
        s.sel(1); s.paste(EXTERNAL)
        s.undo(); s.undo()
        s.sel(s.end()); s.paste(EXTERNAL)
        const t = analyse(s).totals
        expect(t.typed).toBe(32)
        if (src === 'paste') expect(t.paste).toBe(2 * EXTERNAL.length)
        else expect([t.ai, t.paste]).toEqual([EXTERNAL.length, EXTERNAL.length])
      }
    })

    it('seeded sentence copy / cut / drag / undo / redo sequences never make typed exceed keyed', { timeout: 120_000 }, () => {
      // Biased to one whole sentence, so the same text is duplicated, removed and
      // restored at the same places often enough to hit stale-identity paths.
      // (Before the in-place tagging fix this failed at run 118: typed 493 > 396.)
      let seed = 0
      const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
      const ri = (n: number) => Math.floor(rnd() * n)
      const SENTENCES = [S1, S2, S3, S4]
      const occurrences = (s: EditSim, text: string) => {
        const out: number[] = []
        s.state.doc.descendants((n, p) => {
          if (!n.isText) return
          let i = -1
          while ((i = n.text!.indexOf(text, i + 1)) !== -1) out.push(p + i)
        })
        return out
      }
      const range = (s: EditSim): [number, number] | null => {
        const size = s.state.doc.content.size
        if (rnd() < 0.75) {
          // one sentence, so its copies, cuts and restores keep meeting
          const at = occurrences(s, S2)
          if (at.length) { const p = at[ri(at.length)]; return [p, p + S2.length] }
        }
        if (size < 20) return null
        const a = 1 + ri(size - 17)
        return [a, Math.min(size - 1, a + 15 + ri(80))]
      }
      const spot = (s: EditSim) => {
        const starts = SENTENCES.flatMap((t) => occurrences(s, t))
        return rnd() < 0.3 || starts.length === 0 ? s.end() : starts[ri(starts.length)]
      }
      for (let run = 1; run <= 300; run++) {
        seed = run * 7919
        const s = typedBody()
        const painter = new ProvenancePainter(schema, [], s.events)
        let clip = ''
        for (let op = 0; op < 20; op++) {
          s.wait(800) // one undo group per operation
          const k = ri(10)
          const r = range(s)
          if (k <= 1 && r) { clip = s.state.doc.textBetween(r[0], r[1]); s.sel(spot(s)); s.paste(clip) }
          else if (k === 2 && r) clip = s.cut(r[0], r[1])
          else if (k === 3 && clip) { s.sel(spot(s)); s.paste(clip) }
          else if (k === 4 && r) { const t = spot(s); if (t < r[0] || t > r[1]) s.dragMove(r[0], r[1], t) }
          else if (k >= 5 && k <= 7) s.undo()
          else if (k === 8) s.redo()
          else if (k === 9) s.wait(31 * 60_000)
          painter.seek(s.events.length - 1)
          let typed = 0
          for (const sp of painter.spans()) if (sp.origin === 'typed') typed += sp.to - sp.from
          if (typed > keyedOf(s)) throw new Error(`run ${run} op ${op}: typed ${typed} > keyed ${keyedOf(s)}`)
          const metas = painter.live.filter(Boolean)
          if (new Set(metas).size !== metas.length) throw new Error(`run ${run} op ${op}: a character is in the document twice`)
        }
        analyse(s)
      }
    })
  })

  // ── restoreGhost used to take the newest matching piece even on the redo side ──
  describe('undo and redo pick the removal they invert', () => {
    function t3() {
      const s = typedBody()
      const p = s.find(S2)
      const text = s.cut(p, p + S2.length)
      s.sel(s.end()); s.paste(text) // a move
      s.sel(1); s.paste(S2) // a copy at the start
      s.sel(p + S2.length); s.paste(text) // the clipboard again at the old place
      return s
    }
    it('undo four times back to the start restores every sentence as typed', () => {
      const s = t3()
      s.undo(); s.undo(); s.undo(); s.undo()
      expect(s.text()).toBe(BODY)
      const t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, 0])
      s.redo(); s.redo(); s.redo(); s.redo()
      const r = analyse(s).totals
      expect([r.typed, r.paste]).toEqual([BODY.length, 2 * S2.length])
    })
    it('an interleaved undo / redo chain ends where it started', () => {
      const s = t3()
      const before = analyse(s).totals
      s.undo(); s.undo(); s.redo(); s.undo(); s.redo(); s.redo()
      const t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([before.typed, before.paste])
      s.undo(); s.undo(); s.undo(); s.undo()
      expect(s.text()).toBe(BODY)
      expect(analyse(s).totals.typed).toBe(BODY.length)
    })
    it('same text removed twice at one place, by an edit and by an undo: each comes back by its own direction', () => {
      // Cut a sentence, paste the same text back at the same place after the move
      // window (an unlinked paste), then undo both: the first undo removes the
      // paste, the second must put back the CUT sentence (typed), not the paste.
      const s = typedBody()
      const p = s.find(S2)
      s.wait(3000)
      const text = s.cut(p, p + S2.length)
      s.wait(31 * 60_000)
      s.sel(p); s.paste(text)
      const pasted = analyse(s).totals
      s.wait(3000); s.undo(); s.wait(3000); s.undo()
      expect(s.text()).toBe(BODY)
      let t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, 0])
      // Redoing the paste records exactly what undoing the cut would (same steps,
      // same document). With the direction on the steps (historyDir) the redo
      // puts the paste back; a legacy recording cannot tell the two apart, and
      // the tie restores the writer's own typed sentence. Invariants hold in both.
      s.wait(3000); s.redo(); s.wait(3000); s.redo()
      t = analyse(s).totals
      expect(t.typed + t.paste).toBe(BODY.length)
      expect(t.typed).toBeGreaterThanOrEqual(pasted.typed)
      if (!legacyHistory) expect([t.typed, t.paste]).toEqual([pasted.typed, pasted.paste])
    })
    it('still tells undo from redo after a long typing run between the edit and the undo', () => {
      // The unlinked same-place case again, with 400 characters typed in between,
      // one event each: direction must still be known when the undos reach the paste.
      const s = typedBody()
      const p = s.find(S2)
      s.wait(3000)
      const text = s.cut(p, p + S2.length)
      s.wait(31 * 60_000)
      s.sel(p); s.paste(text)
      s.wait(3000); s.sel(s.end())
      for (let i = 0; i < 8; i++) { s.type('and then I kept writing about the flood and the town. ', 120); s.wait(3000) }
      for (let i = 0; i < 8; i++) { s.wait(3000); s.undo() } // the typing
      expect(s.text()).toBe(BODY) // the pasted text is still there: same text, so check origins
      let t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length - S2.length, S2.length])
      s.wait(3000); s.undo(); s.wait(3000); s.undo() // the paste, then the cut
      expect(s.text()).toBe(BODY)
      t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, 0])
    })
  })

  // ── a character that had ever been paired could not be paired again ──
  describe('moving the same sentence twice by copy, paste and delete', () => {
    function pr2() {
      const s = typedBody()
      const p = s.find(S2)
      s.wait(3000); s.sel(s.end()); s.paste(S2)
      s.cut(p, p + S2.length)
      s.wait(31 * 60_000)
      s.sel(1); s.paste(S2)
      const mid = analyse(s).totals
      expect([mid.typed, mid.paste]).toEqual([BODY.length, S2.length]) // a duplicate while both are there
      const q = s.text().lastIndexOf(S2) + 1
      s.cut(q, q + S2.length)
      return s
    }
    it('a second move 31 minutes later keeps the sentence typed', () => {
      const s = pr2()
      const t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, 0])
    })
    it('undoing both moves back to the start restores it as typed, and redo moves it again', () => {
      const s = pr2()
      s.undo()
      let t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, S2.length])
      s.undo(); s.undo(); s.undo()
      expect(s.text()).toBe(BODY)
      t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, 0])
      s.redo(); s.redo(); s.redo(); s.redo()
      t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, 0])
    })
    it('delete the copy, then later move a longer passage by copy, paste, delete', () => {
      const s = typedBody()
      s.wait(3000); s.sel(s.end()); s.paste(S2)
      s.wait(3000)
      const q = s.text().lastIndexOf(S2) + 1
      s.cut(q, q + S2.length)
      s.wait(3000)
      s.sel(1); s.paste(S2 + S3)
      const p = s.text().lastIndexOf(S2 + S3) + 1
      s.cut(p, p + (S2 + S3).length)
      let t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, 0])
      s.undo(); s.undo(); s.undo(); s.undo()
      expect(s.text()).toBe(BODY)
      t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, 0])
      s.redo(); s.redo(); s.redo(); s.redo()
      t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, 0])
    })
    it('two live copies of a moved sentence still credit only one', () => {
      const s = pr2()
      s.sel(1); s.paste(S2)
      s.sel(s.end()); s.paste(S2)
      const t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, 2 * S2.length])
      const q = s.find(S2)
      s.cut(q, q + S2.length) // delete the typed one: one of the copies takes over
      const u = analyse(s).totals
      expect([u.typed, u.paste]).toEqual([BODY.length, S2.length])
    })
  })

  // ── a short burst mixing Backspace, typing and Forward-Delete, undone at once ──
  describe('undo of a mixed Backspace / type / Forward-Delete burst', () => {
    it('backspace 4, type 2, forward-delete 3, undo', () => {
      const s = typedBody(); s.wait(3000)
      s.sel(s.find(S3) + 30)
      s.backspace(4); s.type('ab', 100); s.forwardDelete(3)
      s.wait(2000); s.undo()
      expect(s.text()).toBe(BODY)
      const t = analyse(s).totals
      expect([t.typed, t.history]).toEqual([BODY.length, 0])
    })
    it('type 3, forward-delete 4, backspace 5, undo', () => {
      const s = typedBody(); s.wait(3000)
      s.sel(s.find(S3) + 30)
      s.type('abc', 100); s.forwardDelete(4); s.backspace(5)
      s.wait(2000); s.undo()
      expect(s.text()).toBe(BODY)
      const t = analyse(s).totals
      expect([t.typed, t.history]).toEqual([BODY.length, 0])
    })
    it('across a typed / pasted boundary each character comes back with its own origin', () => {
      const s = typedBody()
      s.sel(s.end()); s.paste(EXTERNAL)
      s.wait(3000)
      s.sel(1 + BODY.length) // the boundary: typed before, pasted after
      s.backspace(4); s.type('ab', 100); s.forwardDelete(3)
      s.wait(2000); s.undo()
      expect(s.text()).toBe(BODY + EXTERNAL)
      const t = analyse(s).totals
      expect([t.typed, t.paste, t.history]).toEqual([BODY.length, EXTERNAL.length, 0])
    })
    it('seeded bursts of Backspace / type / Forward-Delete / select-delete, one undo, all come back typed', { timeout: 120_000 }, () => {
      let seed = 0
      const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
      const ri = (n: number) => Math.floor(rnd() * n)
      const bad: string[] = []
      let checked = 0
      for (let run = 1; run <= 300; run++) {
        seed = run * 104729
        const s = typedBody(); s.wait(3000)
        s.sel(10 + ri(BODY.length - 20))
        const toks: string[] = []
        for (let k = 0, n = 2 + ri(5); k < n; k++) {
          const c = 'tbfx'[ri(4)]; const m = 1 + ri(6); toks.push(c + m)
          const from = s.state.selection.from; const $p = s.state.doc.resolve(from)
          if (c === 't') s.type('abcdef'.slice(0, m), 100)
          else if (c === 'b') s.backspace(Math.min(m, $p.parentOffset))
          else if (c === 'f') s.forwardDelete(Math.min(m, $p.parent.content.size - $p.parentOffset))
          else { const d = Math.min(m, $p.parentOffset); if (d > 0) s.selectDelete(d) }
        }
        s.wait(3000); s.undo()
        if (s.text() !== BODY) continue // the burst spanned two undo groups
        checked++
        const t = analyse(s).totals
        if (t.typed !== BODY.length || t.history !== 0) bad.push(`${run} [${toks.join(' ')}] typed=${t.typed} history=${t.history}`)
      }
      expect(checked).toBeGreaterThan(250)
      expect(bad).toEqual([])
    })
    it('a burst over a pasted passage never turns it typed', () => {
      const s = typedBody()
      s.sel(s.end()); s.paste(EXTERNAL)
      s.wait(3000)
      s.sel(1 + BODY.length + 40)
      s.backspace(5); s.type('xyz', 100); s.forwardDelete(6)
      s.wait(2000); s.undo()
      expect(s.text()).toBe(BODY + EXTERNAL)
      const t = analyse(s).totals
      expect(t.typed).toBe(BODY.length)
      expect(t.paste + t.history).toBe(EXTERNAL.length)
    })
  })
})

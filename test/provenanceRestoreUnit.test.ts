/**
 * Undo puts back what the undone edit removed, so a restore is tied to the
 * undo item (the ghost's `unit`), not to whichever older removal at the same
 * place happens to spell the same letters.
 *
 * The sequence (found by review fuzzing, seed L6-221): an Ask AI "d" is
 * inserted at a spot and removed; later the writer types "d" there, puts "c"
 * before it (typed or Ask AI), presses Right and Backspaces the "d" within
 * the editor's 500 ms grouping delay, so one undo step replaces "c" with "d".
 * Then "c" is Backspaced and both edits are undone. The restored "d" is the
 * writer's typed "d"; it used to come back as Ask AI, picked from the older
 * removal by text and recency. With a typed "dd" removed there in between the
 * engine before 82008c4 was right by luck; without it, it was always wrong.
 *
 * KNOWN RESIDUAL, pinned with it.fails (the Ask AI variants): the fix that
 * passes all of these (prefer the pieces of the newest undo item in
 * [pos, end] when they spell the restored text, before pickRun) was tried in
 * four forms (any position / only beyond `pos` / only unjoined pieces /
 * both) and each made 5-10 of 1,200 seeds of the review fuzz (typing inside
 * delete bursts, logging lag up to 140 ms) worse than today, while fixing
 * 68-120 — including a swap of a pasted and a typed character's labels. The
 * rule for this engine is that no seed may get worse, so it is not adopted.
 * When it is, flip these to `it`. The cost today runs both ways. One
 * character of the writer's own typing comes back labelled Ask AI after this
 * exact sequence; and the mirror (below): an Ask AI or pasted word inserted
 * where the writer had typed and removed the same word comes back TYPED
 * after the same grouped edit and two undos — the laundering direction. It
 * is bounded (it needs an identical typed removal at that spot, so typed
 * never exceeds keyed) and HEAD e2abb0e behaves the same, but it weighs
 * against "no seed worse" treating both directions as equal when the
 * candidate fixes are reconsidered.
 */
import { describe, expect, it } from 'vitest'
import type { Transaction } from '@tiptap/pm/state'
import { EditSim, schema } from './helpers/editSim'
import { ProvenancePainter } from '../src/lib/provenance'

class KSim extends EditSim {
  /** Backspace one character `gap` ms after the previous event. */
  bs(gap: number) {
    this.t += gap
    const p = this.state.selection.from
    ;(this as unknown as { rec: (tr: Transaction, src: string) => void }).rec(this.state.tr.delete(p - 1, p), 'input')
  }
}
/** One letter per position of the current document: t(yped), a(i), ... */
const live = (s: EditSim) => {
  const p = new ProvenancePainter(schema, [], s.events)
  p.seek(s.events.length - 1)
  return p.live.map((m) => (m ? m.origin[0] : '.')).join('')
}

describe.each([false, true])('undo restores the removal of the undone edit (legacy history recording: %s)', (legacyHistory) => {
  for (const variant of ['aiGhostOnly', 'aiGhostThenTypedRun', 'typedRunOnly'] as const)
    for (const gap of [100, 388, 480])
      for (const cSrc of ['ai', 'typed'] as const) {
        const test = variant === 'typedRunOnly' ? it : it.fails // see KNOWN RESIDUAL above
        test(`${variant}, Backspace ${gap} ms after the ${cSrc} "c"`, { timeout: 60_000 }, () => {
          const s = new KSim(undefined, { legacyHistory })
          s.type('Hello there. ', 150)
          const P = 14 // end of the text
          if (variant !== 'typedRunOnly') {
            // an Ask AI "d" inserted at P, then Backspaced
            s.wait(3000); s.sel(P); s.paste('d', 'ai'); s.wait(3000); s.sel(P + 1); s.bs(100)
          }
          if (variant !== 'aiGhostOnly') {
            // a typed "dd" removed there by two quick Backspaces (one joined piece)
            s.wait(3000); s.sel(P); s.type('dd', 150); s.wait(3000); s.sel(P + 2); s.bs(100); s.bs(100)
          }
          s.wait(3000); s.sel(P); s.type('d', 150) // the typed "d"
          s.wait(3000); s.sel(P)
          if (cSrc === 'ai') s.paste('c', 'ai')
          else s.type('c', 150)
          s.sel(P + 2); s.bs(gap) // Right, Backspace the "d": same undo item as the "c"
          s.sel(P + 1); s.bs(700) // Backspace the "c"
          s.wait(3000); s.undo()
          expect(s.text()).toBe('Hello there. c')
          expect(live(s).slice(13)).toBe(cSrc === 'ai' ? 'ta.' : 'tt.')
          s.wait(3000); s.undo()
          expect(s.text()).toBe('Hello there. d')
          expect(live(s).slice(13)).toBe('tt.')
        })
      }
})

/**
 * The mirror: the restore picks the older TYPED removal of the same word at
 * the same spot, so an Ask AI or pasted word comes back typed. The setup is
 * checked in a plain `it`, so a broken setup cannot pass as the pinned
 * residual; only the final label is in `it.fails`.
 */
describe.each([false, true])('undo restores an Ask AI or pasted word, not an older typed one (legacy history recording: %s)', (legacyHistory) => {
  const W = 'grandmother'
  const run = (src: 'ai' | 'paste', cSrc: 'typed' | 'ai' | 'paste') => {
    const s = new KSim(undefined, { legacyHistory })
    const del = () => (s as unknown as { rec: (tr: Transaction, src: string) => void }).rec(s.state.tr.deleteSelection(), 'input')
    s.type('Hello there. ', 150)
    const P = 14
    s.wait(3000); s.sel(P); s.type(W, 150)
    s.wait(3000); s.sel(P, P + W.length); s.t += 100; del() // the typed word, select + Delete
    s.wait(3 * 60_000) // past the short-move window, so the paste is not a move of it
    s.sel(P); s.paste(W, src)
    const mid = live(s).slice(13)
    s.wait(3000); s.sel(P)
    if (cSrc === 'typed') s.type('c', 150)
    else s.paste('c', cSrc)
    s.t += 100; s.sel(P + 1, P + 1 + W.length); del() // within the group delay: one undo item with the "c"
    s.sel(P + 1); s.bs(700) // Backspace the "c"
    s.wait(3000); s.undo(); s.wait(3000); s.undo()
    return { mid, text: s.text(), final: live(s).slice(13) }
  }
  for (const src of ['ai', 'paste'] as const)
    for (const cSrc of ['typed', 'ai', 'paste'] as const) {
      const want = 't' + src[0].repeat(W.length) + '.'
      it(`setup: ${src} "${W}" over an older typed removal, "c" ${cSrc}`, { timeout: 60_000 }, () => {
        const r = run(src, cSrc)
        expect(r.mid).toBe(want)
        expect(r.text).toBe('Hello there. ' + W)
      })
      it.fails(`the restored ${src} word keeps its label (KNOWN RESIDUAL: comes back typed), "c" ${cSrc}`, { timeout: 60_000 }, () => {
        expect(run(src, cSrc).final).toBe(want)
      })
    }
})

/**
 * deletedChars for a selection deleted or typed over across NESTED lists and
 * quotes. ProseMirror records these as a ReplaceAroundStep; the removed text
 * is estimated from the step JSON alone (see replaceAroundRemoved). The old
 * estimate subtracted the closings of ancestors that the selection never
 * opened, so a list item deleted into its own sub-item lost 4 of 45
 * characters, and ~10 levels deep 14 of 56. Too low a count leans an honest
 * student toward the copy-typing "low deletion" vote, so the estimate must
 * never come in under the text actually removed; a small over-count (a few
 * boundary tokens) is the accepted, safe error.
 */
import { describe, expect, it } from 'vitest'
import { TextSelection, type Transaction } from '@tiptap/pm/state'
import { undo, redo } from '@tiptap/pm/history'
import { EditSim } from './helpers/editSim'
import { computeSessionMetrics } from '../src/lib/sessionMetrics'

type J = Record<string, unknown>
const P = (t: string): J => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })
const LI = (...c: J[]): J => ({ type: 'listItem', content: c })
const UL = (...c: J[]): J => ({ type: 'bulletList', content: c })
const OL = (...c: J[]): J => ({ type: 'orderedList', content: c })
const BQ = (...c: J[]): J => ({ type: 'blockquote', content: c })
const A = 'Alpha beta gamma delta epsilon.'
const B = 'Zeta eta theta iota kappa lambda.'
const M = 'Mu nu xi omicron pi rho.'

function record(s: EditSim, tr: Transaction, source = 'input') {
  s.t += 800
  ;(s as unknown as { rec: (tr: Transaction, source: string) => void }).rec(tr, source)
}
const deleted = (s: EditSim) => computeSessionMetrics(s.events).deletedChars
/** Nest `inner` under n more list levels, each with a paragraph of its own. */
function deepList(n: number, inner: J): J {
  let node = inner
  for (let i = n; i > 0; i--) node = UL(LI(P(`level ${i} words here.`), node))
  return node
}

const CASES: Array<[string, J[], string, string]> = [
  ['list item -> its own sub-item', [UL(LI(P(A), UL(LI(P(B)))))], 'beta', 'kappa'],
  ['sub-item -> parent list\'s next item', [UL(LI(P(A), UL(LI(P(B)))), LI(P(M)))], 'eta theta', 'xi'],
  ['sub-item -> following top-level paragraph', [UL(LI(P(A), UL(LI(P(B))))), P(M)], 'eta theta', 'xi'],
  ['quote paragraph -> list inside the same quote', [BQ(P(A), UL(LI(P(B))))], 'beta', 'kappa'],
  ['quote paragraph -> nested quote', [BQ(P(A), BQ(P(B)))], 'beta', 'kappa'],
  ['ordered item -> bullet sub-sub-item', [OL(LI(P(A), UL(LI(P(M), OL(LI(P(B)))))))], 'beta', 'kappa'],
  ['3 levels deep: item -> sub-sub-item', [UL(LI(P(A), UL(LI(P(M), UL(LI(P(B)))))))], 'beta', 'kappa'],
  ['10 levels deep: item -> its sub-item', [deepList(9, UL(LI(P(A), UL(LI(P(B))))))], 'beta', 'kappa'],
  ['list in a quote -> paragraph after the quote', [BQ(UL(LI(P(A)), LI(P(B)))), P(M)], 'beta', 'xi'],
]

describe('deletedChars never under-counts a deletion across nested lists or quotes', () => {
  for (const [name, content, a, b] of CASES) {
    for (const typeOver of [null, 'Z']) {
      it(`${typeOver ? 'typing over' : 'deleting'}: ${name}`, () => {
        const s = new EditSim({ type: 'doc', content })
        const before = s.state.doc.textContent.length
        const d0 = deleted(s)
        s.sel(s.find(a), s.find(b))
        record(s, typeOver ? s.state.tr.insertText(typeOver) : s.state.tr.deleteSelection())
        expect(s.events.at(-1)!.steps).toEqual([expect.objectContaining({ stepType: 'replaceAround' })])
        const removed = before - s.state.doc.textContent.length + (typeOver?.length ?? 0)
        const added = deleted(s) - d0
        expect(added).toBeGreaterThanOrEqual(removed - (typeOver?.length ?? 0))
        // a bounded over-count: two boundary tokens per shared level at most
        expect(added).toBeLessThanOrEqual(removed + 24)
      })
    }
  }

  it('is exact for the reported case (a list item deleted into its own sub-item)', () => {
    const s = new EditSim({ type: 'doc', content: CASES[0][1] })
    const removed = s.state.doc.textBetween(s.find('beta'), s.find('kappa')).length
    s.sel(s.find('beta'), s.find('kappa'))
    record(s, s.state.tr.deleteSelection())
    expect(deleted(s)).toBe(removed)
  })

  it('undo adds 0 and redo counts the deletion again', () => {
    const s = new EditSim({ type: 'doc', content: CASES[6][1] })
    s.sel(s.find('beta'), s.find('kappa'))
    const removed = s.state.doc.textBetween(s.find('beta'), s.find('kappa')).length
    record(s, s.state.tr.deleteSelection())
    const d1 = deleted(s)
    expect(d1).toBeGreaterThanOrEqual(removed)
    s.undo()
    expect(deleted(s)).toBe(d1)
    s.redo()
    expect(deleted(s)).toBe(2 * d1)
  })

  // Random nested documents, random selections across them: the count is
  // never below the text the edit removed. Seeded, so a failure reproduces.
  it('seeded nested documents: no deletion or type-over is under-counted', { timeout: 60_000 }, () => {
    let x = 0
    const rnd = () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 4294967296 }
    const ri = (n: number) => Math.floor(rnd() * n)
    const WORDS = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi'.split(' ')
    const sentence = () => Array.from({ length: 3 + ri(6) }, () => WORDS[ri(WORDS.length)]).join(' ') + '.'
    const block = (depth: number): J => {
      const k = ri(depth > 3 ? 2 : 6)
      if (k <= 1) return P(sentence())
      const kids = (): J[] => [P(sentence()), ...(rnd() < 0.5 ? [block(depth + 1)] : [])]
      if (k === 2) return BQ(...kids())
      const list = k === 3 ? OL : UL
      return list(...Array.from({ length: 1 + ri(3) }, () => LI(...kids())))
    }
    let checked = 0
    for (let seed = 1; seed <= 400; seed++) {
      x = seed * 2654435761
      const s = new EditSim({ type: 'doc', content: Array.from({ length: 2 + ri(3) }, () => block(0)) })
      for (let op = 0; op < 5; op++) {
        const text: number[] = []
        s.state.doc.descendants((n, pos) => { if (n.isText) for (let i = 0; i <= n.nodeSize; i++) text.push(pos + i) })
        const [f, t] = [text[ri(text.length)], text[ri(text.length)]].sort((p, q) => p - q)
        if (f === t) continue
        const before = s.state.doc.textContent.length
        const d0 = deleted(s)
        const typeOver = rnd() < 0.4 ? 'Z' : null
        const tr = s.state.tr.setSelection(TextSelection.create(s.state.doc, f, t))
        record(s, typeOver ? tr.insertText(typeOver) : tr.deleteSelection())
        const removed = before - s.state.doc.textContent.length + (typeOver?.length ?? 0)
        const added = deleted(s) - d0
        expect(added, `seed ${seed} op ${op} ${JSON.stringify(s.events.at(-1)!.steps).slice(0, 300)}`).toBeGreaterThanOrEqual(removed - (typeOver?.length ?? 0))
        checked++
        if (rnd() < 0.3) {
          // undo, sometimes redo: an undo puts text back (adds ~0), a redo
          // deletes it again and must count at least that much again
          let out: Transaction | null = null
          undo(s.state, (u) => { out = u })
          if (out) record(s, out, 'history')
          if (rnd() < 0.5) {
            const b2 = s.state.doc.textContent.length
            const d2 = deleted(s)
            out = null
            redo(s.state, (u) => { out = u })
            if (out) {
              record(s, out, 'history')
              expect(deleted(s) - d2).toBeGreaterThanOrEqual(b2 - s.state.doc.textContent.length)
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(1000)
  })
})

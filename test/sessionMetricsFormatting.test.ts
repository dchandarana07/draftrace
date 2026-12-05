/**
 * Formatting removes no text. The recorder logs every doc-changing
 * transaction as 'input' (and undo/redo of it as 'history'), so bold,
 * headings, lists and quotes reach deletedChars. Counting their from..to
 * spans as deleted text turned off Flag A's deletion vote after one Ctrl+B.
 */
import { describe, expect, it } from 'vitest'
import type { Transaction } from '@tiptap/pm/state'
import { findWrapping, liftTarget } from '@tiptap/pm/transform'
import { EditSim, S1, S2, S3, S4 } from './helpers/editSim'
import { computeSessionMetrics } from '../src/lib/sessionMetrics'
import { computeTypeDetection, TYPE_DETECTION_CONSTANTS as C } from '../src/lib/typeDetection'
import type { ServerEvent } from '../src/lib/api'

/** Record a toolbar-style transaction the way useSessionRecorder does. */
function record(s: EditSim, build: (tr: Transaction) => Transaction, source = 'input') {
  s.t += 800
  ;(s as unknown as { rec: (tr: Transaction, source: string) => void }).rec(build(s.state.tr), source)
}
const deleted = (s: EditSim) => computeSessionMetrics(s.events).deletedChars

describe('deletedChars ignores formatting', () => {
  it('bold, unbold, heading, list wrap/lift, quote wrap/lift and undo of bold all add 0', () => {
    const s = new EditSim()
    s.type(S1 + S2 + S3 + S4)
    expect(deleted(s)).toBe(0)
    const end = s.state.doc.content.size - 1
    const { bold } = s.state.schema.marks
    const { heading, paragraph, bulletList, blockquote } = s.state.schema.nodes

    record(s, (tr) => tr.addMark(1, end, bold.create()))
    expect(s.events.at(-1)!.steps).toEqual([expect.objectContaining({ stepType: 'addMark' })])
    expect(deleted(s)).toBe(0)

    s.undo() // removeMark step, recorded as 'history'
    expect(s.events.at(-1)!.source).toBe('history')
    expect(deleted(s)).toBe(0)
    s.redo()
    expect(deleted(s)).toBe(0)

    record(s, (tr) => tr.removeMark(1, end, bold))
    record(s, (tr) => tr.setBlockType(1, 1, heading, { level: 2 }))
    expect(s.events.at(-1)!.steps).toEqual([expect.objectContaining({ stepType: 'replaceAround' })])
    record(s, (tr) => tr.setBlockType(1, 1, paragraph))
    expect(deleted(s)).toBe(0)

    for (const wrapper of [bulletList, blockquote]) {
      const $a = s.state.doc.resolve(2), $b = s.state.doc.resolve(s.state.doc.content.size - 2)
      const range = $a.blockRange($b)!
      record(s, (tr) => tr.wrap(range, findWrapping(range, wrapper)!))
      expect(deleted(s)).toBe(0)
      // lift back out: replaceAround that shrinks the node size by the
      // wrapper tokens without removing a character
      for (let guard = 0; guard < 3 && s.state.doc.firstChild!.type !== paragraph; guard++) {
        const $x = s.state.doc.resolve(4), r2 = $x.blockRange(s.state.doc.resolve(s.state.doc.content.size - 4))!
        const target = liftTarget(r2)
        if (target == null) break
        record(s, (tr) => tr.lift(r2, target))
        expect(s.events.at(-1)!.delta).toBeLessThan(0)
      }
      expect(deleted(s)).toBe(0)
    }
    expect(s.state.doc.textContent).toBe((S1 + S2 + S3 + S4))
  })

  it('real deletions still count, before and after formatting', () => {
    const s = new EditSim()
    s.type(S1 + S2)
    record(s, (tr) => tr.addMark(1, 40, s.state.schema.marks.bold.create()))
    s.cut(5, 5 + 30) // 30 characters, one event
    s.sel(s.state.doc.content.size - 1)
    s.backspace(4)
    expect(deleted(s)).toBe(34)
    s.undo() // the four backspaces come back: undo inserts, removes nothing
    expect(deleted(s)).toBe(34)
  })

  it('legacy records keep their old reading', () => {
    // steps without a stepType are read as replace steps; no steps at all
    // fall back to the size delta
    const ev = (ts: number, extra: Partial<ServerEvent>): ServerEvent =>
      ({ id: ts, sessionId: 's', ts, source: 'input', delta: 0, steps: [], ...extra }) as ServerEvent
    const sm = computeSessionMetrics([
      ev(1, { delta: -12, steps: [{ from: 3, to: 15 }] }),
      ev(2, { delta: -5, steps: [] }),
    ])
    expect(sm.deletedChars).toBe(17)
  })
})

// ESL-heavy transcription: within-word source checks make A2 the only
// accepted reworking vote, so the deletion rate must not move on formatting.
function lcg(seed: number) { let x = seed; return () => { x = (x * 1664525 + 1013904223) % 4294967296; return x / 4294967296 } }
function eslTranscription(seed: number, format?: (s: EditSim) => void) {
  const r = lcg(200 + seed)
  const gauss = () => Math.sqrt(-2 * Math.log(r() + 1e-9)) * Math.cos(2 * Math.PI * r())
  const gap = () => Math.max(40, Math.round(170 * Math.exp(0.6 * gauss())))
  const s = new EditSim()
  const SENTS = [S1, S2, S3, S4]
  let n = 0
  s.type('The Flood\n', gap())
  for (let k = 0; k < 28; k++) {
    const sent = SENTS[k % 4]
    for (let i = 0; i < sent.length; i++) {
      if (k % 2 === 0 && i === 12) s.wait(2500) // checks the source mid-word
      s.type(sent[i], gap())
      if (++n % 80 === 0) { s.type('x', gap()); s.backspace(1, 220) }
    }
  }
  format?.(s)
  return computeTypeDetection(s.events, { totalWords: 525 })
}

describe('copy-typing advisory is not switched off by formatting', () => {
  it('ESL-heavy transcription with one bolded sentence still fires, with the same deletion rate', () => {
    for (let seed = 1; seed <= 5; seed++) {
      const plain = eslTranscription(seed)
      const bolded = eslTranscription(seed, (s) => record(s, (tr) => tr.addMark(20, 120, s.state.schema.marks.bold.create())))
      expect(plain.copyTyping.fired).toBe(true)
      expect(bolded.copyTyping.features.deletionRate).toBe(plain.copyTyping.features.deletionRate)
      expect(bolded.copyTyping.features.deletionRate).toBeLessThan(C.A2_LOW_DELETION_RATE)
      expect(bolded.copyTyping.fired).toBe(true)
    }
  }, 60_000) // 10 seeded transcriptions
})

// A selection that crosses a list-item or blockquote boundary is deleted (or
// typed over) with a ReplaceAroundStep, not a ReplaceStep: ProseMirror keeps
// the tail of the last block in the step's gap and removes everything between
// from..gapFrom and gapTo..to. That is real deleted text. Skipping every
// replaceAround made these edits add 0, which lowers the deletion rate and
// errs toward the copy-typing vote.
describe('deletedChars counts deletions that cross a list or quote boundary', () => {
  const A = 'Alpha beta gamma delta epsilon.', B = 'Zeta eta theta iota kappa lambda.'
  const Cs = 'Mu nu xi omicron pi rho.', D = 'Sigma tau upsilon phi chi.'
  type Wrap = 'bulletList' | 'orderedList' | 'blockquote'
  function doc(wrapFrom: string, wrapTo: string | null, wrapper: Wrap) {
    const s = new EditSim()
    s.type([A, B, Cs, D].join('\n'))
    const $a = s.state.doc.resolve(s.find(wrapFrom))
    const range = $a.blockRange(wrapTo ? s.state.doc.resolve(s.find(wrapTo)) : $a)!
    record(s, (tr) => tr.wrap(range, findWrapping(range, s.state.schema.nodes[wrapper])!))
    expect(deleted(s)).toBe(0)
    return s
  }
  const cases: Array<[string, string, string | null, Wrap, string, string]> = [
    ['paragraph into list item', 'Zeta', null, 'bulletList', 'beta', 'kappa'],
    ['list item into paragraph', 'Zeta', null, 'bulletList', 'eta theta', 'pi rho'],
    ['paragraph into a later list item', 'Zeta', 'Mu nu', 'orderedList', 'beta', 'xi omicron'],
    ['list item past the list end', 'Zeta', 'Mu nu', 'bulletList', 'eta theta', 'tau'],
    ['paragraph into blockquote', 'Zeta', null, 'blockquote', 'beta', 'kappa'],
    ['blockquote into paragraph', 'Zeta', null, 'blockquote', 'eta theta', 'pi rho'],
  ]
  for (const [name, wf, wt, wrapper, a, b] of cases) {
    for (const typeOver of [null, 'Z']) {
      it(`${typeOver ? 'typing over' : 'deleting'} a selection from ${name}`, () => {
        const s = doc(wf, wt, wrapper)
        const textBefore = s.state.doc.textContent.length
        const before = deleted(s)
        s.sel(s.find(a), s.find(b))
        record(s, (tr) => (typeOver ? tr.insertText(typeOver) : tr.deleteSelection()))
        expect(s.events.at(-1)!.steps).toEqual([expect.objectContaining({ stepType: 'replaceAround' })])
        const removed = textBefore - s.state.doc.textContent.length + (typeOver?.length ?? 0)
        const added = deleted(s) - before
        // exact on a single boundary; whole blocks inside the selection add
        // their two boundary tokens each, so allow a small over-count. Never
        // fewer than the text removed: the typed-over letter does not net any
        // of it out (a low count feeds the "little deletion" vote, A2).
        expect(added).toBeGreaterThanOrEqual(removed)
        expect(added).toBeLessThanOrEqual(removed + 4)
      })
    }
  }

  it('undo of a cross-boundary deletion adds 0 and redo counts it again', () => {
    const s = doc('Zeta', null, 'bulletList')
    s.sel(s.find('beta'), s.find('kappa'))
    const removed = s.state.doc.textBetween(s.find('beta'), s.find('kappa')).length
    record(s, (tr) => tr.deleteSelection())
    const d1 = deleted(s)
    expect(d1).toBe(removed)
    s.undo()
    expect(s.events.at(-1)!.source).toBe('history')
    expect(deleted(s)).toBe(d1)
    s.redo()
    expect(deleted(s)).toBe(2 * removed)
  })

  it('list toggling with the list commands still adds ~0 (liftListItem emits a non-structure replaceAround)', async () => {
    const { wrapInList, liftListItem, sinkListItem } = await import('@tiptap/pm/schema-list')
    const s = new EditSim()
    s.type([A, B, Cs, D].join('\n'))
    const { bulletList, listItem } = s.state.schema.nodes
    const run = (cmd: (st: typeof s.state, d: (tr: Transaction) => void) => boolean) =>
      record(s, () => { let out: Transaction | null = null; expect(cmd(s.state, (tr) => { out = tr })).toBe(true); return out! })
    for (const first of ['Zeta', 'Mu nu', 'Sigma']) {
      s.sel(s.find('Zeta'), s.find('Sigma'))
      run(wrapInList(bulletList))
      s.sel(s.find('Mu nu'))
      run(sinkListItem(listItem))
      run(liftListItem(listItem))
      // lift one item out: first, middle or last of the list
      s.sel(s.find(first))
      run(liftListItem(listItem))
      while (s.state.doc.childCount < 4 || s.state.doc.lastChild!.type === bulletList || s.state.doc.child(1).type === bulletList) {
        s.sel(s.find([B, Cs, D].map((x) => x.slice(0, 5)).find((n) => s.state.doc.resolve(s.find(n)).depth > 1)!))
        run(liftListItem(listItem))
      }
    }
    expect(s.state.doc.textContent).toBe(A + B + Cs + D)
    expect(deleted(s)).toBe(0)
  })
})

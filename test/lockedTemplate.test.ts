import { describe, it, expect } from 'vitest'
import { getSchema } from '@tiptap/core'
import { EditorState } from '@tiptap/pm/state'
import type { Schema } from '@tiptap/pm/model'
import { extensions } from '../src/editor/extensions'
import { LockedTemplate } from '../src/editor/extensions/LockedTemplate'
import { templateDoc, templatePromptTexts } from '../src/lib/quizTemplate'

const schema = getSchema([...extensions, LockedTemplate]) as Schema
const QUESTIONS = [{ prompt: 'Explain what makes a prompt effective.' }, { prompt: 'Describe one change.' }]
const TEXTS = templatePromptTexts(QUESTIONS)

function stateWithTemplate() {
  return EditorState.create({
    schema,
    doc: schema.nodeFromJSON(templateDoc(QUESTIONS)),
    plugins: LockedTemplate.configure({ questionTexts: TEXTS }).config.addProseMirrorPlugins!.call({
      options: { questionTexts: TEXTS },
    } as never),
  })
}

/** Apply a transaction the way the editor would, honoring filterTransaction. */
function tryApply(state: EditorState, build: (tr: ReturnType<EditorState['tr']['setMeta']>) => void) {
  const tr = state.tr
  build(tr as never)
  const allowed = state.plugins.every((p) => p.spec.filterTransaction?.(tr, state) !== false)
  return { allowed, next: allowed ? state.apply(tr) : state }
}

/** Position of the answer paragraph after question 1. */
function answerPos(state: EditorState): number {
  let pos = 0
  let seen = 0
  state.doc.forEach((node, offset) => {
    if (node.type.name === 'blockquote') seen++
    else if (seen === 1 && pos === 0) pos = offset + 1
  })
  return pos
}

describe('LockedTemplate', () => {
  it('allows typing in an answer', () => {
    const s = stateWithTemplate()
    const { allowed } = tryApply(s, (tr) => tr.insertText('my answer', answerPos(s)))
    expect(allowed).toBe(true)
  })

  it('rejects editing a question', () => {
    const s = stateWithTemplate()
    const { allowed } = tryApply(s, (tr) => tr.insertText('XX', 3))
    expect(allowed).toBe(false)
  })

  it('rejects deleting everything (select-all + delete)', () => {
    const s = stateWithTemplate()
    const { allowed } = tryApply(s, (tr) => tr.delete(0, s.doc.content.size))
    expect(allowed).toBe(false)
  })

  it('ALLOWS a paste that brings its own blockquote — losing the paste would lose the evidence', () => {
    // The regression this guards: rejecting the transaction also hides the
    // paste from the recorder, so an uncited paste would leave no trace.
    const s = stateWithTemplate()
    const quote = schema.nodes.blockquote.create(null, schema.nodes.paragraph.create(null, schema.text('pasted from the web')))
    const { allowed, next } = tryApply(s, (tr) => tr.insert(answerPos(s), quote))
    expect(allowed).toBe(true)
    expect(next.doc.textContent).toContain('pasted from the web')
    // …and both questions are still intact
    for (const t of TEXTS) expect(next.doc.textContent).toContain(t)
  })

  it('still rejects an edit to a question when the student also has a pasted quote', () => {
    const s = stateWithTemplate()
    const quote = schema.nodes.blockquote.create(null, schema.nodes.paragraph.create(null, schema.text('mine')))
    const withQuote = tryApply(s, (tr) => tr.insert(answerPos(s), quote)).next
    const { allowed } = tryApply(withQuote, (tr) => tr.insertText('ZZ', 3))
    expect(allowed).toBe(false)
  })

  it('passes everything through before the template is in the document (resume setContent)', () => {
    const empty = EditorState.create({
      schema,
      plugins: LockedTemplate.configure({ questionTexts: TEXTS }).config.addProseMirrorPlugins!.call({
        options: { questionTexts: TEXTS },
      } as never),
    })
    const doc = schema.nodeFromJSON(templateDoc(QUESTIONS))
    const { allowed } = tryApply(empty, (tr) => tr.replaceWith(0, empty.doc.content.size, doc.content))
    expect(allowed).toBe(true)
  })
})

// ── The recorder must not log what the guard rejected ─────────────────────
// TipTap emits `transaction` even for a filtered transaction, and
// `tr.docChanged` is true on it. The 2026-09-01 real-browser bell rehearsal
// recorded a paste at position 2 and repeated Backspace-lifts on the first
// question in 5/45 sessions — none of which the live editor applied — so the
// server replay grew text the student never had and flagged the submission.
import { transactionApplied } from '../src/lib/transactionApplied'
import { liftTarget } from '@tiptap/pm/transform'

describe('transactionApplied (recorder guard)', () => {
  /** Exactly what TipTap's dispatchTransaction does before emitting `transaction`. */
  const dispatch = (state: EditorState, tr: ReturnType<EditorState['tr']['setMeta']>) => state.applyTransaction(tr as never).state

  it('is false for a keystroke inside a locked question (filtered → doc unchanged)', () => {
    const s = stateWithTemplate()
    const tr = s.tr.insertText(' ', 2)
    expect(tr.docChanged).toBe(true) // the naive check the recorder used to rely on
    const after = dispatch(s, tr)
    expect(after.doc).toBe(s.doc)
    expect(transactionApplied(after, tr)).toBe(false)
  })

  it('is false for a paste dropped into the question block', () => {
    const s = stateWithTemplate()
    const para = schema.nodes.paragraph.create(null, schema.text('Paragraph 1. Résumé of a naïve café visit'))
    const tr = s.tr.insert(2, para)
    const after = dispatch(s, tr)
    expect(transactionApplied(after, tr)).toBe(false)
  })

  it('is false for Backspace at the start of the first question (lift out of the blockquote)', () => {
    // joinBackward at the head of a blockquote lifts its paragraph to the doc:
    // ReplaceAroundStep 0..nodeSize, gap 1..nodeSize-1, empty slice — the step
    // recorded 6+ times per flagged session in the bell rehearsal.
    const s = stateWithTemplate()
    const range = s.doc.resolve(2).blockRange()!
    const target = liftTarget(range)
    expect(target).not.toBeNull()
    const tr = s.tr.lift(range, target!)
    expect(tr.steps[0].toJSON().stepType).toBe('replaceAround')
    const after = dispatch(s, tr)
    expect(transactionApplied(after, tr)).toBe(false)
  })

  it('is true for typing in an answer', () => {
    const s = stateWithTemplate()
    const tr = s.tr.insertText('my answer', answerPos(s))
    const after = dispatch(s, tr)
    expect(transactionApplied(after, tr)).toBe(true)
  })
})

// ── The caret must never be trapped in a locked block ─────────────────────
// Real Chrome, 2026-09-01: Delete at the end of the empty line before a
// question node-selected the question; every later key was swallowed until a
// mouse click. Ctrl+Home walked a text caret into question 1 with the same
// result.
import { NodeSelection, TextSelection } from '@tiptap/pm/state'

describe('LockedTemplate keeps the caret out of the questions', () => {
  /** applyTransaction runs filterTransaction AND appendTransaction, like the editor. */
  const apply = (state: EditorState, tr: ReturnType<EditorState['tr']['setMeta']>) => state.applyTransaction(tr as never).state
  const q1 = (s: EditorState) => ({ from: 0, to: s.doc.child(0).nodeSize })

  it('a node selection on the question (Delete/Backspace at its edge) snaps back to where the caret was', () => {
    const s0 = stateWithTemplate()
    const caret = answerPos(s0)
    const s = apply(s0, s0.tr.setSelection(TextSelection.create(s0.doc, caret)))
    const next = apply(s, s.tr.setSelection(NodeSelection.create(s.doc, 0)))
    expect(next.selection).not.toBeInstanceOf(NodeSelection)
    expect(next.selection.from).toBe(caret)
  })

  it('a caret walked INTO question 1 from below (Ctrl+Home) lands at the start of answer 1', () => {
    const s0 = stateWithTemplate()
    const s = apply(s0, s0.tr.setSelection(TextSelection.create(s0.doc, answerPos(s0) + 0)))
    const next = apply(s, s.tr.setSelection(TextSelection.create(s.doc, 2)))
    const r = q1(next)
    expect(next.selection.from >= r.from && next.selection.to <= r.to).toBe(false)
    expect(next.selection.from).toBe(answerPos(next))
  })

  it('a caret moving DOWN into question 2 continues to the answer below it', () => {
    const s0 = stateWithTemplate()
    // positions: q1, p, p, q2, p, p
    let q2From = 0
    s0.doc.forEach((n, off) => { if (n.type.name === 'blockquote' && off > 0 && q2From === 0) q2From = off })
    const s = apply(s0, s0.tr.setSelection(TextSelection.create(s0.doc, answerPos(s0))))
    const next = apply(s, s.tr.setSelection(TextSelection.create(s.doc, q2From + 2)))
    const q2To = q2From + next.doc.nodeAt(q2From)!.nodeSize
    expect(next.selection.from).toBe(q2To + 1)
  })

  it('a caret moving UP into question 2 lands at the end of the answer above it', () => {
    const s0 = stateWithTemplate()
    let q2From = 0
    s0.doc.forEach((n, off) => { if (n.type.name === 'blockquote' && off > 0 && q2From === 0) q2From = off })
    const q2To = q2From + s0.doc.nodeAt(q2From)!.nodeSize
    const s = apply(s0, s0.tr.setSelection(TextSelection.create(s0.doc, q2To + 1)))
    const next = apply(s, s.tr.setSelection(TextSelection.create(s.doc, q2From + 2)))
    expect(next.selection.from).toBeLessThan(q2From)
  })

  it('leaves ordinary selections alone (typing position unchanged, select-all still possible)', () => {
    const s0 = stateWithTemplate()
    const s = apply(s0, s0.tr.setSelection(TextSelection.create(s0.doc, answerPos(s0))))
    expect(s.selection.from).toBe(answerPos(s0))
    const all = apply(s, s.tr.setSelection(TextSelection.create(s.doc, 1, s.doc.content.size - 1)))
    expect(all.selection.from).toBe(1)
  })
})

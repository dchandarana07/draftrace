/**
 * Quiz-only guard: the seeded question blocks are the professor's template and
 * must never change — students were able to edit and delete the question text
 * during the 2026-08-30 trial.
 *
 * The template's question texts are passed in explicitly (`questionTexts`), so
 * the extension can tell "the professor's question" from "a blockquote the
 * student happened to paste in". Two layers:
 *  - `filterTransaction` REJECTS any transaction after which the original
 *    question texts are no longer all present, in order, unedited (editing a
 *    question, deleting one, backspacing an answer into the question above,
 *    select-all + delete). NOTE: TipTap still EMITS a `transaction` event
 *    for a rejected transaction — the recorder must (and does) check that the
 *    document actually changed (see src/lib/transactionApplied.ts) or the
 *    vetoed steps end up in the server replay anyway.
 *  - node decorations render exactly those question blocks
 *    `contenteditable=false`, so the caret cannot enter them. The filter above
 *    stays the actual guarantee (drag-drop and collapsed deletes can get past
 *    contenteditable alone).
 *
 * A student's OWN pasted blockquote is deliberately left alone: editable, and
 * never a reason to reject. Rejecting it would silently swallow the paste —
 * and a rejected transaction is (correctly) not recorded, so the instructor's
 * record would show no paste at all. Losing paste evidence is worse than an
 * extra quote block on the page.
 */
import { Extension } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { NodeSelection, Plugin, PluginKey, Selection } from '@tiptap/pm/state'
import type { EditorState, Transaction } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { EditorView } from '@tiptap/pm/view'

export type LockedTemplateOptions = {
  /** The exact text of each template question, in document order. */
  questionTexts: string[]
}

function topLevelQuoteTexts(doc: PMNode): string[] {
  const out: string[] = []
  doc.forEach((node) => {
    if (node.type.name === 'blockquote') out.push(node.textContent)
  })
  return out
}

/** True when every original question survives, in order and unedited. */
function templateIntact(doc: PMNode, questions: string[]): boolean {
  const present = topLevelQuoteTexts(doc)
  if (present.length < questions.length) return false
  let i = 0
  for (const text of present) {
    if (i < questions.length && text === questions[i]) i++
  }
  return i === questions.length
}

/** Lock exactly the blocks that ARE the template — matched in order, so a
 *  student's pasted quote (even one that duplicates a question's words) never
 *  freezes their own writing. */
export function templateDecorations(doc: PMNode, questions: string[]): DecorationSet {
  const decos: Decoration[] = []
  let i = 0
  /** The first block of the current question's answer space, while that
   *  whole space is still empty (null once anything is written in it). */
  let answer: { from: number; to: number; n: number } | null = null
  let answerEmpty = false
  const closeAnswer = () => {
    // A quiet marker in the empty answer space under each question, so a
    // student sees where an answer goes (clicking the blank page below
    // otherwise lands after the last question). A decoration only: nothing
    // is added to the document or the recording.
    if (answer && answerEmpty) {
      decos.push(Decoration.node(answer.from, answer.to, {
        class: 'quiz-answer-empty',
        'data-answer-hint': `Your answer to question ${answer.n}`,
      }))
    }
    answer = null
  }
  let after = 0
  doc.forEach((node, offset) => {
    if (i < questions.length && node.type.name === 'blockquote' && node.textContent === questions[i]) {
      closeAnswer()
      i++
      after = i
      decos.push(
        Decoration.node(offset, offset + node.nodeSize, {
          contenteditable: 'false',
          class: 'quiz-question-locked',
        }),
      )
      return
    }
    if (after > 0 && answer === null && node.type.name === 'paragraph') {
      answer = { from: offset, to: offset + node.nodeSize, n: after }
      answerEmpty = true
      after = 0
    } else after = 0
    // Anything but an empty paragraph (text, an image, a list) is an answer.
    if (answer && !(node.type.name === 'paragraph' && node.content.size === 0)) answerEmpty = false
  })
  closeAnswer()
  return DecorationSet.create(doc, decos)
}

/** Document ranges of the template blocks (same matching as the decorations). */
function lockedRanges(doc: PMNode, questions: string[]): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = []
  let i = 0
  doc.forEach((node, offset) => {
    if (i < questions.length && node.type.name === 'blockquote' && node.textContent === questions[i]) {
      i++
      out.push({ from: offset, to: offset + node.nodeSize })
    }
  })
  return out
}

const inside = (sel: { from: number; to: number }, ranges: Array<{ from: number; to: number }>) =>
  ranges.find((r) => sel.from >= r.from && sel.to <= r.to) ?? null

/**
 * Keep the caret OUT of the locked blocks. `contenteditable=false` stops the
 * mouse from placing a caret inside a question, but not the keyboard:
 *  - Delete at the end of the line before a question (ProseMirror's
 *    joinForward → selectNodeForward) node-selects the question;
 *  - Ctrl+Home / arrow keys can land a text caret inside it.
 * From either state every further key is swallowed (each edit would break the
 * template and is filtered) — the student's keyboard "stops working" until
 * they click with the mouse (found 2026-09-01 in real Chrome). This
 * appendTransaction moves the selection to the nearest editable spot: a node
 * selection goes back to where the caret was (Delete on the question does
 * nothing, as expected); a caret that walked in continues in the direction it
 * was travelling (Ctrl+Home lands at the start of the first answer). Selection-
 * only transactions are not recorded, so the replay is unaffected.
 */
function escapeLocked(trs: readonly Transaction[], oldState: EditorState, newState: EditorState, questions: string[]): Transaction | null {
  if (!trs.some((t) => t.selectionSet || t.docChanged)) return null
  const ranges = lockedRanges(newState.doc, questions)
  if (ranges.length === 0) return null
  const sel = newState.selection
  const hit = inside(sel, ranges)
  if (!hit) return null
  const ok = (s: Selection | null) => s && !inside(s, ranges) && !(s.from === sel.from && s.to === sel.to) ? s : null
  let target: Selection | null = null
  if (sel instanceof NodeSelection) {
    // Back to where the caret was, mapped through whatever the transactions did.
    let prev: Selection = oldState.selection
    for (const t of trs) prev = prev.map(t.doc, t.mapping)
    target = ok(prev)
  }
  if (!target) {
    const forward = sel.from >= oldState.selection.from
    const after = () => ok(Selection.near(newState.doc.resolve(hit.to), 1))
    const before = () => ok(Selection.near(newState.doc.resolve(hit.from), -1))
    target = forward ? after() ?? before() : before() ?? after()
  }
  return target ? newState.tr.setSelection(target) : null
}

/**
 * A selection that SPANS a locked block (Ctrl+A, shift-select across a
 * question) makes every edit vetoable — and a vetoed edit leaves the
 * selection exactly where it was, so the next key is vetoed too: the editor
 * looks frozen. Before an edit key or a paste, collapse such a selection to
 * the nearest editable caret so the keystroke has somewhere to go.
 */
function collapseSpanning(view: EditorView, questions: string[]): boolean {
  const { doc, selection: sel } = view.state
  if (sel.empty) return false
  const ranges = lockedRanges(doc, questions)
  if (!ranges.some((r) => r.from < sel.to && r.to > sel.from)) return false
  const cands = [Selection.near(doc.resolve(sel.to), 1), Selection.near(doc.resolve(sel.from), -1)]
  const target = cands.find((c) => !inside(c, ranges))
  if (!target) return false
  view.dispatch(view.state.tr.setSelection(target))
  return true
}

export const LockedTemplate = Extension.create<LockedTemplateOptions>({
  name: 'lockedTemplate',

  addOptions() {
    return { questionTexts: [] }
  },

  addProseMirrorPlugins() {
    const questions = this.options.questionTexts
    if (questions.length === 0) return [] // untemplated quiz: nothing to lock
    return [
      new Plugin({
        key: new PluginKey('lockedTemplate'),
        filterTransaction(tr, state) {
          if (!tr.docChanged) return true
          // Only guard once the template is actually in the document: the
          // resume/takeover `setContent` replaces an empty doc wholesale and
          // must pass through.
          if (!templateIntact(state.doc, questions)) return true
          return templateIntact(tr.doc, questions)
        },
        appendTransaction(trs, oldState, newState) {
          return escapeLocked(trs, oldState, newState, questions)
        },
        props: {
          decorations(state) {
            return templateDecorations(state.doc, questions)
          },
          // A mouse click ON a question leaves the browser's caret inside the
          // non-editable block (ProseMirror does not re-sync the DOM selection
          // while the mouse is down), and typing then does nothing until the
          // student clicks elsewhere. Park the caret in the answer below.
          handleClick(view, pos) {
            const ranges = lockedRanges(view.state.doc, questions)
            const hit = ranges.find((r) => pos >= r.from && pos <= r.to)
            if (!hit) return false
            const target = Selection.near(view.state.doc.resolve(hit.to), 1)
            if (inside(target, ranges)) return false
            view.dispatch(view.state.tr.setSelection(target))
            view.focus()
            return true
          },
          handleKeyDown(view, event) {
            if (event.ctrlKey || event.metaKey || event.altKey) return false
            const deleting = event.key === 'Backspace' || event.key === 'Delete'
            const editing = deleting || event.key === 'Enter' || event.key.length === 1
            if (!editing) return false
            const collapsed = collapseSpanning(view, questions)
            // "Select all, Delete" cannot delete the questions; do nothing
            // visible rather than eat one character at the new caret.
            return collapsed && deleting
          },
          handlePaste(view) {
            collapseSpanning(view, questions)
            return false // ProseMirror pastes at the (now collapsed) caret
          },
        },
      }),
    ]
  },
})

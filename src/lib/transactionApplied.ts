import type { EditorState, Transaction } from '@tiptap/pm/state'

/**
 * Did this transaction actually change the editor's document?
 *
 * TipTap emits `transaction` for EVERY dispatched transaction — including one
 * a plugin's `filterTransaction` rejected. For a rejected transaction
 * `tr.docChanged` is still true (it describes the change it *wanted* to make)
 * while the editor's state is untouched. A recorder that trusts `docChanged`
 * alone therefore logs keystrokes and pastes the student never saw land — in
 * the quiz, every Backspace or paste inside a locked question block (found by
 * the 2026-09-01 real-browser bell rehearsal: 5/45 replays diverged from the
 * submission this way).
 *
 * `EditorState.applyTransaction` returns the SAME state object when the
 * transaction is filtered, so after dispatch the document is still the very
 * object the transaction started from (`tr.before`). Identity, not equality:
 * an applied doc-changing transaction always produces a new node.
 */
export function transactionApplied(stateAfterDispatch: EditorState, tr: Transaction): boolean {
  return stateAfterDispatch.doc !== tr.before
}

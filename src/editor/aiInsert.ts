/**
 * Putting Ask AI text into the document.
 *
 * Decision (polish batch 2): the "Insert" button is offered only for SHORT
 * answers — a definition, a suggested term, a sentence the student wants to
 * keep as a note — up to AI_INSERT_MAX_WORDS words. The assistant is a coach
 * (server/routes/chat.ts: it gives feedback, never writes the assignment), so
 * a long answer is advice about the draft, and one click that drops that
 * whole block into the essay invites treating feedback as text to submit.
 * Nothing is hidden or made harder to trace by this: a student who copies
 * part of any answer and pastes it still gets it recorded as AI text
 * (src/lib/aiSourceRegistry.ts matches pasted text against the whole
 * transcript), exactly like an insert.
 *
 * Every insert carries the `aiInsert` meta set to EXACTLY the inserted
 * string: the recorder classifies the transaction as 'ai' from it and takes
 * the inserted length from it (src/hooks/useSessionRecorder.ts). Inserting a
 * part of an answer must therefore pass that part, never the whole answer.
 */
import type { EditorState, Transaction } from '@tiptap/pm/state'
import { countWords } from '../lib/categories'

export const AI_INSERT_MAX_WORDS = 50

/** Whether this answer can be inserted with one click. */
export function canInsertAiAnswer(text: string): boolean {
  return text.trim().length > 0 && countWords(text) <= AI_INSERT_MAX_WORDS
}

/** The transaction the Insert button dispatches: replace the selection with
 *  the answer, tagged as an AI insert. */
export function aiInsertTransaction(state: EditorState, text: string): Transaction {
  const { from, to } = state.selection
  const tr = state.tr.insertText(text, from, to)
  tr.setMeta('aiInsert', text)
  return tr
}

/**
 * A name a student typed on a quiz or coding link, compared with the name an
 * identity already has (routes/quiz.ts, routes/code.ts /start).
 *
 * The pages collapse what was typed (trim, every run of whitespace to one
 * space; src/pages/Quiz.tsx) and prefill the stored name, but a stored name
 * can carry spacing the page never sends: Canvas gives "Mary  Ann Smith"
 * with two spaces as it is. Compared raw, that student "typed a different
 * name" and was handed a new identity. Both sides are therefore compared in
 * one form:
 *   - control characters become spaces, then whitespace is trimmed and each
 *     run of it (any Unicode space) is one space, as the pages send it;
 *   - Unicode NFC: the same letters encoded two ways (é as one code point or
 *     as e plus an accent, as some keyboards and systems produce) are the
 *     same name. Only canonical equivalence, never NFKC: compatibility forms
 *     (fullwidth letters, ligatures) look different on screen;
 *   - case is kept. A different case is a visible change someone made on
 *     purpose, and on a shared computer treating two names as one would join
 *     one student's work to another's, while treating one as two is
 *     recoverable (the roster lists same-name attempts; lib/sameName.ts).
 * Not for display or the roster's same-name hint, which fold more.
 */
import { storableText } from './requestValidation'

/** The form a typed or stored name is compared (and a typed one stored) in. */
export function nameForm(name: string | null | undefined): string {
  // eslint-disable-next-line no-control-regex
  return storableText(String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ')).normalize('NFC').trim().replace(/\s+/g, ' ')
}

/** Whether a typed name is the name this identity already has. */
export function sameTypedName(typed: string | null | undefined, stored: string | null | undefined): boolean {
  return nameForm(typed) === nameForm(stored)
}

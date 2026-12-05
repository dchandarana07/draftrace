/**
 * Same typed name, different quiz-link identities, one quiz.
 *
 * A quiz link has no accounts: the browser's cookie IS the identity, and the
 * clock starts when that identity starts. "Not me", a cleared cookie, another
 * browser or a private window mints a new identity, and the new identity gets
 * a new attempt with the full time limit. The server cannot tell that apart
 * from two students who share a name, or from a student whose laptop died
 * and who honestly started again on a classmate's. So it never blocks or
 * shortens anything (an honest student must never lose time); it tells the
 * instructor, on the roster, that more than one identity used this name, with
 * the start times, and leaves the judgement to a person.
 *
 * Only quiz-link identities (handle `quiz-…`) are compared. LMS and sign-in
 * accounts are verified people and cannot mint a second identity, so two of
 * them with one name really are namesakes. Matching is exact after
 * normalization (Unicode compatibility form, case, optional diacritics,
 * punctuation, spacing), never fuzzy: "Ana Lima" and "Ana  lima." match,
 * "Ana Lima" and "Ana Limas" do not.
 */

export type SameNameInfo = {
  /** Other quiz-link identities in this quiz that typed the same name. */
  others: number
  /** Start times of those identities' attempts (ISO), earliest first. */
  otherStartedAt: string[]
}

const UNNAMED = new Set(['', 'guest writer'])

/** Scripts whose combining marks are optional diacritics people often leave
 *  out when typing a name (José / Jose, Γιώργος / Γιωργος, Arabic harakat,
 *  Hebrew niqqud). Most combining marks are Script=Inherited, so the test is
 *  on the base letter a mark sits on. Every other script keeps its marks: in
 *  Devanagari, Bengali, Tamil, Thai and the like the vowel signs are marks,
 *  and in Japanese the dakuten is (ガ / カ), so removing them merged different
 *  names (राम and रम both became रम). Cyrillic keeps them too: й is a letter
 *  of its own, not и with an accent. */
const FOLDS_MARKS = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Arabic}\p{Script=Hebrew}]/u
const MARK = /\p{M}/u
/** A mark is only ever kept on a letter. One on a symbol, digit, space or
 *  nothing (❤️'s variation selector, #️⃣'s keycap, a stray accent) is not part
 *  of a name: keeping it paired two different emoji-only names. */
const LETTER = /\p{L}/u
/** Marks that only pick a glyph, on any base: emoji and standardized
 *  variation selectors, ideographic variation selectors (葛󠄀 is 葛), and the
 *  combining grapheme joiner. */
const IGNORABLE_MARK = /[͏︀-️\u{E0100}-\u{E01EF}]/u
/** Zero-width non-joiner and joiner only choose how letters are drawn
 *  (Bengali র‍্যা / র্যা, Persian می‌خواهم / میخواهم): dropped, and a mark
 *  after one still belongs to the letter before it. */
const JOINER = /[‌‍]/u

/** Full case fold, locale-independent: compatibility forms first (ℌ is H,
 *  ϲ is ς), then upper-then-lower, then the two folds that round trip
 *  misses (ẞ lowers to ß; final ς). */
function caseFold(s: string): string {
  return s.normalize('NFKC').toUpperCase().toLowerCase().replace(/ß/g, 'ss').replace(/ς/g, 'σ')
}

export function normalizeTypedName(name: string): string {
  // Case first, so a case change can't reintroduce a mark after the fold below.
  let out = ''
  let base = ''
  for (const ch of caseFold(name).normalize('NFKD')) {
    if (JOINER.test(ch)) continue
    if (!MARK.test(ch)) { base = LETTER.test(ch) ? ch : ''; out += ch; continue }
    if (IGNORABLE_MARK.test(ch) || !base) continue
    if (!FOLDS_MARKS.test(base)) out += ch
  }
  return out
    .normalize('NFKC')
    // A kept mark is part of its letter, never a word break.
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim()
}

type Row = { userId: string; userHandle: string; userName: string; startedAt: Date | string }

/**
 * Per user id, the other quiz-link identities in `rows` that typed the same
 * name. `rows` are one quiz's attempts (any number per identity). Users with
 * no namesake are absent from the map.
 */
export function sameNameIdentities(rows: Row[]): Map<string, SameNameInfo> {
  // name → identity → its earliest attempt start
  const byName = new Map<string, Map<string, number>>()
  for (const r of rows) {
    if (!r.userHandle.startsWith('quiz-')) continue
    const key = normalizeTypedName(r.userName)
    if (UNNAMED.has(key)) continue
    const ids = byName.get(key) ?? new Map<string, number>()
    const t = new Date(r.startedAt).getTime()
    ids.set(r.userId, Math.min(ids.get(r.userId) ?? Infinity, t))
    byName.set(key, ids)
  }
  const out = new Map<string, SameNameInfo>()
  for (const ids of byName.values()) {
    if (ids.size < 2) continue
    for (const id of ids.keys()) {
      const otherStartedAt = [...ids.entries()]
        .filter(([other]) => other !== id)
        .map(([, t]) => t)
        .sort((a, b) => a - b)
        .map((t) => new Date(t).toISOString())
      out.set(id, { others: otherStartedAt.length, otherStartedAt })
    }
  }
  return out
}

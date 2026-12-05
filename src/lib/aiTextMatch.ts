/**
 * The one text-matching rule for "did this text come from an Ask AI answer?".
 *
 * Two places ask that question and they must agree:
 *  - the student's recorder (aiSourceRegistry) decides whether a manual paste
 *    is Internal AI rather than an external paste;
 *  - the instructor report (interactionAlign) links each Ask AI insert to the
 *    saved answer it came from.
 *
 * If the report were stricter than the recorder, an honest insert the
 * recorder tagged as Ask AI would show up as "not matched". So the report
 * uses this exact rule and then, only to tolerate formatting lost in a paste,
 * a looser punctuation-blind fallback — never anything stricter.
 *
 * Pure: no DOM, no fetch. The server may import it.
 */

/** Shorter fragments are too common to attribute by containment. */
export const AI_MATCH_MIN_CHARS = 20

/** Whitespace-collapsed, trimmed, lower-cased. The recorder's rule. */
export function normalizeAiText(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase()
}

/** Letters and digits only, single-spaced: what survives a paste that turned
 *  markdown bullets, smart quotes or line breaks into something else. */
export function looseAiText(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}

/**
 * The recorder's rule: the (normalized) pasted text is at least
 * AI_MATCH_MIN_CHARS long and appears inside the (normalized) answer.
 */
export function containedInAnswer(pastedNorm: string, answerNorm: string): boolean {
  return pastedNorm.length >= AI_MATCH_MIN_CHARS && answerNorm.includes(pastedNorm)
}

// ── Echoes of the student's own question ────────────────────────────────────
//
// The assistant can be asked to repeat text back ("repeat this paragraph
// exactly: …"), and it often quotes the student's own sentence when it gives
// feedback. Only the instructor report (interactionAlign) asks echoOfQuestion,
// to note that an Ask AI insert's text also appears in the student's own
// earlier question. It is a note only: the recorder (aiSourceRegistry) does
// not use it, so the insert keeps its Ask AI category and an honest student
// who copies an answer quoting their own words is never recorded as an
// outside paste. Only questions asked BEFORE the answer are compared, and the
// report drops the note when earlier answers held the text before the
// student's questions did (a question that quotes answers must never turn
// their text into the student's). The note can rest on part of the text (one
// long verbatim run), so it says how much (QuestionEcho.share).
//
// Limits, stated plainly: the rule compares exact runs of letters and digits.
// An echo the assistant rewords, or cuts into pieces shorter than
// ECHO_WINDOW_CHARS, is not caught, and neither is a short echo (at most
// ECHO_RUN_WORDS words) padded out with a longer answer.

/** Runs shorter than this are not counted: common phrases ("the industrial
 *  revolution") are shared by questions and answers all the time. */
export const ECHO_WINDOW_CHARS = 2 * AI_MATCH_MIN_CHARS
/** A verbatim run from a question longer than this many words is an echo
 *  however much else the text holds: the Coach prompt quotes at most 15 words
 *  of the student's own text, so a longer run is repetition, not a quote. */
export const ECHO_RUN_WORDS = 20

export type QuestionEcho = {
  /** Index (into the questions passed in) that supplied the most text. */
  index: number
  /** Share of the text's letters and digits found verbatim in those questions, 0..1. */
  share: number
}

/** The inserted text, prepared once for comparing with many turns. */
export type EchoProbe = {
  /** looseAiText of the text. */
  t: string
  /** Hash of every ECHO_WINDOW_CHARS window of `t` (windowHashes) -> the
   *  distinct windows with that hash and their start positions. Null when `t`
   *  is shorter than a window: only the whole-text rule applies. */
  windows: Map<number, Array<{ w: string; at: number[] }>> | null
  /** nonSpace[i] = characters other than spaces in t[0, i). */
  nonSpace: Int32Array
}

// A polynomial rolling hash of ECHO_WINDOW_CHARS windows, modulo 2^32 (32-bit
// integer arithmetic, so it stays fast). Equal windows have equal hashes; a
// collision only costs a string comparison.
const HASH_BASE = 0x01000193
const HASH_TOP = (() => {
  let p = 1
  for (let i = 1; i < 2 * AI_MATCH_MIN_CHARS; i++) p = Math.imul(p, HASH_BASE)
  return p
})()
/** Call fn(hash, start) for every ECHO_WINDOW_CHARS window of `s`, in order. */
export function windowHashes(s: string, fn: (h: number, start: number) => void): void {
  const W = ECHO_WINDOW_CHARS
  if (s.length < W) return
  let h = 0
  for (let i = 0; i < s.length; i++) {
    if (i >= W) h = (h - Math.imul(s.charCodeAt(i - W), HASH_TOP)) | 0
    h = (Math.imul(h, HASH_BASE) + s.charCodeAt(i)) | 0
    if (i >= W - 1) fn(h, i - W + 1)
  }
}

/** Prepare `text` for echoHits / EchoAccumulator. Null when too short to compare. */
export function echoProbe(text: string): EchoProbe | null {
  const t = looseAiText(text)
  if (t.length < AI_MATCH_MIN_CHARS) return null
  const nonSpace = new Int32Array(t.length + 1)
  for (let i = 0; i < t.length; i++) nonSpace[i + 1] = nonSpace[i] + (t.charCodeAt(i) === 32 ? 0 : 1)
  const W = ECHO_WINDOW_CHARS
  if (t.length < W) return { t, windows: null, nonSpace }
  const windows = new Map<number, Array<{ w: string; at: number[] }>>()
  windowHashes(t, (h, i) => {
    const w = t.slice(i, i + W)
    const list = windows.get(h)
    const same = list?.find((x) => x.w === w)
    if (same) same.at.push(i)
    else if (list) list.push({ w, at: [i] })
    else windows.set(h, [{ w, at: [i] }])
  })
  return { t, windows, nonSpace }
}

/** One question's verbatim overlap with a probe: `whole` when it holds the
 *  whole text; otherwise `hit` lists, ascending, the text positions whose
 *  window it holds (null: none). `q` is the question's looseAiText. */
export type EchoHits = { q: string; whole: boolean; hit: number[] | null }

export function echoHits(p: EchoProbe, q: string): EchoHits {
  if (q.includes(p.t)) return { q, whole: true, hit: null }
  const windows = p.windows
  if (!windows || q.length < ECHO_WINDOW_CHARS) return { q, whole: false, hit: null }
  let hit: number[] | null = null
  windowHashes(q, (h, k) => {
    const list = windows.get(h)
    if (!list) return
    for (const x of list) if (q.startsWith(x.w, k)) (hit ??= []).push(...x.at)
  })
  if (!hit) return { q, whole: false, hit: null }
  const sorted = (hit as number[]).sort((a, b) => a - b)
  return { q, whole: false, hit: sorted.filter((v, i) => i === 0 || v !== sorted[i - 1]) }
}

/**
 * echoOfQuestion over questions added one at a time (echoHits each): after
 * any add, result() is what echoOfQuestion would say about the questions
 * added so far. Each add costs only that question's overlap, so a caller can
 * ask after every turn of a long transcript.
 */
export class EchoAccumulator {
  private readonly covered: Uint8Array
  private found = 0
  private count = 0
  private whole = -1
  private best = -1
  private bestChars = 0
  private longestRun = 0
  constructor(private readonly p: EchoProbe) {
    this.covered = new Uint8Array(p.windows ? p.t.length : 0)
  }
  add(h: EchoHits): void {
    const qi = this.count++
    if (h.whole && this.whole < 0) this.whole = qi
    const hit = h.hit
    if (!hit || !this.p.windows) return
    const { t, nonSpace } = this.p
    const W = ECHO_WINDOW_CHARS
    let n = 0 // this question's own coverage (letters and digits)
    let end = 0 // this question's coverage reaches t[0, end)
    let runStart = -1
    for (let j = 0; j <= hit.length; j++) {
      const i = j < hit.length ? hit[j] : -1
      if (i >= 0) {
        const from = Math.max(i, end)
        const to = i + W
        if (to > from) {
          n += nonSpace[to] - nonSpace[from]
          for (let c = from; c < to; c++) {
            if (this.covered[c]) continue
            this.covered[c] = 1
            if (t.charCodeAt(c) !== 32) this.found++
          }
          end = to
        }
      }
      // Adjacent window hits usually make one verbatim run; check it is one.
      if (runStart >= 0 && (i < 0 || i !== hit[j - 1] + 1)) {
        const run = t.slice(runStart, hit[j - 1] + W)
        if (h.q.includes(run)) this.longestRun = Math.max(this.longestRun, run.trim().split(' ').length)
        runStart = -1
      }
      if (i >= 0 && runStart < 0) runStart = i
    }
    if (n > this.bestChars) { this.bestChars = n; this.best = qi }
  }
  result(): QuestionEcho | null {
    if (this.whole >= 0) return { index: this.whole, share: 1 }
    if (!this.p.windows || this.best < 0) return null
    const letters = this.p.nonSpace[this.p.t.length]
    const share = letters ? this.found / letters : 0
    return share >= 0.5 || this.longestRun > ECHO_RUN_WORDS ? { index: this.best, share } : null
  }
}

/** echoOfQuestion over questions already compared with echoHits. */
export function echoFromHits(p: EchoProbe, questions: readonly EchoHits[]): QuestionEcho | null {
  const acc = new EchoAccumulator(p)
  for (const h of questions) acc.add(h)
  return acc.result()
}

/**
 * Is `text` mostly a repeat of the student's own earlier question(s)?
 * Yes when, compared punctuation-blind (looseAiText):
 *  - the whole text appears inside one question; or
 *  - at least half of it is covered by verbatim runs of ECHO_WINDOW_CHARS or
 *    more taken from the questions; or
 *  - it holds one verbatim run of more than ECHO_RUN_WORDS words from a
 *    question (so padding an echo with commentary does not hide it). The
 *    share returned can then be small: say how much (QuestionEcho.share)
 *    rather than "the text appears".
 * Returns null when it is not an echo. Comparing one text with many turns:
 * prepare it once (echoProbe) and use echoHits with an EchoAccumulator.
 */
export function echoOfQuestion(text: string, questions: readonly string[]): QuestionEcho | null {
  const p = echoProbe(text)
  if (!p || questions.length === 0) return null
  return echoFromHits(p, questions.map((q) => echoHits(p, looseAiText(q))))
}

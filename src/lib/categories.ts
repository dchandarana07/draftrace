/**
 * The DraftTrace content taxonomy — the single source of truth.
 *
 * Every character belongs to exactly one category by HOW IT ENTERED the tool:
 *   typed                  hand-typed by the student                  → blue
 *   internal_ai            inserted from the in-app Ask AI assistant  → yellow
 *   external_attributed    pasted from outside, source attached      → orange
 *   external_unattributed  pasted from outside, no source            → red
 *   residual               honestly unclassifiable (pre-log text,
 *                          unmatched undo/redo)                      → gray
 *
 * Severity ladder: yellow < orange < red. Internal AI is sanctioned behavior
 * (its "attribution" is the logged chat transcript), so it is never red.
 * The residual is NOT a fifth category — it's the honesty bucket that keeps
 * totals summing to 100% without laundering unknown text into "typed".
 */
import type { OriginType, ProvenanceSpan, DeletionRun } from './provenance'
import type { Source } from './api'

export type Category =
  | 'typed'
  | 'internal_ai'
  | 'external_attributed'
  | 'external_unattributed'
  | 'residual'

export const CATEGORY_ORDER: Category[] = [
  'typed',
  'internal_ai',
  'external_attributed',
  'external_unattributed',
  'residual',
]

export const CATEGORY_META: Record<
  Category,
  { label: string; short: string; color: string; bg: string; cls: string }
> = {
  typed: {
    label: 'Typed',
    short: 'Typed',
    color: '#2563eb',
    bg: 'rgba(37, 99, 235, 0.13)',
    cls: 'cat-typed',
  },
  internal_ai: {
    label: 'Ask AI (built-in)',
    short: 'Ask AI',
    color: '#ca8a04',
    bg: 'rgba(234, 179, 8, 0.22)',
    cls: 'cat-ai',
  },
  // Naming is product copy, not jargon ("the best product needs no manual"):
  // both paste categories read as one family — Pasted, with/without a source.
  external_attributed: {
    label: 'Pasted · source cited',
    short: 'Cited paste',
    color: '#ea580c',
    bg: 'rgba(234, 88, 12, 0.18)',
    cls: 'cat-ext-att',
  },
  external_unattributed: {
    label: 'Pasted · no source',
    short: 'Uncited paste',
    color: '#dc2626',
    bg: 'rgba(220, 38, 38, 0.16)',
    cls: 'cat-ext-unatt',
  },
  residual: {
    label: 'Earlier session / unknown',
    short: 'Unknown',
    color: '#6b7280',
    bg: 'rgba(107, 114, 128, 0.14)',
    cls: 'cat-residual',
  },
}

/** Tolerant source↔paste join window (clock skew between capture paths). */
export const SOURCE_JOIN_MS = 100

/** Is there a student-attached Source for an insertion at this timestamp? */
export function isAttributed(ts: number, sources: Source[]): boolean {
  return sources.some((s) => s.pasteTs != null && Math.abs(s.pasteTs - ts) < SOURCE_JOIN_MS)
}

/**
 * Origin (+ attribution context) → category.
 * `drop` is semantically a paste (drag is just the transport), so it joins
 * the external split. `history` only reaches here when the transplant engine
 * could NOT recover the re-inserted text's original metadata — claiming it as
 * typed would whitewash, so it falls to the residual.
 */
export function categorize(origin: OriginType, ts: number, sources: Source[]): Category {
  switch (origin) {
    case 'typed':
      return 'typed'
    case 'ai':
      return 'internal_ai'
    case 'paste':
    case 'drop':
      return isAttributed(ts, sources) ? 'external_attributed' : 'external_unattributed'
    case 'history':
    case 'prior':
    case 'unknown':
    default:
      return 'residual'
  }
}

export function categorizeSpan(span: ProvenanceSpan, sources: Source[]): Category {
  return categorize(span.origin, span.firstTs, sources)
}

/**
 * Split paste/drop spans wherever per-character ATTRIBUTION flips.
 *
 * Why: provenance runs split by origin only, so two adjacent pastes — one
 * attributed, one not — merge into a single 'paste' run whose firstTs is the
 * EARLIER paste's timestamp. The whole merged run then categorizes by that
 * one timestamp and the unattributed neighbor silently swallows the
 * attributed paste (caught by the adversarial break test). Attribution is a
 * per-character property of the insertion timestamp, so the split must be
 * per-character too.
 */
export function refineSpans(
  spans: ProvenanceSpan[],
  metas: Array<{ origin: string; ts: number } | null>,
  sources: Source[],
): ProvenanceSpan[] {
  if (sources.length === 0) return spans
  const out: ProvenanceSpan[] = []
  for (const span of spans) {
    if (span.origin !== 'paste' && span.origin !== 'drop') {
      out.push(span)
      continue
    }
    const attrAt = (p: number) => isAttributed(metas[p]?.ts ?? span.firstTs, sources)
    let runStart = span.from
    let runAttr = attrAt(span.from)
    const flush = (from: number, to: number) => {
      if (to <= from) return
      let firstTs = Infinity
      let lastTs = 0
      for (let p = from; p < to; p++) {
        const t = metas[p]?.ts ?? 0
        if (t > 0) {
          if (t < firstTs) firstTs = t
          if (t > lastTs) lastTs = t
        }
      }
      out.push({
        from,
        to,
        origin: span.origin,
        text: span.text.slice(from - span.from, to - span.from),
        firstTs: firstTs === Infinity ? span.firstTs : firstTs,
        lastTs: lastTs || span.lastTs,
      })
    }
    for (let p = span.from + 1; p <= span.to; p++) {
      const attr = p < span.to ? attrAt(p) : null
      if (attr !== runAttr) {
        flush(runStart, p)
        runStart = p
        if (attr !== null) runAttr = attr
      }
    }
  }
  return out
}

export function categorizeDeletion(run: DeletionRun, sources: Source[]): Category {
  return categorize(run.contentOrigin, run.contentTs, sources)
}

/**
 * Chars per category inside a document range (a paragraph) — computed from the
 * refined spans, so it speaks the full five-category language. This replaces
 * the old per-paragraph Keys-vs-Paste% heuristic, which had a blind spot the
 * break test exposed: AI-inserted text was neither "keys" nor "paste", so a
 * wholly machine-inserted paragraph read as innocent typing (signal 0).
 */
export function categoryCompositionFor(
  range: { from: number; to: number },
  refinedSpans: ProvenanceSpan[],
  sources: Source[],
): Record<Category, number> {
  const out = {} as Record<Category, number>
  for (const c of CATEGORY_ORDER) out[c] = 0
  for (const span of refinedSpans) {
    const overlap = Math.min(span.to, range.to) - Math.max(span.from, range.from)
    if (overlap <= 0) continue
    out[categorizeSpan(span, sources)] += overlap
  }
  return out
}

/**
 * Per-paragraph signal (0–4), driven ONLY by the unattributed share — the one
 * category that escalates. Internal AI and attributed pastes are sanctioned
 * channels: their presence never raises the signal ("don't punish honesty").
 */
export function paragraphSignal(composition: Record<Category, number>): number {
  const total = CATEGORY_ORDER.reduce((n, c) => n + composition[c], 0)
  if (total === 0) return 0
  const unattr = composition.external_unattributed / total
  if (unattr >= 0.6) return 4
  if (unattr >= 0.3) return 3
  if (unattr >= 0.1) return 2
  if (unattr > 0) return 1
  return 0
}

// ── Word / sentence counting ────────────────────────────────────────────────

export function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length
}

/**
 * Approximate sentence segmentation: split on terminal punctuation runs
 * followed by whitespace/end. Documented as approximate (abbreviations etc.);
 * words are the primary unit, sentences the secondary one.
 */
export function splitSentences(text: string): string[] {
  return text
    .split(/[.!?]+(?:\s+|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

export type CategoryTotals = Record<
  Category,
  { chars: number; words: number; sentences: number }
>

export function emptyCategoryTotals(): CategoryTotals {
  const out = {} as CategoryTotals
  for (const c of CATEGORY_ORDER) out[c] = { chars: 0, words: 0, sentences: 0 }
  return out
}

/**
 * Word + char totals accumulate per span. Sentences are attributed to the
 * category of the span that CONTAINS the sentence's terminal punctuation —
 * robust across span boundaries (no cross-span character alignment needed)
 * and within the documented "approximate" contract for sentence counting.
 */
export function computeCategoryTotals(
  spans: ProvenanceSpan[],
  sources: Source[],
  opts: { excludeTexts?: string[] } = {},
): CategoryTotals {
  const totals = emptyCategoryTotals()
  let fullText = ''
  const charCat: Category[] = []
  // Indices in fullText where a new block (or a hard break / inline node)
  // starts: spans inside one text run are contiguous in document positions,
  // so a position gap between two spans means something other than text sits
  // between them. Used ONLY to tokenize words and sentences — fullText itself
  // stays separator-free because the prompt masking below matches against it.
  const breakAt: number[] = []
  let prevTo: number | null = null
  for (const span of spans) {
    const cat = categorizeSpan(span, sources)
    if (prevTo !== null && span.from !== prevTo && fullText.length > 0) breakAt.push(fullText.length)
    prevTo = span.to
    fullText += span.text
    for (let i = 0; i < span.text.length; i++) charCat.push(cat)
  }
  // Text the tool itself put in the document (a timed quiz's question
  // prompts) is not the student's writing: it has no keystrokes, so it would
  // land in the residual bucket and show up as "33 % from earlier sessions"
  // on every quiz report. Mask each prompt's first occurrence — only where
  // the characters really are residual, so a student who retypes the
  // question in their answer still gets that credited as typed.
  const excluded = new Uint8Array(fullText.length)
  const maskIfResidual = (at: number, len: number): boolean => {
    let residual = 0
    for (let i = at; i < at + len; i++) if (charCat[i] === 'residual') residual++
    if (residual < len * 0.8) return false
    // only the residual characters: anything the student typed inside the
    // question line stays theirs
    for (let i = at; i < at + len; i++) if (charCat[i] === 'residual') excluded[i] = 1
    return true
  }
  for (const t of opts.excludeTexts ?? []) {
    if (!t) continue
    let from = 0, done = false
    while (!done && from <= fullText.length) {
      const at = fullText.indexOf(t, from)
      if (at < 0) break
      done = maskIfResidual(at, t.length)
      from = at + 1
    }
    if (done) continue
    // The student edited the question line (a typo fixed, a word deleted):
    // the exact string is gone. Anchor on its start ("Question 3. " + the
    // first characters) and mask the contiguous residual run from there, up
    // to the prompt's length — residual text has no keystrokes, so it can
    // only be the template.
    const head = t.slice(0, Math.min(t.length, 24))
    const at = head.length >= 12 ? fullText.indexOf(head) : -1
    if (at >= 0) {
      let end = at
      while (end < fullText.length && end - at < t.length * 1.2 && charCat[end] === 'residual') end++
      if (end - at >= head.length) excluded.fill(1, at, end)
    }
  }
  for (let i = 0; i < charCat.length; i++) if (!excluded[i]) totals[charCat[i]].chars += 1
  // Words: count over the document text ONCE, attributing each word to the
  // category of its FIRST character. Counting per-span double-counts any
  // word split across an origin/mark boundary (e.g. "docu"[typed]+"ment"[ai]
  // is one word, not two), which inflated totalWords, the per-category word
  // cards, the server-stored words/cohort, and could push a doc over the
  // 50-word verdict floor. Mirrors the sentence attribution below; the
  // per-category words now sum to countWords(text) minus excluded text.
  //
  // A block boundary ends a word and a sentence. The joined text has no
  // separator there, so without this "here." + "Two" read as one token and
  // five one-sentence paragraphs counted as 16 words / 1 sentence — which
  // could drop an honest, short-paragraph answer under the 50-word floor.
  const segments: Array<[number, number]> = []
  let segStart = 0
  for (const b of breakAt) {
    if (b > segStart) segments.push([segStart, b])
    segStart = b
  }
  if (fullText.length > segStart) segments.push([segStart, fullText.length])
  const wre = /\S+/g
  // Sentences: count terminators ONCE per block, not per span. Counting
  // per-span with a `$` anchor over-counts whenever a span boundary lands right
  // after terminal punctuation that isn't actually a sentence end in the full
  // document (e.g. an origin change after `task."` — the per-span `$` fires a
  // false sentence). Attribute each real terminator to the category of the
  // character it sits on.
  const sre = /[.!?]+(?=\s|$)/g
  for (const [start, end] of segments) {
    const block = fullText.slice(start, end)
    let wm: RegExpExecArray | null
    wre.lastIndex = 0
    while ((wm = wre.exec(block)) !== null) {
      // Attribute the word to its first character that is NOT masked; skip it
      // only if all of it is.
      let k = start + wm.index
      const wordEnd = k + wm[0].length
      while (k < wordEnd && excluded[k]) k++
      if (k >= wordEnd) continue
      const cat = charCat[k] ?? 'residual'
      totals[cat].words += 1
    }
    let m: RegExpExecArray | null
    sre.lastIndex = 0
    while ((m = sre.exec(block)) !== null) {
      const idx = start + m.index + m[0].length - 1
      if (excluded[idx]) continue
      const cat = charCat[idx] ?? 'residual'
      totals[cat].sentences += 1
    }
  }
  return totals
}

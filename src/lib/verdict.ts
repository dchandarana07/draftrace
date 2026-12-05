/**
 * DraftTrace — the 4-category submission VERDICT.
 *
 * An INSTRUCTOR-ONLY, ADVISORY summary of the recorded provenance. It is NOT a
 * detector verdict and NOT a calibrated judgment: it is a fast triage label
 * derived deterministically from the per-character composition the engine
 * already produced, and it ALWAYS points the instructor at the evidence (Type
 * Flow / Time Flow). "The verdict points; the provenance proves."
 *
 * Axis: the verdict scores the INTEGRITY / attribution dimension — how much of
 * the document is *unattributed* external content (uncited paste). It does NOT
 * penalize sanctioned, disclosed AI use or cited pastes (those are legitimate,
 * attributed work — see the separate positive-AI framing). Undisclosed AI that
 * was pasted shows up as uncited paste here; undisclosed AI that was
 * copy-typed is the job of the (separate, low-confidence) type-detection flag.
 *
 * Thresholds are HEURISTIC v1 placeholders, to be calibrated against the
 * ground-truth benchmark. They live in one
 * place so the benchmark + the report read the same function.
 */
import type { InstructorReport } from './instructorReport'
import type { TypeDetection } from './typeDetection'

export type Verdict = 'fully_human' | 'borderline' | 'likely_copied' | 'copied' | 'insufficient'

/** A low-confidence type-detection advisory, hedged and routed to evidence. */
export type AdvisoryChip = {
  kind: 'copy_typing' | 'scripted'
  title: string
  body: string
  evidenceView: 'type_flow' | 'time_flow'
}

export type VerdictResult = {
  verdict: Verdict
  /** Short instructor-facing label. */
  label: string
  /** One-line plain-English rationale, with the driving number. */
  rationale: string
  /** Visual tone for the banner. */
  tone: 'good' | 'watch' | 'concern' | 'neutral'
  /** The category whose evidence best justifies this verdict (for "see evidence"). */
  evidenceCategory: 'external_unattributed' | null
  /** Optional, non-decisive type-detection advisories (never change the verdict). */
  typeAdvisory?: { copyTyping?: AdvisoryChip; scripted?: AdvisoryChip }
}

const COPY_CHIP: AdvisoryChip = {
  kind: 'copy_typing',
  title: 'Review recorded pauses and edits',
  body: 'An experimental process rule flagged this recording. Prepared writing and transcription of personal notes can produce similar patterns, and so can steady assistive input (dwell or switch keyboards) that rarely pauses. This flag cannot establish copying or original composition; inspect Revision detail and Time Flow for the observed edits.',
  evidenceView: 'time_flow',
}
const SCRIPT_CHIP: AdvisoryChip = {
  kind: 'scripted',
  title: 'Typing patterns warrant review',
  // The flag fires on regular timing OR on a repeated pre-space delay, so the
  // chip names the check rather than claiming "unusually regular".
  body: 'Recorded typing timing matched an automation check. Typing scripts can produce this, and so can some assistive input methods such as dwell or switch keyboards and voice tools that enter text as keystrokes. See the Typing automation section for the observed pattern and its limits, then inspect Time Flow. This advisory does not establish bot use or authorship.',
  evidenceView: 'time_flow',
}

/**
 * A composition share (0..1) as the percentage the report prints, without
 * the % sign. Rounding must not hide a category or erase another: a share
 * above 0 that rounds to 0 is "<1", and a share under 1 that rounds to 100
 * (another category is present) is ">99". `rounded` is an integer the
 * caller already settled on; by default Math.round. Every place the report
 * prints a share uses the default, so one share reads the same everywhere.
 */
export function sharePct(share: number, rounded: number = Math.round(share * 100)): string {
  if (share > 0 && rounded < 1) return '<1'
  if (share < 1 && rounded > 99) return '>99'
  return String(rounded)
}

/**
 * The uncited-paste share as printed next to its review band. Rounding can
 * carry a share just below a band's threshold up to the threshold itself
 * (0.496 prints "50%" while the band, which compares the raw share, says it
 * is under 50%); then it reads "just under 50". Otherwise sharePct.
 */
export function bandPct(share: number, policy: Pick<AssignmentPolicy, 'copiedAt' | 'likelyAt' | 'borderlineAt'>): string {
  const rounded = Math.round(share * 100)
  for (const t of [policy.copiedAt, policy.likelyAt, policy.borderlineAt]) {
    if (share < t && rounded >= t * 100) return `just under ${Math.round(t * 100)}`
  }
  return sharePct(share, rounded)
}

/** sharePct in words, for titles and screen readers ("under 1", "over 99"). */
export function sharePctWords(share: number, rounded?: number): string {
  const t = sharePct(share, rounded)
  return t === '<1' ? 'under 1' : t === '>99' ? 'over 99' : t
}

/** Below this many final words there isn't enough recorded process to assess. */
export const VERDICT_MIN_WORDS = 50

/**
 * The one set of review-band names, shared by the report banner, the
 * submissions list and the policy editor. The product's single term for text
 * pasted with no source is "uncited paste" (the Type Flow legend reads
 * "Pasted · no source", which is the same thing spelled out). These are
 * review priorities, not findings, so none of them says "copied".
 */
export const REVIEW_BAND_LABEL: Record<Verdict, string> = {
  copied: 'High uncited paste',
  likely_copied: 'Elevated uncited paste',
  borderline: 'Some uncited paste',
  fully_human: 'Low uncited paste',
  insufficient: 'Too short to assess',
}

/** The band an uncited-paste share falls in under a policy. Character share,
 *  the same number deriveVerdict uses, so the list and the report agree. */
export function reviewBand(uncitedShare: number, policy: AssignmentPolicy): Exclude<Verdict, 'insufficient'> {
  if (uncitedShare >= policy.copiedAt) return 'copied'
  if (uncitedShare >= policy.likelyAt) return 'likely_copied'
  if (uncitedShare >= policy.borderlineAt) return 'borderline'
  return 'fully_human'
}

/**
 * Per-assignment integrity policy: the instructor-configurable knobs the verdict
 * reads. Uncited-paste share thresholds are fractions of the document (by
 * characters). Defaults reproduce the frozen v1 heuristics exactly, so the
 * benchmark and any unconfigured assignment behave identically.
 */
export type AssignmentPolicy = {
  /** flag as 'borderline' at or above this uncited-paste share */
  borderlineAt: number
  /** flag as 'likely_copied' at or above this share — the "flag if uncited > X%" knob */
  likelyAt: number
  /** flag as 'copied' at or above this share */
  copiedAt: number
  /** minimum final words before the verdict will assess at all */
  minWords: number
}

export const DEFAULT_POLICY: AssignmentPolicy = {
  borderlineAt: 0.08,
  likelyAt: 0.2,
  copiedAt: 0.5,
  minWords: VERDICT_MIN_WORDS,
}

/**
 * Derive the advisory verdict from a built instructor report. Pure + shared so
 * the benchmark evaluation and the UI agree exactly. `policy` lets an instructor
 * retune the thresholds per assignment; the default reproduces the v1 heuristics.
 */
export function deriveVerdict(
  report: InstructorReport,
  typeDetection?: TypeDetection,
  policy: AssignmentPolicy = DEFAULT_POLICY,
): VerdictResult {
  const total = report.totalWords
  if (total < policy.minWords) {
    // Type-detection also requires more words than this, so it can never lift an
    // insufficient doc — return early, no advisory.
    return {
      verdict: 'insufficient',
      label: REVIEW_BAND_LABEL.insufficient,
      rationale: `Only ${total} word${total === 1 ? '' : 's'} of recorded process — too little to assess.`,
      tone: 'neutral',
      evidenceCategory: null,
    }
  }
  const uncited = report.categories.find((c) => c.key === 'external_unattributed')?.pct ?? 0
  const pctTxt = `${bandPct(uncited, policy)}% of the text is uncited paste (pasted with no source given)`
  const band = reviewBand(uncited, policy)
  let base: VerdictResult
  if (band === 'copied') {
    base = { verdict: 'copied', label: REVIEW_BAND_LABEL.copied, rationale: `${pctTxt}.`, tone: 'concern', evidenceCategory: 'external_unattributed' }
  } else if (band === 'likely_copied') {
    base = { verdict: 'likely_copied', label: REVIEW_BAND_LABEL.likely_copied, rationale: `${pctTxt}.`, tone: 'concern', evidenceCategory: 'external_unattributed' }
  } else if (band === 'borderline') {
    base = { verdict: 'borderline', label: REVIEW_BAND_LABEL.borderline, rationale: `${pctTxt} — review the highlighted spans.`, tone: 'watch', evidenceCategory: 'external_unattributed' }
  } else {
    base = {
      verdict: 'fully_human',
      label: REVIEW_BAND_LABEL.fully_human,
      rationale: 'Little to no uncited paste was recorded. Typed input does not establish human authorship.',
      tone: 'good',
      evidenceCategory: null,
    }
  }

  // Type-detection is ORTHOGONAL and NON-DECISIVE: it can attach an advisory and
  // nudge tone by at most ONE step (good→watch only), never change the verdict
  // classification, never escalate to 'concern', never move 'copied' down.
  if (!typeDetection) return base
  const typeAdvisory: { copyTyping?: AdvisoryChip; scripted?: AdvisoryChip } = {}
  if (typeDetection.copyTyping.fired) typeAdvisory.copyTyping = COPY_CHIP
  if (typeDetection.scripted.fired) typeAdvisory.scripted = SCRIPT_CHIP
  if (!typeAdvisory.copyTyping && !typeAdvisory.scripted) return base
  const tone = base.tone === 'good' ? 'watch' : base.tone // single step, good→watch only
  return { ...base, tone, typeAdvisory }
}

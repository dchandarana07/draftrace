/**
 * DraftTrace — type-detection: two LOW-CONFIDENCE advisory flags over the typed
 * writing process. They never accuse and never decide a verdict; they only
 * nudge an instructor toward the existing evidence views (Type/Time Flow).
 *
 *   FLAG A — copy-typing: a human TRANSCRIBING external content rather than
 *            composing. Genuine composition has natural planning pauses and
 *            natural deletions/revisions, erratic bursts, and product/process
 *            well below 1; transcription is linear, smooth, low-revision,
 *            product/process ≈ 1 (Crossley 2024; Conijn 2019; Chukharev 2014).
 *   FLAG B — scripted/automated typing: a bot faking human typing. Humans have
 *            high cadence variance (per-word WPM swings ~60–130; inter-key CV
 *            ≈ 0.44–3.5); a naive script types near-uniformly → abnormally LOW
 *            CV. The baseline targets simple scripts. Versioned word-local and
 *            boundary-pattern checks also cover some humanized generators;
 *            neither pathway establishes authorship or catches every bot.
 *
 * Design mandate: MINIMIZE FALSE FLAGS. The default posture is NOT FLAGGED — a
 * flag fires only when at least two INDEPENDENT signals co-fire on a
 * long-enough sample and no suppression guardrail trips:
 *   - Flag A needs both of its two dimensions — few pauses AND little
 *     reworking. Two measures of the same thing (deletion rate and
 *     product/process ratio both say "deleted little") count as one.
 *   - Flag B's own score needs two feature families (keystroke regularity,
 *     word-rate regularity, one repeated delay, sub-human gaps), with one
 *     exception: a motor-rhythm CV below B5_STRONG at keyboard speed
 *     (B5_SOLO_MAX_MEDIAN_MS) decides alone, because no recorded human
 *     typist comes near it and the random-delay bot it was added for has
 *     nothing else to show. The versioned pattern rules in
 *     automationPatterns.ts are a separate, separately evaluated pathway; a
 *     pattern hit raises the flag without corroboration. The word-rhythm
 *     pattern is bounded by the same keyboard-speed limit (timing-patterns-v3);
 *     the space-delay pattern is not bounded by speed.
 * Chunked input (IME, dictation that commits phrases), paste-heavy and short
 * documents abstain. Steady single-keystroke input slower than
 * B5_SOLO_MAX_MEDIAN_MS per key needs the cadence score's second family, so
 * motor regularity alone, or the word-rhythm pattern alone, does not flag it.
 * The space-delay pattern still decides alone at any speed.
 * That bound ASSUMES dwell, switch-scanning and eye-gaze keyboards run slower
 * than 250 ms per key; nothing in the repo measures real assistive input,
 * only synthetic dwell streams. What is NOT protected, because timing alone
 * cannot tell it from a script: on those synthetic streams (re-measured
 * 2026-11-18 by scripts/eval/detectors.ts, 10 runs per cell at 300, 500, 700
 * and 900 ms per key) every run with a per-key spread of 10% or less fires,
 * 4/10 at 15% and 1/10 at 20%, none at 25% or 30%; every one of those fires
 * is the cadence score with two families (word-rate regularity on top of
 * motor regularity). Before the v3 gate the word-rhythm pattern also fired
 * every run at 300-700 ms with 15-20% spread and 2/10 at 300 and 500 ms
 * with 25%. Those dwell streams give the space key letter timing; input
 * whose space key takes a steady, LONGER time than letters (space at a far,
 * fixed scan position; a one-finger tablet typist) is not protected either:
 * with letters 260-300 ms ±35% (motor CV near 0.5, nothing regular) and space
 * at 2.3-2.5x letters ±15-25%, 76/80 runs fire through the space-delay
 * pattern alone, 22/40 at 350 ms (scripts/eval/detectors.ts, slow-space
 * grid). Bounding that pattern at 250 ms would protect these, at a recall
 * cost the same script measures (27 of 81 Chrome Markov recordings, 8 of 12
 * release-gate Markov runs), so it is left unbounded and stated here, in the
 * report's limitations text and in the assistive-input note shown beside a
 * space-delay fire. A voice or prediction tool that emits keystrokes at typing
 * speed with motor CV under 0.25 fires too. A fixed- or random-delay bot
 * produces the same records, so the report says so next to the flag rather
 * than suppressing the pattern. Conversely, a random-delay bot slowed past
 * the bound gets the same protection: U(350,850) ms and, since v3,
 * U(200,400) ms per key are not caught (pinned as known misses in
 * test/typeDetectionFairness.test.ts and test/automationWordRhythmSpeedGate.test.ts).
 *
 * Pure + client-computable from the transaction event log; thresholds are v1
 * placeholders centralized in TYPE_DETECTION_CONSTANTS, calibrated later against
 * the ground-truth benchmark.
 */
import type { ServerEvent } from './api'
import { computeSessionMetrics, insertedText, isSetAsideMarker, sliceText, textNetChange } from './sessionMetrics'
import { typingCadence } from './typingCadence'
import { computeAutomationPatterns, type AutomationPatterns } from './automationPatterns'

export const TYPE_DETECTION_CONSTANTS = {
  // gap hygiene
  MIN_GAP_MS: 1, // <1ms = same-tick batched emit, not a real interval
  AFK_CAP_MS: 10_000, // >10s = planning/AFK, excluded from cadence variance
  // A pause this long is a break in the sitting, not a pause within writing
  // (same boundary sessionMetrics uses for a new sitting).
  PAUSE_BREAK_MS: 180_000,
  // shared floors / guardrails
  TYPE_MIN_WORDS: 120, // G1: too little process below this
  MIN_TYPED_FOR_TYPING_FLAGS: 300, // G5: typing-minimal docs have no signal
  TYPED_SHARE_FLOOR: 0.25, // G5: <25% of content typed → paste/AI axis covers it
  CHUNK_RATIO_FLOOR: 0.5, // G3: <50% single-char inputs → batched/chunked input
  LARGE_CHUNK_CHARS: 15, // G4: an input event inserting >=15 chars at once
  LARGE_CHUNK_RATIO: 0.15, // G4: >15% of inputs are large chunks → IME/dictation
  SHORT_SITTING_MS: 180_000, // G8: a single sub-3-min burst is too short
  // Flag A (copy-typing)
  PAUSE_LONG_MS: 1200, // linguistic-planning pause threshold
  A1_LOW_PAUSE_RATE: 0.6, // pauses (1.2 s up to a 3-min break) per 100 typed chars, below = transcription-like
  A2_LOW_DELETION_RATE: 2.0, // deleted CHARACTERS per 100 typed chars, below = transcription-like
  A3_HIGH_PP_RATIO: 0.93, // product/process above = almost nothing was reworked
  A4_LONG_BURST_CHARS: 150, // mean P-burst length above = long uninterrupted runs
  A6_LOW_SESSION_CV: 0.35, // production-rate CV across the session below = too steady
  ESL_MIN_PAUSES: 5, // within-word pausing counts as L2-like only over at least this many pauses
  A_MIN_VOTES: 2, // both independent dimensions: pausing (A1) and reworking (A2 or A3)
  A_FIRE: 0.6,
  // Flag B (scripted)
  B1_LOW_IKI_CV: 0.3, // inter-keystroke-interval CV below = uniform
  B2_LOW_WORD_CV: 0.22, // insertion-run word-rate CV; humanized scripts may evade it
  B3_HIGH_MODE_SHARE: 0.35, // one 5ms gap-bucket holding >35% = repeated fixed delay
  B4_MIN_GAP_FRAC: 0.6, // >60% of gaps under the human motor floor
  B4_MIN_GAP_MS: 25,
  // B1-STRONG: machine-perfect uniformity. The cited human inter-key CV floor is
  // ≈0.44 (Conijn 2019); lower CV with concentrated timing is a candidate
  // automation indicator, not a universal human motor boundary. This
  // catches the textbook fixed-delay script that B2 alone misses — per-word WPM
  // CV stays ~0.23 (just above B2) purely from word-length arithmetic even when
  // every keystroke interval is identical. Double-gated (CV AND mode) to
  // reduce false flags; synthetic test results are no population guarantee.
  B1_STRONG_IKI_CV: 0.15,
  B1_STRONG_MODE_SHARE: 0.5,
  // B5 — MOTOR-RHYTHM CV: the CV of inter-key gaps under 1 s only, i.e. the
  // hand's rhythm with the thinking pauses removed. A bot that pauses like a
  // writer (between sentences, after re-reading) inflates the overall IKI CV
  // past every threshold above while its keystrokes stay metronomic; this
  // feature sees through that. Calibrated 2026-08-29 on 151 real writers
  // (KUPA-KEYS task 2, Cambridge ALTA): min 0.46, p5 0.54, median 0.72 — and
  // on the three open-source humanizers: HumanTyping (Markov) 0.59–0.70
  // (indistinguishable here), human-typer personality 0.25–0.36,
  // Type-Simulator profiles 0.01–0.35, fixed-delay 0.00–0.14.
  // Re-measured 2026-11-17 over all 2,012 KUPA recordings with a motor sample
  // (both tasks, copying included): min 0.38, p5 0.55; of the 81 pilot
  // recordings, the 76 with a motor sample all lie above that KUPA minimum.
  // No recorded human comes near 0.25.
  // These figures use THIS estimator (typingCadence gaps under 1 s, at least
  // B5_MIN_MOTOR_GAPS). The pattern check's 0.42 gate uses its own estimator;
  // see the automationPatterns.ts header for how the two differ and agree.
  B5_LOW_MOTOR_CV: 0.4, // vote
  B5_STRONG_MOTOR_CV: 0.25, // strong vote; decides alone only at keyboard speed (B5_SOLO_MAX_MEDIAN_MS)
  B5_MOTOR_GAP_MAX_MS: 1000,
  B5_MIN_MOTOR_GAPS: 150,
  B_MIN_EVENTS: 200, // never compute B on a small sample
  B_MIN_WORDS: 75,
  B_FIRE: 0.68, // higher than A: bot FP cost is high, evasion is easy
  // The score must rest on at least this many independent feature families.
  // B5 and B5-strong are one measurement (motor CV) at two thresholds and
  // their weights alone reach B_FIRE, so on their own they need a second
  // family — except as below.
  B_MIN_FAMILIES: 2,
  // B5-strong decides alone when the hand's median gap is at keyboard speed.
  // A motor CV under 0.25 at that speed is far below every recorded human
  // typist (KUPA median gaps 76–450 ms, none under 0.38 CV), and it is the
  // random-delay bot B5 was added for (uniform 80–200 ms per key: CV ≈ 0.24,
  // median ≈ 140 ms, pausing like a writer between sentences). Steady
  // single-keystroke assistive input — dwell, switch-scanning, eye-gaze
  // keyboards — is ASSUMED to be slower than this (not measured: the repo has
  // only synthetic dwell streams), so it keeps the two-family protection.
  // 250 ms is a judgement between the bots (median ~140–150 ms) and the
  // fastest synthetic dwell stream (300 ms). The trade, stated: a
  // random-delay bot slowed past 250 ms per key gets the same protection and
  // is not caught unless a second family or the space-delay pattern fires.
  // automationPatterns.ts gates the word-rhythm pattern with the same value
  // (AUTOMATION_PATTERN_LIMITS.wordRhythmMaxMedianMs; a test pins them equal).
  B5_SOLO_MAX_MEDIAN_MS: 250,
} as const

const C = TYPE_DETECTION_CONSTANTS

export type TypeFlag = {
  /** Continuous sub-score in [0,1] (for display/tuning). */
  score: number
  fired: boolean
  /** First guardrail that suppressed the flag (score forced to 0), if any. */
  suppressedReason?: string
  /** Transparent feature values that drove the score (for the report + debugging). */
  features: Record<string, number>
}

export type TypeDetection = {
  copyTyping: TypeFlag
  scripted: TypeFlag
  /** Versioned, explainable checks for humanized automation. Not probabilities. */
  automation?: AutomationPatterns
}

const mean = (xs: number[]): number => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : 0)
function stdev(xs: number[]): number {
  if (xs.length < 2) return 0
  const m = mean(xs)
  return Math.sqrt(xs.reduce((s, v) => s + (v - m) * (v - m), 0) / xs.length)
}
const cvOf = (xs: number[]): number => {
  const m = mean(xs)
  return m > 0 ? stdev(xs) / m : 0
}

/** Score-vs-threshold comparison in whole hundredths: the weights are decimal
 *  fractions, and 0.3 + 0.25 + 0.05 is 0.6000000000000001 in binary floating
 *  point while 0.3 + 0.3 is exactly 0.6 — the comparison must not depend on
 *  which weights happened to add up. */
export const reaches = (score: number, threshold: number): boolean =>
  Math.round(score * 100) >= Math.round(threshold * 100)

const NOT_FLAGGED: TypeFlag = { score: 0, fired: false, features: {} }

/**
 * Compute both advisory flags from the event log. `totalWords` (from the
 * provenance report) is used for the length floor when available; otherwise it
 * is estimated from the net document length so the function stays pure/testable.
 */
export function computeTypeDetection(
  all: ServerEvent[],
  opts?: { totalWords?: number; includeExperimentalPassages?: boolean },
): TypeDetection {
  // Set-aside markers (a change that could not be uploaded) are not writing.
  const events = all.filter((e) => !isSetAsideMarker(e))
  const cadence = typingCadence(events)
  if (cadence.invalidTimestamps || cadence.clockDiscontinuity) {
    const unavailable = { ...NOT_FLAGGED, suppressedReason: cadence.invalidTimestamps ? 'invalid_timestamps' : 'clock_discontinuity' }
    return { copyTyping: unavailable, scripted: unavailable }
  }
  const sm = computeSessionMetrics(events)
  // Attention events describe the window, not the writing: they carry no
  // steps, so they would enter the timing series as zero-length "edits" and
  // shift the production-rate CV that feeds the a6 vote. computeSessionMetrics
  // filters them for the same reason.
  const sorted = events
    .filter((e) => e.source !== 'blur' && e.source !== 'focus')
    .sort((a, b) => a.ts - b.ts)

  // ── single pass: timing series, words, long pauses, ai chars, net length ──
  const singleGaps = cadence.gaps
  const wordWpms = cadence.wordWpms
  let inputEvents = 0
  let singleCharInputs = 0
  let largeChunkInputs = 0
  let longPauses = 0 // input gaps from PAUSE_LONG_MS up to a break in the sitting
  let aiChars = 0
  // Net node-size change: only the word-count estimate below uses it (when
  // the caller has no provenance word count), as it always has.
  let netLen = 0
  // Net TEXT change, the product side of A3 (see textNetChange): the same
  // unit as the inserted characters it is divided by.
  let netText = 0

  let prevInputTs: number | null = null

  for (const e of sorted) {
    const delta = typeof e.delta === 'number' ? e.delta : 0
    netLen += delta
    const steps = Array.isArray(e.steps) ? (e.steps as unknown[]) : []
    // Text the edit inserted, read the same way as the A3 denominator
    // (typed text; pasted, dropped and Ask AI lengths). An undo puts back
    // whole paragraphs when it restores a deletion across blocks, so it is
    // read with their nested text: a deletion and its undo then net to ~0.
    const insertedLen = e.source === 'paste' || e.source === 'drop' || e.source === 'ai'
      ? e.pastedTextLen ?? Math.max(0, delta)
      : (e.source === 'history' ? steps.map(sliceText) : steps.map(insertedText)).join('').length
    netText += textNetChange(steps, insertedLen, delta)
    if (e.source === 'ai') aiChars += e.pastedTextLen ?? Math.max(0, e.delta)
    if (e.source !== 'input') continue
    const ins = steps.map(insertedText).join('')
    if (!ins || e.delta <= 0) continue
    inputEvents += 1
    if (ins.length >= C.LARGE_CHUNK_CHARS) largeChunkInputs += 1

    // long planning pauses (input-to-input gaps)
    if (prevInputTs != null) {
      const g = e.ts - prevInputTs
      // Every pause counts, including the long ones. Capping this at 10 s
      // gave a writer who thinks for 15–25 s before each sentence NO credit
      // for pausing, so the most deliberate composers looked pause-free.
      if (g >= C.PAUSE_LONG_MS && g < C.PAUSE_BREAK_MS) longPauses += 1
    }
    prevInputTs = e.ts

    // cadence series — single-char inputs only
    if (ins.length === 1) {
      singleCharInputs += 1
    }

  }

  const typedChars = sm.typedChars
  const totalInserted = typedChars + sm.pasteChars + aiChars
  const totalWords = opts?.totalWords ?? Math.round(Math.max(0, netLen) / 5)
  const per100 = typedChars > 0 ? typedChars / 100 : 0
  const singleShare = inputEvents > 0 ? singleCharInputs / inputEvents : 0
  const largeChunkShare = inputEvents > 0 ? largeChunkInputs / inputEvents : 0

  // ── shared guardrails (return reason; first match wins) ──
  const sharedSuppress = (): string | null => {
    if (totalWords < C.TYPE_MIN_WORDS) return 'insufficient_data'
    if (!sm.measurable) return 'insufficient_data'
    if (sm.sittings === 1 && sm.activeMs < C.SHORT_SITTING_MS) return 'too_short'
    if (typedChars < C.MIN_TYPED_FOR_TYPING_FLAGS) return 'typing_minimal'
    if (totalInserted > 0 && typedChars / totalInserted < C.TYPED_SHARE_FLOOR) return 'paste_heavy'
    // Heavy chunk-commit input (dictation / IME / autocomplete) commits whole
    // phrases at once: no keystroke pauses or deletions, so it would look like
    // copy-typing to Flag A AND uniform to Flag B. Suppress BOTH — never
    // penalize assistive input.
    if (largeChunkShare > C.LARGE_CHUNK_RATIO) return 'batched_or_chunked_input'
    return null
  }
  const shared = sharedSuppress()
  if (shared) {
    return {
      copyTyping: { ...NOT_FLAGGED, suppressedReason: shared },
      scripted: { ...NOT_FLAGGED, suppressedReason: shared },
    }
  }

  // ── FLAG A: copy-typing ──
  const longPauseRate = per100 > 0 ? longPauses / per100 : Infinity
  // Deleted characters, not deleting events: selecting a sentence and
  // removing it is one event but a lot of reworking.
  const deletionRate = per100 > 0 ? sm.deletedChars / per100 : Infinity
  // Product over process, both in text characters. Dividing the node-size
  // change by text characters let paragraph breaks alone (2 tokens each)
  // tip A3 for a writer near the line.
  const ppRatio = totalInserted > 0 ? Math.min(1, Math.max(0, netText) / totalInserted) : 0
  const otherPauses = sm.pauses.beforeWord + sm.pauses.beforeSentence + sm.pauses.beforeParagraph
  const withinWordSkew = otherPauses > 0 ? sm.pauses.withinWord / otherPauses : 0
  // session production CV: typedChars per active-minute across 10 time windows
  const sessionCV = productionRateCV(sorted, 10)

  // ESL protection (G7): heavy within-word pausing is L2 effort, not copying.
  // When most planning pauses fall inside words over a real sample of pauses
  // (ESL_MIN_PAUSES), the reworking vote must come from the deletion rate
  // itself (A2); the looser product/process ratio (A3) alone is not accepted.
  // The sample floor matters: one stray mid-word pause in an otherwise
  // pause-free transcription is not evidence of L2 effort.
  //
  // There is no A5 vote. It was "withinWordSkew > 1 and not eslLike", but
  // every planning pause lands in exactly one location bucket, so
  // planningPauses = withinWord + otherPauses and skew > 1 IS eslLike: the
  // vote could never be true (test/typeDetectionA5.test.ts). Removing it and
  // its 0.04 weight changed no decision (A1 + A3 + A5 = 0.59 was below the
  // line anyway). withinWordSkew is still reported for the record.
  const eslLike = sm.planningPauses > 0 && sm.pauses.withinWord / sm.planningPauses > 0.5
  const eslHeavy = eslLike && sm.planningPauses >= C.ESL_MIN_PAUSES

  const a1 = longPauseRate < C.A1_LOW_PAUSE_RATE
  const a2 = deletionRate < C.A2_LOW_DELETION_RATE
  const a3 = ppRatio > C.A3_HIGH_PP_RATIO
  const a4 = sm.pBurstMeanChars > C.A4_LONG_BURST_CHARS
  const a6 = sessionCV > 0 && sessionCV < C.A6_LOW_SESSION_CV
  // Two independent dimensions, and both are required. A2 and A3 are two
  // readings of ONE dimension ("little was deleted"): they used to count as
  // two votes, so an accurate typist who paused normally was flagged for
  // typing accurately, twice.
  const pauseVote = a1
  const reworkVote = eslHeavy ? a2 : a2 || a3
  const aLoadVotes = (pauseVote ? 1 : 0) + (reworkVote ? 1 : 0)
  const copyScore =
    0.3 * (a1 ? 1 : 0) +
    0.3 * (a2 ? 1 : 0) +
    0.25 * (a3 ? 1 : 0) +
    0.06 * (a4 ? 1 : 0) +
    0.05 * (a6 ? 1 : 0)
  const copyTyping: TypeFlag = {
    score: round3(copyScore),
    fired: reaches(copyScore, C.A_FIRE) && aLoadVotes >= C.A_MIN_VOTES,
    features: {
      longPauseRate: round3(longPauseRate),
      deletionRate: round3(deletionRate),
      productProcessRatio: round3(ppRatio),
      burstMeanChars: sm.pBurstMeanChars,
      withinWordSkew: round3(withinWordSkew),
      sessionCV: round3(sessionCV),
    },
  }

  // ── FLAG B: scripted/automated ──
  // G3: a stream that is mostly multi-char input events is batched (fast typing
  // the editor coalesced, or chunked assistive input) — cadence can't be told
  // from a script, so don't run Flag B on it.
  let scripted: TypeFlag
  if (singleShare < C.CHUNK_RATIO_FLOOR) {
    scripted = { ...NOT_FLAGGED, suppressedReason: 'batched_or_chunked_input' }
  } else if (singleGaps.length < C.B_MIN_EVENTS || wordWpms.length < C.B_MIN_WORDS) {
    scripted = { ...NOT_FLAGGED, suppressedReason: 'insufficient_data' }
  } else {
    const ikiCV = cvOf(singleGaps)
    const wordCV = cvOf(wordWpms)
    const modeShare = quantizedModeShare(singleGaps, 5)
    const minGapFrac = singleGaps.length
      ? singleGaps.filter((g) => g < C.B4_MIN_GAP_MS).length / singleGaps.length
      : 0
    // CV == 0 (perfectly uniform) is the STRONGEST scripted signal, not a
    // no-data case — the valid-gap / word gates above guarantee a
    // real sample here, so don't exclude it.
    const b1 = ikiCV < C.B1_LOW_IKI_CV
    const b2 = wordCV < C.B2_LOW_WORD_CV
    const b3 = modeShare > C.B3_HIGH_MODE_SHARE
    const b4 = minGapFrac > C.B4_MIN_GAP_FRAC
    // machine-perfect timing: far below the human IKI-CV floor AND highly
    // concentrated in one gap bucket. Decisive on its own for the naive script
    // that word-length arithmetic keeps just above B2.
    const b1Strong = ikiCV < C.B1_STRONG_IKI_CV && modeShare > C.B1_STRONG_MODE_SHARE
    // motor rhythm: gaps under 1 s only (needs a real sample of its own)
    const motorGaps = singleGaps.filter((g) => g < C.B5_MOTOR_GAP_MAX_MS)
    const motorCV = motorGaps.length >= C.B5_MIN_MOTOR_GAPS ? cvOf(motorGaps) : NaN
    const b5 = !Number.isNaN(motorCV) && motorCV < C.B5_LOW_MOTOR_CV
    const b5Strong = !Number.isNaN(motorCV) && motorCV < C.B5_STRONG_MOTOR_CV
    const motorMedian = Number.isNaN(motorCV) ? NaN : medianOf(motorGaps)
    const b5Solo = b5Strong && motorMedian < C.B5_SOLO_MAX_MEDIAN_MS
    const scriptScore = Math.min(
      1,
      0.45 * (b2 ? 1 : 0) +
        0.25 * (b1 ? 1 : 0) +
        0.2 * (b3 ? 1 : 0) +
        0.1 * (b4 ? 1 : 0) +
        0.25 * (b1Strong ? 1 : 0) +
        0.3 * (b5 ? 1 : 0) +
        0.4 * (b5Strong ? 1 : 0),
    )
    // Independent families behind the score. B1, B1-strong, B5 and B5-strong
    // all read keystroke-gap regularity (overall and motor-only), so together
    // they are one family; B1-strong's mode-share gate implies B3, which is
    // why the fixed-delay script still has two. B5-strong at keyboard speed
    // (b5Solo) is the one single-family case that may fire; see
    // B5_SOLO_MAX_MEDIAN_MS.
    const families =
      (b1 || b1Strong || b5 || b5Strong ? 1 : 0) + (b2 ? 1 : 0) + (b3 ? 1 : 0) + (b4 ? 1 : 0)
    const baselineFired = reaches(scriptScore, C.B_FIRE) && (families >= C.B_MIN_FAMILIES || b5Solo)
    scripted = {
      score: round3(scriptScore),
      fired: baselineFired,
      features: {
        ikiCV: round3(ikiCV),
        wordWpmCV: round3(wordCV),
        modeShare: round3(modeShare),
        minGapFrac: round3(minGapFrac),
        motorCV: Number.isNaN(motorCV) ? -1 : round3(motorCV),
        motorGaps: motorGaps.length,
        motorMedianMs: Number.isNaN(motorMedian) ? -1 : Math.round(motorMedian),
        families,
        // 1 when the cadence score itself fired (regular keystroke or word
        // timing), before any automation pattern can raise the flag. The
        // report says "more regular" only when this, or the word-rhythm
        // pattern, is what fired.
        baselineFired: baselineFired ? 1 : 0,
        words: wordWpms.length,
        singleCharInputs,
        validGaps: singleGaps.length,
      },
    }
  }

  const automation = computeAutomationPatterns(events, { includeExperimentalPassages: opts?.includeExperimentalPassages })
  if (automation.suppressedReason === 'clock_discontinuity') {
    scripted = { ...NOT_FLAGGED, suppressedReason: 'clock_discontinuity' }
  } else if (scripted.suppressedReason) {
    // Existing input-quality/length guards apply to all automation rules.
    automation.eligible = false
    automation.suppressedReason = 'insufficient_pattern_data'
    automation.patterns = []
  } else if (automation.patterns.length) {
    // Preserve the legacy score contract for exports. This floor indicates a
    // triggered advisory, not a probability or a calibrated confidence level.
    scripted = { ...scripted, fired: true, score: Math.max(scripted.score, C.B_FIRE) }
  }
  return { copyTyping, scripted, automation }
}

/** Coefficient of variation of typed-chars-per-active-minute across N time windows. */
function productionRateCV(sorted: ServerEvent[], windows: number): number {
  if (sorted.length < 2) return 0
  const t0 = sorted[0].ts
  const span = sorted[sorted.length - 1].ts - t0
  if (span <= 0) return 0
  const w = span / windows
  const typed = new Array(windows).fill(0)
  const active = new Array(windows).fill(0)
  let prevTs: number | null = null
  for (const e of sorted) {
    const idx = Math.min(windows - 1, Math.floor((e.ts - t0) / w))
    if (prevTs != null) {
      const gap = e.ts - prevTs
      if (gap > 0 && gap < 30_000) active[idx] += gap
    }
    if (e.source === 'input') {
      const ins = (Array.isArray(e.steps) ? (e.steps as unknown[]) : []).map(insertedText).join('')
      if (ins && e.delta > 0) typed[idx] += ins.length
    }
    prevTs = e.ts
  }
  const cpm: number[] = []
  for (let i = 0; i < windows; i++) {
    const min = active[i] / 60_000
    if (min > 0 && typed[i] > 0) cpm.push(typed[i] / min)
  }
  return cpm.length >= 3 ? cvOf(cpm) : 0
}

/** Share of gaps falling in the single most-common bucket (rounded to `bucketMs`). */
function quantizedModeShare(gaps: number[], bucketMs: number): number {
  if (gaps.length === 0) return 0
  const counts = new Map<number, number>()
  for (const g of gaps) {
    const b = Math.round(g / bucketMs)
    counts.set(b, (counts.get(b) ?? 0) + 1)
  }
  let max = 0
  for (const n of counts.values()) if (n > max) max = n
  return max / gaps.length
}

function medianOf(xs: number[]): number {
  if (xs.length === 0) return NaN
  const s = [...xs].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

const round3 = (n: number): number => (Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0)

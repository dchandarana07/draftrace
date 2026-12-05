/** Experimental, versioned pattern checks over document edits (not raw keys).
 * Rules target two observable timing signatures, not an invariant human/bot
 * boundary. Evaluation: benchmark/detector-eval.md.
 *
 * v3 (2026-11-18): the word-rhythm rule decides only at keyboard speed. A
 * pattern hit raises Flag B on its own, without the cadence score's
 * two-family corroboration, and on synthetic steady dwell input at 300-700 ms
 * per key with 15-20% spread it fired where the cadence score held back
 * (scripts/eval/detectors.ts). Above `wordRhythmMaxMedianMs`, the same bound
 * as the B5 solo exception in typeDetection.ts, steady input needs the
 * cadence score's own second family. The cost, measured by the same script:
 * Chrome personality-humanizer recordings 81/81 -> 69/81, the 2026-09-22
 * release-gate Chrome runs 24/24 -> 19/24 (all five lost are personality
 * runs, median intervals 278-368 ms), offline personality fixtures
 * 9/20 -> 4/20, and a uniform 200-400 ms random-delay bot 20/20 -> 0/20.
 * 250 ms is the single stated assistive-speed assumption shared with B5; a
 * bound just under the fastest synthetic dwell stream (e.g. 280-290 ms)
 * would keep 80/81 Chrome personality recordings but protect less.
 * Only uniform_word_rhythm is speed-bounded. repeated_space_delay still
 * applies at any speed and raises Flag B alone, so slow input whose space
 * key steadily takes longer than letters can match it; bounding it at 250 ms
 * would drop 27/81 Chrome Markov and 8/12 release Markov catches (see the
 * typeDetection.ts header and the detectors.ts space-delay table).
 *
 * Motor CV here is the CV of this module's own interval sample (adjacent
 * single-character edits, gaps of 1 ms to 1 s, a stricter continuity rule
 * and a 300-interval minimum). The cadence score in typeDetection.ts uses the
 * typingCadence sample (gaps under 1 s, 150-interval minimum). They are two
 * estimators of the same quantity, kept apart because each rule's threshold
 * was calibrated on its own estimator; on every local cohort they agree to
 * within 0.023 (scripts/eval/detectors.ts, "Motor-CV estimators"). Name the
 * estimator when reporting a motor CV.
 */
import type { ServerEvent } from './api'
import { insertedText, isSetAsideMarker } from './sessionMetrics'
import { hasClockDiscontinuity, singleCharacterInput } from './typingCadence'

export const AUTOMATION_PATTERN_VERSION = 'timing-patterns-v3'
export const AUTOMATION_PATTERN_LIMITS = {
  minIntervals: 300, minWords: 60, windowWords: 20, minWindows: 3,
  minWindowShare: 0.75,
  passageWords: 80, passageStrideWords: 20,
  withinWordCV: 0.19, motorCV: 0.42, wordPaceCV: 0.25,
  wordWindowCV: 0.20,
  spaceRatio: 2.2, spaceCV: 0.30, spaceWindowRatio: 2.0,
  // uniform_word_rhythm fires only when the median interval is under this
  // (keyboard speed); see the v3 note above. Must equal B5_SOLO_MAX_MEDIAN_MS.
  wordRhythmMaxMedianMs: 250,
} as const
const C = AUTOMATION_PATTERN_LIMITS
const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN
const median = (xs: number[]) => {
  const a = [...xs].sort((x, y) => x - y), n = a.length
  return n ? (a[Math.floor((n - 1) / 2)] + a[Math.floor(n / 2)]) / 2 : NaN
}
const cv = (xs: number[]) => {
  const m = mean(xs)
  return xs.length > 1 && m > 0 ? Math.sqrt(mean(xs.map(x => (x - m) ** 2))) / m : NaN
}
const numberOrNull = (v: number) => Number.isFinite(v) ? v : null
const letter = (s: string) => /^[a-z]$/i.test(s)

type Interval = { gap: number; ts: number }
type Word = { variability: number; pace: number; startTs: number; endTs: number; context: number }
export type AutomationPattern = {
  kind: 'uniform_word_rhythm' | 'repeated_space_delay'
  scope?: 'recording' | 'passage'
  evidence?: { intervals: number; words: number; motorCV: number | null; withinWordCV: number | null; wordPaceCV: number | null; spaceRatio: number | null; spaceCV: number | null }
  title: string
  explanation: string
  matchingWindows: number
  totalWindows: number
  startTs: number
  endTs: number
}
export type AutomationPatterns = {
  version: typeof AUTOMATION_PATTERN_VERSION
  eligible: boolean
  suppressedReason?: 'insufficient_pattern_data' | 'invalid_timestamps' | 'clock_discontinuity'
  patterns: AutomationPattern[]
  features: {
    intervals: number; words: number; spaceIntervals: number
    motorCV: number | null; withinWordCV: number | null; wordPaceCV: number | null
    /** Median of the same adjacent edit-to-edit gaps (at most 1 s) motorCV is computed over. */
    medianGapMs: number | null
    spaceRatio: number | null; spaceCV: number | null
    wordWindows: number; regularWordWindows: number
    spaceWindows: number; delayedSpaceWindows: number
    passagesEvaluated: number
  }
}

export function computeAutomationPatterns(all: ServerEvent[], opts?: { includeExperimentalPassages?: boolean }): AutomationPatterns {
  // Set-aside markers (a change that could not be uploaded) are not writing.
  const events = all.filter((e) => !isSetAsideMarker(e))
  const gaps: Interval[] = [], letters: Interval[] = [], spaces: Interval[] = [], words: Word[] = []
  let previous: { char: string; ts: number; from: number | null; sessionId: string } | null = null
  let wordGaps: number[] = [], cleanWord = false, wordStart = 0, context = 0
  const resetWord = () => { wordGaps = []; cleanWord = false }
  let lastEvent: ServerEvent | null = null
  let cursorEnd: number | null = null
  const clockDiscontinuity = hasClockDiscontinuity(events)
  const invalid = events.some(e => !Number.isFinite(e.ts))
  if (!invalid && !clockDiscontinuity) for (const e of [...events].sort((a, b) => a.ts - b.ts)) {
    if (lastEvent && (e.sessionId !== lastEvent.sessionId || e.ts - lastEvent.ts > 10_000)) { context++; cursorEnd = null }
    lastEvent = e
    const input = singleCharacterInput(e)
    if (!input) {
      // Only a demonstrably adjacent one-character backspace can preserve a
      // passage. Distant/ambiguous deletions must not glue separate edits.
      const steps = Array.isArray(e.steps) ? e.steps : []
      const step = steps.length === 1 ? steps[0] : null
      const localDeletion = e.source === 'input' && e.delta === -1 && cursorEnd != null
        && step?.from === cursorEnd - 1 && (step?.to == null || step.to === cursorEnd) && !insertedText(step)
      if (localDeletion) cursorEnd = step.from
      else { context++; cursorEnd = null }
      previous = null; resetWord(); continue
    }
    const { text, from } = input
    if (!previous && cursorEnd != null && from != null && from !== cursorEnd) context++
    cursorEnd = from == null ? null : from + 1
    if (previous && previous.sessionId === e.sessionId) {
      const gap = e.ts - previous.ts
      const adjacent = from == null || previous.from == null || from === previous.from + 1
      if (!adjacent) context++
      if (gap < 1 || gap > 1000 || text === previous.char && gap < 40 || !adjacent) resetWord()
      else {
        gaps.push({ gap, ts: e.ts })
        if (letter(previous.char) && letter(text)) {
          letters.push({ gap, ts: e.ts }); wordGaps.push(gap)
        } else if (text === ' ') {
          if (letter(previous.char)) spaces.push({ gap, ts: e.ts })
          if (cleanWord && wordGaps.length >= 3) words.push({ variability: cv(wordGaps), pace: mean(wordGaps), startTs: wordStart, endTs: e.ts, context })
          wordGaps = []; cleanWord = true
        } else if (previous.char === ' ' && letter(text)) {
          wordGaps = []; cleanWord = true; wordStart = e.ts
        } else resetWord()
      }
    } else { if (previous) context++; resetWord() }
    if (text === ' ') { wordGaps = []; cleanWord = true }
    previous = { char: text, ts: e.ts, from, sessionId: e.sessionId }
  }
  const result = analyze(gaps, letters, spaces, words)
  const { patterns, features } = result
  // Fixed-size overlapping passages expose sustained patterns diluted by
  // unrelated writing. The original signature thresholds remain unchanged.
  // A passage cannot bridge a focus/paste/chunk boundary, cursor jump, session
  // transition or >10-second gap. Corrections still break individual words.
  let passagesEvaluated = 0
  // Research-only opt-in: available human corpora do not currently provide
  // eligible passages under these stricter continuity requirements.
  if (opts?.includeExperimentalPassages && !invalid && !clockDiscontinuity) {
    let groupStart = 0
    while (groupStart < words.length) {
      let groupEnd = groupStart + 1
      while (groupEnd < words.length && words[groupEnd].context === words[groupStart].context) groupEnd++
      for (let i = groupStart; i + C.passageWords <= groupEnd; i += C.passageStrideWords) {
        const localWords = words.slice(i, i + C.passageWords)
        const start = localWords[0].startTs, end = localWords[localWords.length - 1].endTs
        const local = analyze(between(gaps, start, end), between(letters, start, end), between(spaces, start, end), localWords)
        if (!local.eligible) continue
        passagesEvaluated++
        for (const pattern of local.patterns) {
          // Return the earliest complete evidence span per signature, not a
          // merged interval that could imply intervening writing also matched.
          if (!patterns.some(p => p.kind === pattern.kind)) patterns.push({ ...pattern, scope: 'passage', startTs: start, endTs: end,
            explanation: pattern.explanation.replace('across several parts of the recording', 'across several word groups in this passage').replace('across the recording', 'within this passage') + ' This pattern is localized to a sustained passage; it need not describe the whole recording.' })
        }
      }
      groupStart = groupEnd
    }
  }
  const eligible = !invalid && !clockDiscontinuity && result.eligible
  return { version: AUTOMATION_PATTERN_VERSION, eligible,
    ...(!eligible ? { suppressedReason: invalid ? 'invalid_timestamps' as const : clockDiscontinuity ? 'clock_discontinuity' as const : 'insufficient_pattern_data' as const } : {}),
    patterns: eligible ? patterns : [], features: { ...features, passagesEvaluated } }
}

/** Timestamp-indexed slices avoid repeatedly scanning the full recording. */
function between<T extends Interval>(items: T[], start: number, end: number): T[] {
  const bound = (value: number, inclusive: boolean) => {
    let lo = 0, hi = items.length
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (items[mid].ts < value || inclusive && items[mid].ts === value) lo = mid + 1; else hi = mid }
    return lo
  }
  return items.slice(bound(start, false), bound(end, true))
}

function analyze(gaps: Interval[], letters: Interval[], spaces: Interval[], words: Word[]) {
  const wordWindows: { value: number; startTs: number; endTs: number }[] = []
  for (let i = 0; i + C.windowWords <= words.length; i += C.windowWords) {
    const chunk = words.slice(i, i + C.windowWords)
    wordWindows.push({ value: median(chunk.map(w => w.variability)), startTs: chunk[0].startTs, endTs: chunk[chunk.length - 1].endTs })
  }
  const spaceWindows: { value: number; startTs: number; endTs: number }[] = []
  // Monotone pointer keeps window extraction linear in recording size.
  let li = 0
  for (let i = 0; i + C.windowWords <= spaces.length; i += C.windowWords) {
    const chunk = spaces.slice(i, i + C.windowWords), startTs = chunk[0].ts, endTs = chunk[chunk.length - 1].ts
    while (li < letters.length && letters[li].ts < startTs) li++
    const local: number[] = []
    while (li < letters.length && letters[li].ts <= endTs) local.push(letters[li++].gap)
    if (local.length >= 30) spaceWindows.push({ value: median(chunk.map(s => s.gap)) / median(local), startTs, endTs })
  }
  const regular = wordWindows.filter(w => w.value < C.wordWindowCV)
  const delayed = spaceWindows.filter(w => w.value > C.spaceWindowRatio)
  const motorCV = cv(gaps.map(g => g.gap)), medianGapMs = median(gaps.map(g => g.gap)), withinWordCV = median(words.map(w => w.variability)), wordPaceCV = cv(words.map(w => w.pace))
  const spaceRatio = median(spaces.map(s => s.gap)) / median(letters.map(s => s.gap)), spaceCV = cv(spaces.map(s => s.gap))
  const eligible = gaps.length >= C.minIntervals && words.length >= C.minWords
  const patterns: AutomationPattern[] = []
  if (eligible && medianGapMs < C.wordRhythmMaxMedianMs && withinWordCV < C.withinWordCV && motorCV < C.motorCV && wordPaceCV < C.wordPaceCV && regular.length >= C.minWindows && regular.length / wordWindows.length >= C.minWindowShare) {
    patterns.push({ scope: 'recording', kind: 'uniform_word_rhythm', title: 'Unusually regular timing within words',
      explanation: 'Letter timing varies little inside words, word-to-word pace stays steady, and this pattern repeats across several parts of the recording.',
      matchingWindows: regular.length, totalWindows: wordWindows.length, startTs: regular[0].startTs, endTs: regular[regular.length - 1].endTs })
  }
  if (eligible && spaceRatio > C.spaceRatio && spaceCV < C.spaceCV && delayed.length >= C.minWindows && delayed.length / spaceWindows.length >= C.minWindowShare) {
    patterns.push({ scope: 'recording', kind: 'repeated_space_delay', title: 'Repeated delay before spaces',
      explanation: 'Spaces repeatedly take much longer than letter-to-letter edits, while their delays remain unusually consistent across the recording. Some humanizing scripts add this kind of boundary delay.',
      matchingWindows: delayed.length, totalWindows: spaceWindows.length, startTs: delayed[0].startTs, endTs: delayed[delayed.length - 1].endTs })
  }
  return { eligible, patterns: patterns.map(pattern => ({ ...pattern, evidence: { intervals: gaps.length, words: words.length,
    motorCV: numberOrNull(motorCV), withinWordCV: numberOrNull(withinWordCV), wordPaceCV: numberOrNull(wordPaceCV), spaceRatio: numberOrNull(spaceRatio), spaceCV: numberOrNull(spaceCV) } })), features: { intervals: gaps.length, words: words.length, spaceIntervals: spaces.length,
    motorCV: numberOrNull(motorCV), withinWordCV: numberOrNull(withinWordCV), wordPaceCV: numberOrNull(wordPaceCV),
    medianGapMs: numberOrNull(medianGapMs),
    spaceRatio: numberOrNull(spaceRatio), spaceCV: numberOrNull(spaceCV), wordWindows: wordWindows.length,
    regularWordWindows: regular.length, spaceWindows: spaceWindows.length, delayedSpaceWindows: delayed.length } }
}

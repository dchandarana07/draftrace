import type { ServerEvent } from './api'
import { insertedText, isSetAsideMarker } from './sessionMetrics'

/** A single insertion transaction, not a physical key. Missing positions are
 * supported for historical exports; known replacements/compound edits are not. */
export function singleCharacterInput(e: ServerEvent): { text: string; from: number | null } | null {
  const steps = Array.isArray(e.steps) ? e.steps : []
  if (e.source !== 'input' || e.delta !== 1 || steps.length !== 1) return null
  const text = insertedText(steps[0])
  if (text.length !== 1) return null
  const step = steps[0]
  const position = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0
  if (step?.from != null && !position(step.from)) return null
  const from = position(step?.from) ? step.from : null
  if (step?.to != null && (!position(step.to) || from == null || step.to !== from)) return null
  return { text, from }
}

/**
 * clientSeq is a random per-TAB base plus a counter (useSessionRecorder), so
 * it orders events only inside one tab. A reload or a second tab draws a new
 * base that is as likely to be lower as higher; comparing across bases made
 * about half of all reloaded sessions look like a clock conflict. Bases are
 * 2^52-scale random numbers, so sequences from different tabs sit far apart:
 * two numbers closer than this span came from the same tab.
 */
export const TAB_SEQUENCE_SPAN = 2 ** 24

/** True when recorded times contradict the recording order INSIDE one tab
 * (a clock that stepped backwards mid-session, or a duplicated sequence
 * number). Order between tabs/reloads is carried by the timestamps alone. */
export function hasClockDiscontinuity(events: ServerEvent[]): boolean {
  const sequenced = events as (ServerEvent & { clientSeq?: number | null })[]
  const last = new Map<string, { seq: number; ts: number }>()
  for (const e of [...sequenced].filter(e => Number.isFinite(e.clientSeq)).sort((a, b) => a.clientSeq! - b.clientSeq!)) {
    const prior = last.get(e.sessionId)
    if (prior && e.clientSeq! - prior.seq < TAB_SEQUENCE_SPAN && (prior.seq === e.clientSeq || e.ts < prior.ts)) return true
    last.set(e.sessionId, { seq: e.clientSeq!, ts: e.ts })
  }
  return false
}

/** True when events, taken in the order given, go backwards (or repeat) in
 * sequence number within one tab. Events from another tab or a reload are
 * compared only with their own tab's last number. */
export function hasSequenceRegression(events: ServerEvent[]): boolean {
  const tabs: number[] = [] // last sequence number seen per tab
  for (const e of events as (ServerEvent & { clientSeq?: number | null })[]) {
    const seq = e.clientSeq
    if (typeof seq !== 'number' || !Number.isFinite(seq)) continue
    const tab = tabs.findIndex(last => Math.abs(seq - last) < TAB_SEQUENCE_SPAN)
    if (tab === -1) { tabs.push(seq); continue }
    if (seq <= tabs[tab]) return true
    tabs[tab] = seq
  }
  return false
}

/** Only adjacent, single-character insertions contribute. Corrections, paste,
 * focus changes, cursor jumps, session changes and chunks end a word/run. */
export function typingCadence(all: ServerEvent[]) {
  // Set-aside markers (a change that could not be uploaded) are not writing.
  const events = all.filter((e) => !isSetAsideMarker(e))
  const gaps: number[] = [], wordWpms: number[] = []
  let previous: { ts: number; text: string; from: number | null; sessionId: string } | null = null
  let discardedIntervals = 0
  let wordChars = 0, wordStart = 0, wordEnd = 0
  const closeWord = () => {
    if (wordChars >= 2 && wordEnd > wordStart) wordWpms.push(wordChars * 12_000 / (wordEnd - wordStart))
    wordChars = 0
  }
  const invalidTimestamps = events.some(e => !Number.isFinite(e.ts))
  const clockDiscontinuity = hasClockDiscontinuity(events)
  if (invalidTimestamps || clockDiscontinuity) return { gaps, wordWpms, discardedIntervals, invalidTimestamps, clockDiscontinuity }
  for (const e of [...events].sort((a, b) => a.ts - b.ts)) {
    const input = singleCharacterInput(e)
    if (!input) { previous = null; closeWord(); continue }
    const { text, from } = input
    if (previous) {
      const gap = e.ts - previous.ts
      const adjacent = from == null || previous.from == null || from === previous.from + 1
      const repeat = text === previous.text && gap < 40
      if (previous.sessionId === e.sessionId && adjacent && gap >= 1 && gap <= 10_000 && !repeat) gaps.push(gap)
      else { discardedIntervals++; closeWord() }
    }
    if (/\s/.test(text)) closeWord()
    else { if (!wordChars) wordStart = e.ts; wordChars++; wordEnd = e.ts }
    previous = { ts: e.ts, text, from, sessionId: e.sessionId }
  }
  closeWord()
  return { gaps, wordWpms, discardedIntervals, invalidTimestamps, clockDiscontinuity }
}

/** The Typing automation headline. Shared by the instructor panel and the
 * pilot audit scripts so the two cannot drift. It names the check, not a
 * measurement: the flag can fire on regular keystroke timing OR on a
 * repeated delay before spaces at otherwise human-range variability, so
 * "unusually regular" is not true of every fire. */
export const TYPING_AUTOMATION_STATUS = {
  unavailable: 'Insufficient evidence',
  fired: 'Typing timing matched an automation check',
  notFired: 'No automation check triggered',
} as const

type AutomationFlag = { fired: boolean; suppressedReason?: string; features?: Record<string, number> }

export function typingAutomationStatus(flag: AutomationFlag): string {
  if (flag.suppressedReason) return TYPING_AUTOMATION_STATUS.unavailable
  return flag.fired ? TYPING_AUTOMATION_STATUS.fired : TYPING_AUTOMATION_STATUS.notFired
}

/** Which kinds of evidence raised a fired flag, so the report describes what
 * was actually seen. `regularity`: the cadence score itself fired, or the
 * word-rhythm pattern did. `spaceDelay`: the repeated pre-space delay
 * pattern did. A record without `baselineFired` (older computed results)
 * that fired with no pattern can only have fired on the cadence score. */
export function typingAutomationEvidence(flag: AutomationFlag, patternKinds: readonly string[]): { regularity: boolean; spaceDelay: boolean } {
  if (!flag.fired || flag.suppressedReason) return { regularity: false, spaceDelay: false }
  const baseline = flag.features?.baselineFired
  const regularity = baseline === 1 || patternKinds.includes('uniform_word_rhythm') || (baseline === undefined && patternKinds.length === 0)
  return { regularity, spaceDelay: patternKinds.includes('repeated_space_delay') }
}

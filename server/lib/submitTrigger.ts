/**
 * How a timed attempt was handed in, derived when it is read (no stored flag).
 *
 *   sweeper  the deadline sweeper sealed it (submissions.autoSubmitted)
 *   time     the student's page handed it in by itself when the countdown
 *            reached zero: a timed attempt, submitted by the page (not the
 *            sweeper) at or after its deadline less a small clock skew
 *   manual   the student pressed Submit with time left (or an untimed attempt)
 *
 * The page's own reason ('manual' or 'time') is never sent to the server, so
 * "time" is read from the timing alone: a student who presses Submit in the
 * last TIME_UP_SKEW_MS also reads as "time". autoSubmitted keeps its meaning
 * (the sweeper only); the heavy worker relies on it to skip the replay check.
 * Used by the instructor routes and the exports only.
 */
import { TIME_UP_SKEW_MS } from '../../src/lib/timeUpSkew'

export { TIME_UP_SKEW_MS }

export type SubmitTriggerInput = {
  deadlineAt: Date | string | null | undefined
  submittedAt: Date | string | null | undefined
  /** null/undefined = no submission row. */
  autoSubmitted: boolean | null | undefined
}

const ms = (v: Date | string | null | undefined): number | null => {
  if (v == null) return null
  const t = new Date(v).getTime()
  return Number.isFinite(t) ? t : null
}

/** True when the page handed a timed attempt in as its time ran out. */
export function timeUp(s: SubmitTriggerInput): boolean {
  const deadline = ms(s.deadlineAt)
  const submitted = ms(s.submittedAt)
  if (deadline === null || submitted === null) return false
  if (s.autoSubmitted !== false) return false // no submission row, or the sweeper sealed it
  return submitted >= deadline - TIME_UP_SKEW_MS
}

/** manual | time | sweeper, or '' while the attempt is not submitted. */
export function submitTrigger(s: SubmitTriggerInput): 'manual' | 'time' | 'sweeper' | '' {
  if (ms(s.submittedAt) === null) return ''
  if (s.autoSubmitted === true) return 'sweeper'
  return timeUp(s) ? 'time' : 'manual'
}

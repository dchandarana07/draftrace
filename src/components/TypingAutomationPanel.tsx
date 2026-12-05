import type { TypeDetection } from '../lib/typeDetection'
import type { SessionMetrics } from '../lib/sessionMetrics'
import { typingAutomationEvidence, typingAutomationStatus } from '../lib/typingCadence'
import { AUTOMATION_PATTERN_LIMITS } from '../lib/automationPatterns'
import { DisclosureButton, usePanelExpanded } from './PanelDisclosure'

const REASONS: Record<string, string> = {
  insufficient_data: 'Too few usable typing intervals or words for this assessment.',
  too_short: 'The recorded writing period is too short for this assessment.',
  typing_minimal: 'Too little of the recorded text was entered through typing.',
  paste_heavy: 'Most recorded input arrived through other sources; typing evidence is limited.',
  batched_or_chunked_input: 'Input arrived in chunks. This can happen with dictation, IME or editor batching.',
  invalid_timestamps: 'Some recorded times are invalid, so timing cannot be assessed.',
  // hasClockDiscontinuity sees only recorded times and sequence numbers, not a
  // clock: name what was measured, and a cause only as one example.
  clock_discontinuity: 'Timing cannot be assessed for this recording: within one browser tab, some edits carry earlier times than edits recorded before them, or two edits share a sequence number. The device clock being set back during the session is one way this happens. The gaps between edits are not reliable, so no timing finding is made either way.',
}

export function TypingAutomationPanel({ detection, session, onReplay, firstTs }: {
  detection: TypeDetection
  session: SessionMetrics
  onReplay: (ts?: number) => void
  firstTs?: number
}) {
  const flag = detection.scripted
  const unavailable = Boolean(flag.suppressedReason)
  const analysis = detection.automation
  const patterns = analysis?.patterns ?? []
  // The headline names the check, not a cause and not a measurement: the
  // flag fires on regular keystroke timing OR on a repeated pre-space delay
  // in a record whose overall timing can be as variable as a human's (the
  // Markov humanizer). The body then says which of the two was seen.
  const status = typingAutomationStatus(flag)
  const seen = typingAutomationEvidence(flag, patterns.map(p => p.kind))
  const firedBody = [
    seen.regularity && 'The gaps between recorded edits are more regular than is typical of typing by hand on a physical keyboard.',
    seen.spaceDelay && 'The delay before spaces was repeatedly much longer than the delay between letters, and unusually consistent from word to word.',
    seen.spaceDelay && !seen.regularity && 'The overall keystroke timing did not meet the regular-timing check.',
    'Typing scripts can produce this, and so can some assistive input methods and unusually steady typists. This is an additional review flag; it does not change the submission’s authorship or attribution assessment.',
  ].filter(Boolean).join(' ')
  // The caveat names the same evidence the body does: a fire on the space
  // delay alone found no regular timing, so it must not say assistive input
  // "can produce regular timing". The repo has no measured assistive input for
  // either check, so both sentences stay at "can" / "may".
  const assistiveNote = [
    seen.regularity && 'Dwell and switch-scanning on-screen keyboards, eye-gaze typing, and voice or prediction tools that enter text as keystrokes can produce regular timing.',
    seen.spaceDelay && `${seen.regularity ? 'They' : 'Dwell and switch-scanning on-screen keyboards, eye-gaze typing, and word-prediction or voice tools that enter text as keystrokes'} may also leave a consistent pause before spaces, for example where the space key takes longer to reach or a tool enters a word and then a space. This check has not been measured on assistive input.`,
  ].filter(Boolean).join(' ')
  const fmt = (v: number | undefined, digits = 2) => v == null || v < 0 || !Number.isFinite(v) ? 'Unavailable' : v.toFixed(digits)
  const offset = (ts: number) => {
    const seconds = Math.max(0, Math.round((ts - (firstTs ?? ts)) / 1000))
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  }
  // Collapsed by default: a one-line status, plus — whenever the check fired —
  // what it saw and the assistive-input caveat, which must never sit behind a
  // click. The patterns and the evidence table open on request.
  const [expanded, toggle] = usePanelExpanded('typing-automation')
  const limits = (
    <p className="mt-2 max-w-3xl text-xs leading-relaxed text-slate-600 dark:text-slate-400">
      {unavailable ? REASONS[flag.suppressedReason!] ?? 'This recording cannot support a timing assessment.' : flag.fired
        ? firedBody
        : 'The measured timing did not trigger these checks. Other scripts, replayed human timing and some mixed sessions can still pass them.'}
      {' '}This does not establish whether a human or a bot typed the text, or who authored it.
    </p>
  )
  return (
    <section aria-labelledby="typing-automation-heading" className="mb-5 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-56">
          <h2 id="typing-automation-heading" className="text-sm font-semibold text-slate-800 dark:text-slate-100">Typing automation</h2>
          <p className={`mt-1 text-sm font-medium ${flag.fired ? 'text-amber-700 dark:text-amber-300' : 'text-slate-600 dark:text-slate-300'}`}>{status}</p>
          {flag.fired && <p role="note" className="mt-1 max-w-2xl text-xs leading-relaxed text-slate-700 dark:text-slate-200">
            <span className="font-semibold">Assistive input can produce similar timing.</span> {assistiveNote} Check for an accommodation, or ask the student how they wrote, before reading anything into this.
          </p>}
          {flag.fired && limits}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <DisclosureButton expanded={expanded} onToggle={toggle} controls="typing-automation-body" what="typing automation details" />
          <button type="button" onClick={() => onReplay()} className="rounded-md border border-slate-200 px-3 py-2 text-xs font-medium text-indigo-600 hover:bg-slate-50 dark:border-slate-700 dark:text-indigo-300 dark:hover:bg-slate-800">Inspect recording</button>
        </div>
      </div>
      <div id="typing-automation-body" hidden={!expanded}>
      {!flag.fired && limits}
      {patterns.length > 0 && <ul className="mt-3 space-y-2">
        {patterns.map(pattern => <li key={pattern.kind} className="rounded-lg border border-amber-200 bg-amber-50/50 px-3 py-2 dark:border-amber-900 dark:bg-amber-950/20">
          <p className="text-xs font-semibold text-amber-800 dark:text-amber-200">{pattern.title}</p>
          <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">{pattern.explanation}</p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Pattern in {pattern.matchingWindows} of {pattern.totalWindows} non-overlapping groups of 20 {pattern.kind === 'uniform_word_rhythm' ? 'usable words' : 'space intervals'}.</p>
          <button type="button" onClick={() => onReplay(pattern.startTs)} className="mt-2 text-xs font-medium text-amber-900 underline underline-offset-2 dark:text-amber-200">
            Inspect {pattern.scope === 'passage' ? 'this passage' : 'supporting recording'}{firstTs != null ? ` · ${offset(pattern.startTs)}–${offset(pattern.endTs)}` : ''}
          </button>
        </li>)}
      </ul>}
      {!unavailable && analysis && !analysis.eligible && <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">Limited coverage: not enough uninterrupted words for the additional humanized-script checks. The basic cadence check still ran.</p>}
      <details className="mt-3 border-t border-slate-100 pt-3 dark:border-slate-800">
        <summary className="cursor-pointer text-xs font-medium text-slate-600 dark:text-slate-300">Evidence and limitations · experimental</summary>
        <dl className="mt-3 grid grid-cols-2 gap-4 text-xs sm:grid-cols-3">
          {[
            ['Pattern-check intervals', fmt(analysis?.features.intervals, 0)],
            ['Pattern-check timing variability (CV)', fmt(analysis?.features.motorCV ?? undefined)],
            ['Within-word timing variability', fmt(analysis?.features.withinWordCV ?? undefined)],
            ['Word-to-word pace variability', fmt(analysis?.features.wordPaceCV ?? undefined)],
            ['Space delay / letter delay', analysis?.features.spaceRatio == null ? 'Unavailable' : `${fmt(analysis.features.spaceRatio)}×`],
            ['Space-delay variability (CV)', fmt(analysis?.features.spaceCV ?? undefined)],
            ['Basic cadence variability (CV)', fmt(flag.features.motorCV)],
            ['Most repeated timing bucket', flag.features.modeShare == null ? 'Unavailable' : `${fmt(flag.features.modeShare * 100, 1)}%`],
            ['Mean typing burst', `${session.pBurstMeanChars} characters`],
            ['Pauses before input (2s–3min)', String(session.planningPauses)],
            ['Deleting edits (incl. undo / redo)', String(session.revisions)],
          ].map(([label, value]) => <div key={label}><dt className="text-slate-500 dark:text-slate-400">{label}</dt><dd className="mt-1 font-medium tabular-nums text-slate-800 dark:text-slate-200">{value}</dd></div>)}
        </dl>
        <p className="mt-3 text-xs leading-relaxed text-slate-500 dark:text-slate-400">CV measures timing spread relative to its average; lower values mean more regular intervals. Pattern-check timing uses adjacent edits with no cursor jump and gaps of at most one second; the basic cadence check uses a separate interval sample. The timing bucket groups intervals to the nearest 5 milliseconds. Word pace uses average time per letter, so word length does not automatically create variation. Space delay compares the interval before a space with letter-to-letter intervals. Burst and deletion counts describe the writing process; they do not independently identify automation. Pauses are gaps before an input edit and may include reading or inactivity; breaks of three minutes or longer are excluded. Deleting edits are the same count as the report’s Deleting edits: each typed edit that left the text shorter, and each undo or redo, counts once, so they are not a Backspace count; Revision detail groups nearby deletions into revisions.</p>
        <p className="mt-2 text-xs leading-relaxed text-slate-500 dark:text-slate-400">Recorded times belong to document edits, not physical key presses and releases. Key hold time and overlapping key presses were not collected. The additional rules were developed against known bot families and evaluated on separate human participants; they do not cover every script. The within-word timing rule applies only when the typical interval is under {AUTOMATION_PATTERN_LIMITS.wordRhythmMaxMedianMs} milliseconds; at slower speeds, regular timing must be corroborated by a second feature in the basic cadence check. The space-delay rule applies at any speed, so slow input whose space key steadily takes longer to reach than letters, as with some switch-scanning or one-finger input, can match it. Steady typists and assistive input can resemble automation. This assessment is not a probability of bot use.</p>
        {analysis && <p className="mt-2 text-[11px] text-slate-500 dark:text-slate-400">Assessment version: {analysis.version}</p>}
      </details>
      </div>
    </section>
  )
}

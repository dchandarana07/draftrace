/**
 * "This student vs the class" — each metric as the student's value plotted over
 * the assignment's IQR band (p25–p75) with a median tick. Neutral by default;
 * amber only for unusually low active time, so it directs attention without
 * pre-judging. Words typed is never amber: it leaves out pasted and Ask AI
 * text, so a student who used the sanctioned assistant or cited sources reads
 * low there for an allowed reason.
 * Uses the median + IQR (robust to the few copy-paste outliers a mean would skew).
 *
 * The paste band is context only and is never highlighted: the server figure
 * (server/lib/cohort.ts) is the share of inserted characters that arrived in
 * ANY paste or drop event — a student moving their own paragraph and a cited
 * quotation count the same as an uncited external paste. The report's
 * "Uncited paste" category is the concern signal, not this number.
 */
import { fmtDuration } from '../lib/aggregate'
import type { CohortStats, CohortMetric } from '../lib/api'
import { sharePct } from '../lib/verdict'
import { tooFewForClassComparison } from '../lib/cohortPrivacy'

const fmtMs = (v: number) => fmtDuration(Math.round(v))
const fmtWords = (v: number) => `${Math.round(v).toLocaleString()}`
const fmtPct = (v: number) => `${sharePct(v)}%`

function Band({
  label,
  m,
  fmt,
  highlight,
  note,
}: {
  label: string
  m: CohortMetric
  fmt: (v: number) => string
  /** 'low' = amber when below the class's middle half; 'never' = context only. */
  highlight: 'low' | 'never'
  note?: string
}) {
  const max = Math.max(m.p75, m.you, m.p50, 1) * 1.12
  const pos = (v: number) => `${Math.min(100, Math.max(0, (v / max) * 100))}%`
  const concerning = highlight === 'low' && m.you < m.p25
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-x-3 text-[11px]">
        <span className="text-slate-600 dark:text-slate-400" title={note}>{label}</span>
        <span className="tabular-nums">
          <span
            className={
              concerning
                ? 'font-semibold text-amber-700 dark:text-amber-300'
                : 'font-medium text-slate-700 dark:text-slate-200'
            }
          >
            {fmt(m.you)}
          </span>
          <span className="text-slate-600 dark:text-slate-400"> · class {fmt(m.p50)}</span>
        </span>
      </div>
      <span className="sr-only">{`Class median ${fmt(m.p50)}, middle 50% ${fmt(m.p25)}–${fmt(m.p75)}.`}</span>
      <div aria-hidden className="relative mt-1 h-2 rounded-full bg-slate-100 dark:bg-slate-800">
        {/* IQR band p25–p75 */}
        <div
          className="absolute inset-y-0 rounded-full bg-slate-300 dark:bg-slate-600"
          style={{ left: pos(m.p25), width: `calc(${pos(m.p75)} - ${pos(m.p25)})` }}
        />
        {/* median tick */}
        <div
          className="absolute -inset-y-0.5 w-0.5 bg-slate-500 dark:bg-slate-300"
          style={{ left: pos(m.p50) }}
        />
        {/* this student */}
        <div
          className={`absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow dark:border-slate-900 ${
            concerning ? 'bg-amber-500' : 'bg-violet-600'
          }`}
          style={{ left: pos(m.you) }}
          title={`This student: ${fmt(m.you)} · class median ${fmt(m.p50)} (middle 50%: ${fmt(m.p25)}–${fmt(m.p75)})`}
        />
      </div>
      {note && <p className="mt-1 text-[11px] leading-snug text-slate-500 dark:text-slate-400">{note}</p>}
    </div>
  )
}

export function CohortCompare({ cohort, state, onRetry }: {
  cohort: CohortStats | null
  /** Load state from the report; omitted = treat a null cohort as nothing to show. */
  state?: 'loading' | 'ready' | 'error'
  onRetry?: () => void
}) {
  if (!cohort && state === 'loading') {
    return <div aria-hidden className="mt-3 h-24 animate-pulse rounded-xl bg-slate-100 dark:bg-slate-800" />
  }
  if (!cohort && state === 'error') {
    return (
      <p role="status" className="mt-3 rounded-lg border border-dashed border-slate-200 px-3 py-2 text-[11px] text-slate-500 dark:border-slate-700 dark:text-slate-400">
        The class comparison could not be loaded.{' '}
        {onRetry && (
          <button type="button" onClick={onRetry} className="font-medium text-indigo-700 underline-offset-2 hover:underline dark:text-indigo-300">
            Try again
          </button>
        )}
      </p>
    )
  }
  if (!cohort) return null
  if (!cohort.available) {
    const msg =
      cohort.reason === 'too-few'
        ? tooFewForClassComparison(cohort.n)
        : cohort.reason === 'no-assignment'
          ? 'Not linked to an assignment — class comparison needs an assignment to group by.'
          : cohort.reason === 'metrics-pending'
            ? 'This attempt’s numbers are still being worked out. Reload in a minute to compare it with the class.'
            : null
    if (!msg) return null
    return (
      <p className="mt-3 rounded-lg border border-dashed border-slate-200 px-3 py-2 text-[11px] text-slate-500 dark:border-slate-700 dark:text-slate-400">
        {msg}
      </p>
    )
  }
  return (
    <section className="mt-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
          This student vs class
        </h3>
        <span className="text-[11px] text-slate-600 dark:text-slate-400">{cohort.n} submissions</span>
      </div>
      <div className="mt-3 space-y-3">
        <Band label="Active time" m={cohort.metrics.activeMs} fmt={fmtMs} highlight="low" />
        <Band
          label="Words typed (incl. later deleted)"
          m={cohort.metrics.typedWords}
          fmt={fmtWords}
          highlight="never"
          note="Typed characters ÷ 5, including text later deleted. Pasted and Ask AI text are not counted, so a student who used Ask AI or cited sources reads lower here. Not a measure of effort."
        />
        <Band
          label="Paste and drop events (share of inserted text)"
          m={cohort.metrics.pastePct}
          fmt={fmtPct}
          highlight="never"
          note="Counts every paste, including a student moving their own text and cited pastes. Not a measure of uncited or outside text."
        />
      </div>
    </section>
  )
}

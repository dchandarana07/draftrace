/**
 * Versus — this student in context, on the report's Comparisons tab: the coarse
 * picture (per-category vs class, incl. deleted content) sits on top of that
 * tab; the fine-grained comparisons (this student across their submissions,
 * see StudentHistory.tsx, and the whole-process cohort) sit behind the
 * Details expander.
 *
 * Band rows follow the professor's layout note: label in column 1, the band
 * on the SAME row in column 2 — never label-above-bar — and each row is
 * tinted by its category color. The two paste categories read as one family
 * ("Pasted") with cited / no-source sub-rows.
 */
import { useCallback, useEffect, useState } from 'react'
import { api, type CategoryMetricsRow } from '../lib/api'
import { CohortCompare } from './CohortCompare'
import { StudentHistoryView } from './StudentHistory'
import { historyOlderEngineNote } from '../lib/studentHistory'
import { tooFewForClassComparison } from '../lib/cohortPrivacy'
import type { CohortStats } from '../lib/api'
import { DEFAULT_POLICY, sharePct, type AssignmentPolicy } from '../lib/verdict'
import { versusConcern } from './reportEvidence'
import { CATEGORY_META, type Category } from '../lib/categories'
import { useRevealProgress } from '../hooks/useCountUp'

export type VersusData = Awaited<ReturnType<typeof api.instructorVersus>>

/** Waits before retrying a "metrics are not ready yet" answer. */
export const VERSUS_RETRY_MS = [3_000, 8_000, 20_000]

/** True for the versus route's "this attempt's numbers are still being
 *  worked out" answer (503 metrics_incomplete), which a short wait fixes. */
export function versusNotReady(err: unknown): boolean {
  const e = err as { status?: number; code?: string } | null
  return e?.code === 'metrics_incomplete' || e?.status === 503
}

export function useVersusData(sessionId: string): {
  data: VersusData | null
  error: string | null
  /** An automatic retry is scheduled (metrics not ready yet). */
  retrying: boolean
  /** Load again now (the "Try again" button). */
  retry: () => void
} {
  const [data, setData] = useState<VersusData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [manual, setManual] = useState(0)
  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    setData(null)
    setError(null) // clear any stale error from a previously-viewed session
    setRetrying(false)
    if (!sessionId) return
    api
      .instructorVersus(sessionId)
      .then((d) => {
        if (!cancelled) setData(d)
      })
      .catch((err) => {
        if (cancelled) return
        setError((err as Error).message)
        const wait = VERSUS_RETRY_MS[attempt]
        if (versusNotReady(err) && wait != null) {
          setRetrying(true)
          timer = setTimeout(() => { if (!cancelled) setAttempt((n) => n + 1) }, wait)
        }
      })
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [sessionId, attempt, manual])
  // A manual retry starts the backoff over. (The report remounts per
  // session, so a new session starts at attempt 0 too.)
  const retry = useCallback(() => {
    setAttempt(0)
    setManual((n) => n + 1)
  }, [])
  return { data, error, retrying, retry }
}

function byCategory(rows: CategoryMetricsRow[]): Map<string, CategoryMetricsRow> {
  return new Map(rows.map((r) => [r.category, r]))
}

/** Display labels inside the versus block (the "Pasted" family is grouped). */
const ROW_LABEL: Record<Category, string> = {
  typed: 'Typed',
  internal_ai: 'Ask AI',
  external_attributed: 'Cited paste',
  external_unattributed: 'Uncited paste',
  residual: 'Earlier / unknown',
}

// ── Coarse: the 4 category bands + deleted content ──────────────────────────

export function VersusCoarse({ data, policy = DEFAULT_POLICY }: {
  data: VersusData
  /** The assignment's review policy: an uncited-paste row is amber only from
   *  its first review band up, the same threshold the header uses. */
  policy?: Pick<AssignmentPolicy, 'borderlineAt'>
}) {
  const [variant, setVariant] = useState<VersusVariant>('rail')
  const mineBy = byCategory(data.mine)
  const classBy = new Map((data.class ?? []).map((c) => [c.category, c]))
  if (!data.class) {
    return (
      <p className="text-[11px] text-slate-600 dark:text-slate-400">
        {tooFewForClassComparison()}
      </p>
    )
  }
  const band = (c: Category, opts?: { del?: boolean; indent?: boolean }) => {
    const mine = mineBy.get(c)
    const cls = classBy.get(c)
    if (opts?.del) {
      const you = mine?.deletedChars ?? 0
      const p75 = cls?.del_p75 ?? 0
      if (you === 0 && p75 === 0) return null
      return (
        <CategoryBand
          key={`del-${c}`}
          category={c}
          label={`Deleted · ${ROW_LABEL[c].toLowerCase()}`}
          unit="ch"
          variant={variant}
          you={you}
          p25={cls?.del_p25 ?? 0}
          p50={cls?.del_p50 ?? 0}
          p75={p75}
          concernRule="deleted"
          policy={policy}
        />
      )
    }
    if (c === 'residual' && (mine?.words ?? 0) === 0) return null
    return (
      <CategoryBand
        key={c}
        category={c}
        label={ROW_LABEL[c]}
        indent={opts?.indent}
        mode="pct"
        variant={variant}
        you={mine?.pct ?? 0}
        p25={cls?.pct_p25 ?? 0}
        p50={cls?.pct_p50 ?? 0}
        p75={cls?.pct_p75 ?? 0}
        words={mine?.words ?? 0}
        policy={policy}
      />
    )
  }
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-2 pb-1">
        {/* View toggle: distribution rail (default) ↔ the original dumbbell. */}
        <div className="inline-flex rounded-md border border-slate-200 p-0.5 dark:border-slate-700">
          {(['rail', 'dumbbell'] as VersusVariant[]).map((v) => (
            <button
              key={v}
              type="button"
              onClick={() => setVariant(v)}
              title={
                v === 'rail'
                  ? 'Distribution: where this submission falls in the class spread'
                  : 'Dumbbell: this submission vs. the class median'
              }
              className={`rounded px-2 py-0.5 text-[11px] font-medium transition ${
                variant === v
                  ? 'bg-slate-800 text-white dark:bg-slate-200 dark:text-slate-900'
                  : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
              }`}
            >
              {v === 'rail' ? 'Distribution' : 'Dumbbell'}
            </button>
          ))}
        </div>
        <div aria-hidden className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-600 dark:text-slate-400">
          {variant === 'rail' ? (
            <>
              <span className="inline-flex items-center gap-1">
                <span className="inline-block h-2 w-4 rounded-full bg-slate-300 dark:bg-slate-600" />
                middle 50%
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="inline-block h-3 w-[2px] bg-slate-500 dark:bg-slate-300" />
                median
              </span>
            </>
          ) : (
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-2.5 w-2.5 rounded-full border-2 border-slate-400 bg-white dark:bg-slate-900" />
              class median
            </span>
          )}
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-3 w-3 rounded-full border-2 border-white bg-slate-500 shadow dark:border-slate-900" />
            this submission
          </span>
        </div>
      </div>
      {band('typed')}
      {band('internal_ai')}
      <p className="pt-1.5 pb-0.5 text-[11px] font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-400">
        Pasted
      </p>
      {band('external_attributed', { indent: true })}
      {band('external_unattributed', { indent: true })}
      {band('residual')}
      {(['typed', 'internal_ai', 'external_attributed', 'external_unattributed'] as Category[]).some(
        (c) => band(c, { del: true }) !== null,
      ) && (
        <p className="pt-1.5 pb-0.5 text-[11px] font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-400">
          Deleted content
        </p>
      )}
      {(['typed', 'internal_ai', 'external_attributed', 'external_unattributed'] as Category[]).map(
        (c) => band(c, { del: true }),
      )}
    </div>
  )
}

// ── Fine: this student across submissions + whole-process cohort ───────────

export function VersusFine({ data, cohort, cohortState, onRetryCohort }: {
  data: VersusData
  cohort: CohortStats | null
  cohortState?: 'loading' | 'ready' | 'error'
  onRetryCohort?: () => void
}) {
  // Which history columns' words and shares come from an older engine.
  const olderNote = data.history ? historyOlderEngineNote(data.history.entries) : null
  return (
    <div className="space-y-4">
      <section aria-labelledby="student-history-heading">
        <h4 id="student-history-heading" className="pb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
          This student across submissions
        </h4>
        <StudentHistoryView history={data.history} />
        {olderNote && (
          <p className="mt-2 text-[11px] leading-snug text-slate-500 dark:text-slate-400">{olderNote}</p>
        )}
      </section>
      <CohortCompare cohort={cohort} state={cohortState} onRetry={onRetryCohort} />
    </div>
  )
}

// ── One band row: label | band | numbers, tinted by category ────────────────

export type VersusVariant = 'dumbbell' | 'rail'

function CategoryBand({
  category,
  label,
  indent,
  unit = 'w',
  mode = 'count',
  variant = 'rail',
  you,
  p25,
  p50,
  p75,
  words,
  concernRule,
  policy = DEFAULT_POLICY,
}: {
  category: Category
  label: string
  indent?: boolean
  unit?: string
  /** 'pct' = compose-share emphasis (you/p* are 0..1 fractions); 'count' = raw words/chars. */
  mode?: 'pct' | 'count'
  /** How to draw the class comparison: 'dumbbell' (median vs you) or 'rail'
   *  (bullet chart with the class IQR band). Instructor-toggleable. */
  variant?: VersusVariant
  you: number
  p25: number
  p50: number
  p75: number
  /** Raw word count shown as a small secondary detail in pct mode. */
  words?: number
  concernRule?: 'deleted'
  policy?: Pick<AssignmentPolicy, 'borderlineAt'>
}) {
  const meta = CATEGORY_META[category]
  // In pct mode everything is a 0..1 fraction; floor the axis at 5% so an
  // all-zero row doesn't divide by ~0.
  const floor = mode === 'pct' ? 0.05 : 1
  const max = Math.max(p75, you, p50, floor) * 1.12
  const reveal = useRevealProgress(600)
  const pos = (v: number) => `${Math.min(100, Math.max(0, (v / max) * 100 * reveal))}%`
  // Same rounding words as the report header: never 0% or 100% for a share
  // that is neither (sharePct).
  const pct = (v: number) => `${sharePct(v)}%`
  // Only uncited paste is ever amber, and only from the assignment's first
  // review band up (versusConcern): sanctioned channels and a typed share
  // below the class never are, so this tab cannot contradict the header.
  // For deletions, a spike of deleted UNCITED paste is the bad-actor pattern
  // (paste, panic, mass-delete); the rest is just revision.
  const concerning = versusConcern(category, concernRule, { you, p75 }, policy)
  // Where this submission sits relative to the class distribution (the middle
  // 50% = p25–p75). Honest with quartile-only data: below / within / above.
  const posBucket = you > p75 ? 'above typical' : you >= p25 ? 'within typical' : 'below typical'
  // The row's full reading, for the mouse (title) and for screen readers
  // (the bar itself is drawn shapes with no text).
  const reading = mode === 'pct'
    ? `This submission: ${pct(you)} of the document by characters (${(words ?? 0).toLocaleString()}w) — ${posBucket} · class median ${pct(p50)}, middle 50% ${pct(p25)}–${pct(p75)}`
    : `This submission: ${you.toLocaleString()}${unit} — ${posBucket} · class median ${Math.round(p50)}${unit}, middle 50% ${Math.round(p25)}–${Math.round(p75)}${unit}`
  return (
    <div
      className={`grid grid-cols-[108px_1fr_auto] items-center gap-2.5 rounded-md px-2 py-1.5 ${indent ? 'ml-3' : ''}`}
      style={{ backgroundColor: meta.bg.replace(/[\d.]+\)$/, '0.07)') }}
    >
      <span
        className="inline-flex items-center gap-1.5 truncate text-[11px] text-slate-600 dark:text-slate-300"
        title={meta.label}
      >
        <span
          className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm"
          style={{ backgroundColor: meta.color }}
        />
        {label}
      </span>
      {/* Two views the instructor can toggle between: the dumbbell (this vs the
          class median, joined by a connector) and the distribution rail (a
          bullet chart showing where this submission falls in the class spread). */}
      <div className="relative h-4" title={reading}>
        <span className="sr-only">{`${label}. ${reading}.`}</span>
        <div className="absolute inset-x-0 top-1/2 h-2 -translate-y-1/2 rounded-full bg-slate-100 dark:bg-slate-800" />
        {variant === 'rail' ? (
          <>
            {/* class middle 50% (IQR) — where most of the class lives */}
            <div
              className="absolute top-1/2 h-2 -translate-y-1/2 rounded-full"
              style={{
                left: pos(p25),
                width: `calc(${pos(p75)} - ${pos(p25)})`,
                backgroundColor: meta.color,
                opacity: 0.24,
              }}
            />
            {/* class median tick */}
            <div
              className="absolute top-1/2 h-3 w-[2px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-slate-500 dark:bg-slate-300"
              style={{ left: pos(p50) }}
            />
          </>
        ) : (
          <>
            {/* faint class interquartile range */}
            <div
              className="absolute top-1/2 h-2 -translate-y-1/2 rounded-full bg-slate-200/80 dark:bg-slate-700/70"
              style={{ left: pos(p25), width: `calc(${pos(p75)} - ${pos(p25)})` }}
            />
            {/* connector from class median to this submission */}
            <div
              className="absolute top-1/2 h-[2.5px] -translate-y-1/2 rounded-full"
              style={{
                left: pos(Math.min(p50, you)),
                width: `calc(${pos(Math.max(p50, you))} - ${pos(Math.min(p50, you))})`,
                backgroundColor: concerning ? '#f59e0b' : meta.color,
                opacity: 0.45,
              }}
            />
            {/* class median: hollow grey dot */}
            <div
              className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-slate-400 bg-white dark:border-slate-500 dark:bg-slate-900"
              style={{ left: pos(p50) }}
            />
          </>
        )}
        {/* this submission */}
        <div
          className="absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow dark:border-slate-900"
          style={{ left: pos(you), backgroundColor: concerning ? '#f59e0b' : meta.color }}
        />
      </div>
      {mode === 'pct' ? (
        // Percentage leads (the share of the document); raw words + class median
        // are the small print underneath.
        <span className="min-w-[58px] text-right tabular-nums leading-tight">
          <span
            className={`block text-[15px] font-bold ${
              concerning ? 'text-amber-700 dark:text-amber-300' : 'text-slate-800 dark:text-slate-100'
            }`}
          >
            {pct(you)}
          </span>
          <span className="block text-[11px] text-slate-600 dark:text-slate-400">
            class {pct(p50)}
            {words != null && words > 0 ? ` · ${words.toLocaleString()}w` : ''}
          </span>
        </span>
      ) : (
        <span className="text-right text-[11px] tabular-nums">
          <span
            className={
              concerning
                ? 'font-semibold text-amber-700 dark:text-amber-300'
                : 'font-medium text-slate-700 dark:text-slate-200'
            }
          >
            {you.toLocaleString()}
            {unit}
          </span>
          <span className="text-slate-600 dark:text-slate-400"> · class {Math.round(p50).toLocaleString()}{unit}</span>
        </span>
      )}
    </div>
  )
}

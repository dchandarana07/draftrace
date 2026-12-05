import type { ParagraphMetrics } from '../lib/paragraphMetrics'
import { fmtDuration } from '../lib/aggregate'
import { CATEGORY_META, CATEGORY_ORDER, type Category } from '../lib/categories'
import { paragraphSummary } from './reportEvidence'

type Props = {
  metrics: ParagraphMetrics
  /** Characters of this paragraph per category (the same count as the
   *  per-paragraph table and the donut). Drives the shares and the summary. */
  composition?: Record<Category, number>
  /** Category of the exact segment under the cursor (Type Flow hover). */
  category?: Category | null
  x: number
  y: number
}

export function ParagraphTooltip({ metrics, composition, category, x, y }: Props) {
  const summary = paragraphSummary(composition)
  const total = composition ? CATEGORY_ORDER.reduce((n, c) => n + composition[c], 0) : 0
  const shares = composition && total > 0
    ? CATEGORY_ORDER.filter((c) => composition[c] > 0).map((c) => ({ c, pct: Math.round((composition[c] / total) * 100) }))
    : []
  // Clamp tooltip to the viewport so it doesn't run off-screen.
  const top = Math.min(y + 16, window.innerHeight - 220)
  const left = Math.min(x + 14, window.innerWidth - 280)
  return (
    <aside
      role="tooltip"
      className="pointer-events-none fixed z-50 w-[260px] rounded-lg border border-slate-200 bg-white p-3 text-[12px] shadow-xl dark:border-slate-700 dark:bg-slate-900"
      style={{ top, left }}
    >
      {category && (
        <p className="mb-2 flex items-center gap-1.5 border-b border-slate-100 pb-2 text-[11px] font-semibold dark:border-slate-800">
          <span
            className="inline-block h-2.5 w-2.5 rounded-sm"
            style={{ backgroundColor: CATEGORY_META[category].color }}
          />
          <span style={{ color: CATEGORY_META[category].color }}>
            {CATEGORY_META[category].label}
          </span>
        </p>
      )}
      <dl className="space-y-1.5">
        {shares.map(({ c, pct }) => (
          <Row key={c} label={CATEGORY_META[c].short} value={`${pct === 0 ? '<1' : pct}%`} />
        ))}
        <Row label="Typing edits" value={metrics.keystrokeCount.toLocaleString()} />
        <Row label="Deleting edits" value={String(metrics.revisionCount)} />
        {/* Not the side panel's "Pauses ≥2 s": this counts typing in this
            paragraph that came 2 s or more after its previous edit here, with
            no 3-minute cap, so breaks and time spent writing other
            paragraphs count too (paragraphMetrics pausesPlanning). */}
        <Row label="Gaps ≥2 s between edits here" value={String(metrics.pausesPlanning)} />
        <Row label="Active time" value={fmtDuration(metrics.activeMs)} />
        {metrics.hasAttributedSource && <Row label="Source attributed" value="yes" muted />}
      </dl>
      <p className="mt-2 border-t border-slate-200 pt-2 text-[11px] italic leading-snug text-slate-500 dark:border-slate-700 dark:text-slate-400">
        {summary}
      </p>
    </aside>
  )
}

function Row({
  label,
  value,
  warn,
  muted,
}: {
  label: string
  value: string
  warn?: boolean
  muted?: boolean
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <dt className="text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400">
        {label}
      </dt>
      <dd
        className={`tabular-nums ${
          warn
            ? 'font-semibold text-amber-700 dark:text-amber-300'
            : muted
              ? 'text-slate-400'
              : 'text-slate-800 dark:text-slate-100'
        }`}
      >
        {value}
      </dd>
    </div>
  )
}

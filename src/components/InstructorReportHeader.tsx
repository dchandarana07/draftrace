/**
 * DraftTrace report summary — the coarse, always-visible verdict: interactive
 * donut, category cards, the category table (count · share with a
 * words⇄sentences unit toggle, persisted per user), deleted column, and a
 * neutral session-facts strip. Fine-grained process metrics (active time,
 * pace, pauses) live behind the Details expander — the professor's rule:
 * high-level by default, one click for depth, page height never grows.
 *
 * <InstructorReportHeader> is the wide card shown above every report tab; it
 * opens with the attempt's status (submitted / auto-submitted / in progress,
 * not final).
 */
import { fmtDuration } from '../lib/aggregate'
import type { InstructorReport } from '../lib/instructorReport'
import { HelpTip } from './HelpTip'
import { deriveVerdict, sharePct, sharePctWords, type AdvisoryChip, type AssignmentPolicy } from '../lib/verdict'
import type { TypeDetection } from '../lib/typeDetection'
import type { PositiveSignals } from '../lib/positiveSignals'
import type { Category } from '../lib/categories'
import { CATEGORY_META } from '../lib/categories'
import type { CategoryProcess } from '../lib/categoryProcess'
import type { SessionMetrics } from '../lib/sessionMetrics'
import { useCountUp, useRevealProgress } from '../hooks/useCountUp'
import { usePrefsStore } from '../store/prefs'
import { AlertTriangle, CheckCircle2, ChevronDown, CircleDashed, Clock } from '../ui/icons'
import type { AttemptStatus } from '../lib/instructorUi'
import { when } from '../lib/dateFormat'

/** The product's one date form (src/lib/dateFormat.ts). */
function fmtDateTime(ts: number): string {
  return when(ts)
}

/** Ask AI inserts the transcript check flagged, out of `inserts`: `unmatched`
 *  match no saved answer; `echoes` (optional) match a saved answer, and their
 *  text also appears in the student's own earlier question. The report page
 *  counts, in all three, only inserts the final document's Ask AI text still
 *  comes from (an insert later deleted does not bear on the share). */
export type AskAiUnmatched = { inserts: number; unmatched: number; echoes?: number }

export type HeaderInteractions = {
  onCategoryClick?: (c: Category) => void
  hot?: Category | null
  onHot?: (c: Category | null) => void
}

// ── Donut ───────────────────────────────────────────────────────────────────

function Donut({
  report,
  size = 168,
  onCategoryClick,
  hot,
  onHot,
}: { report: InstructorReport; size?: number } & HeaderInteractions) {
  const stroke = Math.round(size * 0.13)
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const cx = size / 2
  let offset = 0
  const segs = report.categories.filter((b) => b.chars > 0)
  // Small inset between arcs so the last segment never bleeds onto the first at
  // the 12-o'clock seam (the "red seeping into blue" artifact). One segment = no gap.
  const gap = segs.length > 1 ? c * 0.01 : 0
  const reveal = useRevealProgress(700)
  const words = useCountUp(report.totalWords, 700)
  return (
    <div className="relative flex items-center justify-center">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle
          cx={cx}
          cy={cx}
          r={r}
          fill="none"
          strokeWidth={stroke}
          className="stroke-slate-100 dark:stroke-slate-800"
        />
        {segs.map((b) => {
          const full = b.pct * c * reveal
          const len = Math.max(0, full - gap)
          const el = (
            <circle
              key={b.key}
              cx={cx}
              cy={cx}
              r={r}
              fill="none"
              stroke={b.color}
              strokeWidth={stroke}
              strokeDasharray={`${len} ${c - len}`}
              strokeDashoffset={-offset}
              transform={`rotate(-90 ${cx} ${cx})`}
              style={{
                cursor: onCategoryClick ? 'pointer' : 'default',
                opacity: hot && hot !== b.key ? 0.25 : 1,
                transition: 'opacity 150ms ease',
              }}
              onClick={() => onCategoryClick?.(b.key)}
              onMouseEnter={() => onHot?.(b.key)}
              onMouseLeave={() => onHot?.(null)}
            >
              <title>{`${b.label}: ${sharePctWords(b.pct)}% of the text by characters, ${b.words.toLocaleString()} words. Click to see it in Type Flow.`}</title>
            </circle>
          )
          offset += full
          return el
        })}
      </svg>
      <div className="absolute text-center">
        <div className="text-3xl font-bold tabular-nums text-slate-800 dark:text-slate-100">
          {words.toLocaleString()}
        </div>
        <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">Words</div>
      </div>
    </div>
  )
}

// ── Verdict banner (instructor-only, advisory → evidence) ───────────────────

// Tone → a single thin accent (left border + a small status dot). We deliberately
// avoid full pastel fills: a clean white card with one accent reads as designed,
// where two stacked colored boxes read as generated.
const VERDICT_ACCENT: Record<'good' | 'watch' | 'concern' | 'neutral', { bar: string; dot: string; label: string }> = {
  good: { bar: 'border-l-emerald-400', dot: 'bg-emerald-500', label: 'text-emerald-700 dark:text-emerald-300' },
  watch: { bar: 'border-l-amber-400', dot: 'bg-amber-500', label: 'text-amber-700 dark:text-amber-300' },
  concern: { bar: 'border-l-rose-400', dot: 'bg-rose-500', label: 'text-rose-700 dark:text-rose-300' },
  neutral: { bar: 'border-l-slate-300', dot: 'bg-slate-400', label: 'text-slate-600 dark:text-slate-300' },
}

/** Advisory triage label. Always opens onto the evidence — never the last word. */
function VerdictBanner({
  report,
  typeDetection,
  policy,
  onSeeEvidence,
}: {
  report: InstructorReport
  typeDetection?: TypeDetection
  policy?: AssignmentPolicy
  onSeeEvidence?: () => void
}) {
  const v = deriveVerdict(report, typeDetection, policy)
  const a = VERDICT_ACCENT[v.tone]
  const chips = [v.typeAdvisory?.copyTyping, v.typeAdvisory?.scripted].filter(
    (c): c is AdvisoryChip => Boolean(c),
  )
  return (
    <div className={`rounded-lg border border-l-[3px] border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900 ${a.bar}`}>
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <span aria-hidden className={`self-center inline-block h-1.5 w-1.5 rounded-full ${a.dot}`} />
        <span className={`text-[15px] font-semibold ${a.label}`}>{v.label}</span>
        <span className="text-[13px] text-slate-600 dark:text-slate-400">{v.rationale}</span>
        {onSeeEvidence && v.evidenceCategory && (
          <button
            type="button"
            onClick={onSeeEvidence}
            className="ml-auto self-center text-[12px] font-medium text-slate-500 underline-offset-2 hover:text-slate-900 hover:underline dark:text-slate-400 dark:hover:text-slate-100"
          >
            See the evidence →
          </button>
        )}
      </div>
      <p className="mt-1 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
        Advisory review priority, from this assignment's review policy (set on the submissions list). The Type Flow and Time Flow record is the evidence.
      </p>
      {chips.length > 0 && (
        <div className="mt-2.5 space-y-1.5 border-t border-slate-100 pt-2.5 dark:border-slate-800">
          <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
            Low-confidence signal · review the writing process first
          </p>
          {chips.map((chip) => (
            <div key={chip.kind}>
              <p className="text-[11px] font-medium text-slate-600 dark:text-slate-300">{chip.title}</p>
              <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">{chip.body}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}


// ── Headline sentence ───────────────────────────────────────────────────────

/** One human sentence above the charts — professors quote sentences, not donuts. */
export function headline(
  report: InstructorReport,
  session: SessionMetrics,
  askAiUnmatched?: AskAiUnmatched,
): string {
  // Each share is rounded on its own (sharePct), exactly as the legend chips,
  // the donut, the table and the review priority round it, so the report
  // never states two different numbers for one share. The cost: the
  // headline's integers can sum to 99 or 101. Every category present is
  // named, even one that rounds to 0 ("<1%"), and one that rounds to 100
  // beside another reads ">99%".
  const exact = (k: Category) => report.categories.find((c) => c.key === k)?.pct ?? 0
  const has = (k: Category) => exact(k) > 0
  const pct = (k: Category) => sharePct(exact(k))
  const parts: string[] = []
  if (has('typed')) parts.push(`${pct('typed')}% hand-typed`)
  // "Transcript on record" only when every Ask AI insert still in the text
  // matches a saved answer: the 'ai' label is the recorder's claim, not
  // checked at ingest. An insert whose text also appears in the student's own
  // question does match a saved answer, so it only adds a note.
  if (has('internal_ai')) {
    const u = askAiUnmatched
    const unmatched = u?.unmatched ?? 0
    const echoes = u?.echoes ?? 0
    // The counts are over the inserts still in the final text (the side
    // panel counts every insert), so the first count says so.
    const of = (n: number) => `${n} of ${u!.inserts} insert${u!.inserts === 1 ? '' : 's'} still in the text`
    const unmatchedNote = unmatched > 0 ? `${of(unmatched)} ${unmatched === 1 ? 'matches' : 'match'} no saved answer` : null
    // "Shares text with": the echo rule also fires on part of an insert.
    const echoNote = echoes > 0
      ? `${unmatchedNote ? echoes : of(echoes)} ${echoes === 1 ? 'shares' : 'share'} text with the student’s own question`
      : null
    parts.push(
      unmatched > 0
        ? `${pct('internal_ai')}% labelled Ask AI (${[unmatchedNote, echoNote].filter(Boolean).join('; ')})`
        : `${pct('internal_ai')}% from Ask AI (transcript on record${echoNote ? `; ${echoNote}` : ''})`,
    )
  }
  if (has('external_attributed')) parts.push(`${pct('external_attributed')}% cited paste`)
  if (has('external_unattributed'))
    parts.push(`${pct('external_unattributed')}% uncited paste`)
  if (has('residual')) parts.push(`${pct('residual')}% from earlier sessions`)
  const sittings = session.sittings > 1 ? `${session.sittings} sittings` : 'one sitting'
  const time = session.activeMs > 0 ? ` · ${fmtDuration(session.activeMs)} of active writing` : ''
  // The shares are of characters, rounded the same way as the donut, the
  // chips, the table and the review priority; word counts appear beside them.
  return `${parts.join(' · ')} — written in ${sittings}${time}. Shares are of characters.`
}

// ── Category table (coarse: count·share + deleted; fine: +active/pace) ─────

export function CategoryTable({
  process,
  report,
  detailed,
}: {
  process: CategoryProcess[]
  report: InstructorReport
  /** true = fine-grained columns (Active, Pace) included. */
  detailed?: boolean
}) {
  const unit = usePrefsStore((s) => s.prefs.unit ?? 'words')
  const setPref = usePrefsStore((s) => s.set)

  const rows = process.filter(
    (p) => p.words > 0 || p.deletedWords > 0 || p.insertions > 0 || p.keystrokes > 0,
  )
  if (rows.length === 0) return null

  const statFor = (c: Category) => report.categories.find((r) => r.key === c)
  const totals = rows.reduce(
    (acc, p) => {
      const s = statFor(p.category)
      acc.words += s?.words ?? 0
      acc.sentences += s?.sentences ?? 0
      return acc
    },
    { words: 0, sentences: 0 },
  )

  return (
    <div className="overflow-x-auto rounded-lg border border-slate-100 dark:border-slate-800">
      <table className="w-full text-[11px]">
        <thead className="bg-slate-50/80 text-slate-500 dark:bg-slate-800/60 dark:text-slate-400">
          <tr>
            <th scope="col" className="px-2.5 py-1.5 text-left font-medium">Category</th>
            <th scope="col" className="px-2.5 py-1.5 text-right font-medium">
              <span className="inline-flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => setPref('unit', unit === 'words' ? 'sentences' : 'words')}
                title="Click to switch between words and sentences"
                aria-label={`${unit === 'words' ? 'Words' : 'Sentences'}: switch to ${unit === 'words' ? 'sentences' : 'words'}`}
                className="inline-flex items-center gap-1 rounded px-1 py-0.5 transition hover:bg-slate-200/60 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-slate-200"
              >
                {unit === 'words' ? 'Words' : 'Sentences'}
                <span aria-hidden className="text-[11px] text-slate-400">⇄</span>
              </button>
              <HelpTip topic="Share">The count is in {unit === 'words' ? 'words' : 'sentences'}; the percentage is the share of characters, the same number as the donut, the chips and the review priority. Long or short words make the two differ a little.</HelpTip>
              </span>
            </th>
            <th scope="col" className="px-2.5 py-1.5 text-right font-medium">
              <span className="inline-flex items-center gap-0.5">
                Deleted
                <HelpTip topic="Deleted">Text of this category that was later deleted: words, and how many separate passages.</HelpTip>
              </span>
            </th>
            {detailed && (
              <>
                <th scope="col" className="px-2.5 py-1.5 text-right font-medium">
                  <span className="inline-flex items-center gap-0.5">
                    Active
                    <HelpTip topic="Active">Time spent producing this category's content, counting only gaps under 30 seconds between edits.</HelpTip>
                  </span>
                </th>
                <th scope="col" className="px-2.5 py-1.5 text-right font-medium">
                  <span className="inline-flex items-center gap-0.5">
                    Pace
                    <HelpTip topic="Pace">Typed: typed words left in the final text per minute of typing time, and pauses of 2 to 30 seconds. The side panel's Typing speed counts everything typed, including text later deleted, and its pause count runs from 2 seconds to 3 minutes, so the two differ. Pastes and Ask AI: how many insertions, and their average size in characters.</HelpTip>
                  </span>
                </th>
              </>
            )}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
          {rows.map((p) => {
            const meta = CATEGORY_META[p.category]
            const stat = statFor(p.category)
            const count = unit === 'words' ? (stat?.words ?? p.words) : (stat?.sentences ?? p.sentences)
            const total = unit === 'words' ? totals.words : totals.sentences
            // Composition share is the canonical CHARACTER share (same as the
            // cards, donut, and verdict), independent of the word/sentence count
            // toggle — otherwise the table % contradicts the card % for a category.
            const share = stat ? sharePct(stat.pct) : total > 0 ? sharePct(count / total) : '0'
            const delRate =
              p.words > 0 && p.deletedWords > 0 ? Math.round((p.deletedWords / p.words) * 100) : null
            return (
              <tr key={p.category}>
                <td className="px-2.5 py-1.5">
                  <span className="inline-flex items-center gap-1.5 font-medium text-slate-700 dark:text-slate-200">
                    <span
                      className="inline-block h-2.5 w-2.5 rounded-sm"
                      style={{ backgroundColor: meta.color }}
                    />
                    {meta.short}
                  </span>
                </td>
                <td className="px-2.5 py-1.5 text-right tabular-nums text-slate-700 dark:text-slate-200">
                  {count.toLocaleString()}
                  <span className="text-slate-400"> · {share}%</span>
                </td>
                <td className="px-2.5 py-1.5 text-right tabular-nums text-slate-500">
                  {p.deletedWords > 0 ? (
                    <>
                      {p.deletedWords.toLocaleString()}w · {p.deletedPassages}×
                      {detailed && delRate != null && (
                        <span className="text-slate-400"> ({delRate}/100w)</span>
                      )}
                    </>
                  ) : (
                    '—'
                  )}
                </td>
                {detailed && (
                  <>
                    <td className="px-2.5 py-1.5 text-right tabular-nums text-slate-500">
                      {p.activeMs > 0 ? fmtDuration(p.activeMs) : '—'}
                    </td>
                    <td className="px-2.5 py-1.5 text-right tabular-nums text-slate-500">
                      {p.category === 'typed' ? (
                        p.wpm != null ? (
                          <>
                            {p.wpm} wpm
                            {p.planningPauses > 0 && (
                              <span className="text-slate-400"> · {p.planningPauses} {p.planningPauses === 1 ? 'pause' : 'pauses'} 2–30 s</span>
                            )}
                          </>
                        ) : (
                          <span className="inline-flex items-center gap-0.5">
                            too short
                            <HelpTip topic="too short">Under about 30 seconds of active typing: too short for a reliable rate.</HelpTip>
                          </span>
                        )
                      ) : p.insertions > 0 ? (
                        <>
                          {p.insertions}× · ~{(p.avgInsertChars ?? 0).toLocaleString()} ch
                        </>
                      ) : (
                        '—'
                      )}
                    </td>
                  </>
                )}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// ── Facts strip ─────────────────────────────────────────────────────────────

function FactsStrip({
  report,
  session,
  firstTs,
  lastTs,
}: {
  report: InstructorReport
  session: SessionMetrics
  firstTs?: number
  lastTs?: number
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-[11px] text-slate-500 dark:text-slate-400">
      <StatItem
        label="Written in total"
        value={`${report.insertedWords.toLocaleString()} words`}
        title="Everything the student ever put in the document — final text plus what was later deleted."
      />
      {session.elapsedMs > session.activeMs + 1000 && (
        <StatItem label="Span" value={fmtDuration(session.elapsedMs)} />
      )}
      <StatItem label="Sittings" value={session.sittings > 1 ? `${session.sittings}` : '1'} />
      {firstTs != null && <StatItem label="First" value={fmtDateTime(firstTs)} />}
      {lastTs != null && <StatItem label="Last" value={fmtDateTime(lastTs)} />}
    </div>
  )
}

function StatItem({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <span className="inline-flex items-baseline gap-1.5">
      <span className="text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400">{label}</span>
      <span className="font-semibold tabular-nums text-slate-700 dark:text-slate-200">{value}</span>
      {title && <HelpTip topic={label} className="self-center">{title}</HelpTip>}
    </span>
  )
}

function FineExpander({ id, expanded, onToggle }: { id: string; expanded: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      data-panel={id}
      onClick={onToggle}
      aria-expanded={expanded}
      aria-controls={`${id}-body`}
      className="flex w-full items-center justify-center gap-1 border-t border-slate-100 py-1.5 text-[11px] font-medium text-slate-500 transition hover:bg-slate-50 hover:text-slate-700 dark:border-slate-800 dark:text-slate-400 dark:hover:bg-slate-800/60 dark:hover:text-slate-300"
    >
      <ChevronDown
        aria-hidden
        size={12}
        className={`transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`}
      />
      {expanded ? 'Hide process details' : 'Process details'}
    </button>
  )
}

// ── Wide header (Type Flow / Time Flow) ─────────────────────────────────────

/** Compact, interactive legend chip — replaces the big category cards in the
 *  Decision Band. Doubles as the origin-lens control (hover/click sets hotCat). */
function LegendChip({
  stat,
  hot,
  onHot,
  onCategoryClick,
}: { stat: InstructorReport['categories'][number] } & HeaderInteractions) {
  const isHot = hot === stat.key
  const dim = hot != null && !isHot
  const shown = sharePct(stat.pct)
  return (
    <button
      type="button"
      onMouseEnter={() => onHot?.(stat.key)}
      onMouseLeave={() => onHot?.(null)}
      onClick={() => onCategoryClick?.(stat.key)}
      title={`${stat.label}: ${sharePctWords(stat.pct)}% of the text by characters, ${stat.words.toLocaleString()} words. Click to see it in Type Flow.`}
      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[12px] tabular-nums transition ${
        isHot
          ? 'border-slate-300 bg-slate-50 dark:border-slate-500 dark:bg-slate-800'
          : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-700 dark:bg-slate-900'
      } ${dim ? 'opacity-40' : ''}`}
    >
      <span className="h-2 w-2 shrink-0 rounded-sm" style={{ background: stat.color }} />
      <span className="text-slate-500 dark:text-slate-400">{stat.label}</span>
      <span className="font-semibold text-slate-800 dark:text-slate-100">{shown}%</span>
      <span className="sr-only"> of the text by characters,</span>
      <span className="text-slate-400">· {stat.words.toLocaleString()}w</span>
    </button>
  )
}

const STATUS_TONE: Record<AttemptStatus['tone'], string> = {
  good: 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-900/20 dark:text-emerald-200',
  watch: 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900/50 dark:bg-amber-900/20 dark:text-amber-200',
  neutral: 'border-violet-200 bg-violet-50 text-violet-800 dark:border-violet-900/50 dark:bg-violet-900/20 dark:text-violet-200',
}

/** Whether the attempt is final — the first thing a grader needs to know
 *  before reading a verdict computed from it. */
function AttemptStatusBar({ status }: { status: AttemptStatus }) {
  const kind: string = status.kind
  const Icon = kind === 'submitted' ? CheckCircle2 : kind === 'auto_submitted_incomplete' ? AlertTriangle : kind === 'auto_submitted' || kind === 'time_up' ? Clock : CircleDashed
  return (
    <div
      role="status"
      data-attempt-status={status.kind}
      className={`flex flex-wrap items-center gap-x-2.5 gap-y-0.5 rounded-t-xl border-b px-4 py-2 text-[12px] leading-snug ${STATUS_TONE[status.tone]}`}
    >
      <span className="inline-flex shrink-0 items-center gap-1.5 text-[13px] font-semibold">
        <Icon size={15} />
        {status.label}
      </span>
      <span className="min-w-0 opacity-90">{status.detail}</span>
    </div>
  )
}

export function InstructorReportHeader({
  report,
  process,
  session,
  typeDetection,
  policy,
  firstTs,
  lastTs,
  status,
  askAiUnmatched,
  onCategoryClick,
  hot,
  onHot,
}: {
  report: InstructorReport
  process: CategoryProcess[]
  session: SessionMetrics
  typeDetection?: TypeDetection
  policy?: AssignmentPolicy
  positive?: PositiveSignals
  firstTs?: number
  lastTs?: number
  /** Submitted / auto-submitted / in progress (see attemptStatus). */
  status?: AttemptStatus
  /** Ask AI inserts whose text no saved answer contains. */
  askAiUnmatched?: AskAiUnmatched
} & HeaderInteractions) {
  const cards = report.categories.filter((c) => c.key !== 'residual' || c.chars > 0)
  const expanded = usePrefsStore((s) => s.prefs.expanded?.['summary-fine'] ?? false)
  const setExpanded = usePrefsStore((s) => s.setExpanded)
  return (
    <section className="card-enter rounded-xl border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
      {status && <AttemptStatusBar status={status} />}
      {/* Decision Band: verdict · donut lens · legend chips + headline — one
          compact horizontal strip, always visible above the tabs. */}
      <div className="flex flex-col gap-4 p-4 lg:flex-row lg:items-center lg:gap-5">
        <div className="min-w-0 lg:w-[300px] lg:shrink-0">
          <VerdictBanner
            report={report}
            typeDetection={typeDetection}
            policy={policy}
            onSeeEvidence={onCategoryClick ? () => onCategoryClick('external_unattributed') : undefined}
          />
        </div>
        <div className="hidden w-px self-stretch bg-slate-100 dark:bg-slate-800 lg:block" />
        <div className="flex shrink-0 items-center justify-center">
          <Donut report={report} size={104} onCategoryClick={onCategoryClick} hot={hot} onHot={onHot} />
        </div>
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap gap-1.5">
            {cards.map((b) => (
              <LegendChip key={b.key} stat={b} onCategoryClick={onCategoryClick} hot={hot} onHot={onHot} />
            ))}
          </div>
          {report.totalWords > 0 && (
            <p className="text-[12px] leading-snug text-slate-600 dark:text-slate-400">
              {headline(report, session, askAiUnmatched)}
            </p>
          )}
        </div>
      </div>
      {/* Process details drawer — the dense CategoryTable + full facts, opt-in. */}
      <div className="border-t border-slate-100 dark:border-slate-800">
        <FineExpander
          id="summary-fine"
          expanded={expanded}
          onToggle={() => setExpanded('summary-fine', !expanded)}
        />
        <div id="summary-fine-body" hidden={!expanded}>
          {expanded && (
            <div className="space-y-3 px-4 pb-4">
              <CategoryTable process={process} report={report} detailed />
              <FactsStrip report={report} session={session} firstTs={firstTs} lastTs={lastTs} />
            </div>
          )}
        </div>
      </div>
    </section>
  )
}

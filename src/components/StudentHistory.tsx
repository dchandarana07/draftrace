/**
 * This student across submissions: the longitudinal view. One column per
 * submission, oldest on the left, the viewed one highlighted; rows grouped as
 * the final text (product), how it was written (process) and Ask AI use
 * (interaction), each with a small trend line.
 *
 * Descriptive only. Assignments differ in task, length, time limit and AI
 * setting, so nothing here is coloured as a concern or turned into a verdict;
 * each column carries its assignment's setup so a different task is not read
 * as a change in the student. Data and identity rules: src/lib/studentHistory.ts.
 */
import { fmtDuration } from '../lib/aggregate'
import { CATEGORY_META, type Category } from '../lib/categories'
import { HelpTip } from './HelpTip'
import { sharePct } from '../lib/verdict'
import {
  askAiCell, askAiCondition, contextLine, historyMessage, olderEngineEntry, shortDate, sparkPoints,
  type HistoryEntry, type StudentHistory,
} from '../lib/studentHistory'

type Row = {
  key: string
  label: string
  /** Plain explanation, shown in "About these measures" and in the row's HelpTip. */
  hint: string
  value: (e: HistoryEntry) => number | null
  fmt: (v: number) => string
  /** Overrides the cell text (Ask AI shows "off" rather than 0). */
  text?: (e: HistoryEntry) => string
  color?: string
  /** A measure of the final text, read from the stored category rows, so it
   *  can come from an older version of the analysis (engineVersion). */
  product?: boolean
}

// Same rule as the report header: a real share never prints as 0% or 100%.
const pct = (v: number) => `${sharePct(v)}%`
const share = (c: Category) => (e: HistoryEntry) => e.product ? e.product.shares[c] : null

const GROUPS: Array<{ title: string; rows: Row[] }> = [
  {
    title: 'Final text',
    rows: [
      { key: 'words', label: 'Words', hint: 'Words in the submitted text.', value: (e) => e.product?.words ?? null, fmt: (v) => v.toLocaleString(), product: true },
      { key: 'typed', label: 'Typed', hint: 'Share of the submitted text, by characters, that the student typed.', value: share('typed'), fmt: pct, color: CATEGORY_META.typed.color, product: true },
      { key: 'ai', label: 'Ask AI', hint: 'Share of the submitted text, by characters, inserted from the built-in Ask AI assistant.', value: share('internal_ai'), fmt: pct, color: CATEGORY_META.internal_ai.color, product: true },
      { key: 'cited', label: 'Pasted, source cited', hint: 'Share of the submitted text, by characters, pasted with a source attached.', value: share('external_attributed'), fmt: pct, color: CATEGORY_META.external_attributed.color, product: true },
      { key: 'uncited', label: 'Pasted, no source', hint: 'Share of the submitted text, by characters, pasted without a source.', value: share('external_unattributed'), fmt: pct, color: CATEGORY_META.external_unattributed.color, product: true },
    ],
  },
  {
    title: 'How it was written',
    rows: [
      { key: 'active', label: 'Active time', hint: 'Time spent writing, not counting pauses of 30 seconds or more.', value: (e) => e.process?.activeMs ?? null, fmt: (v) => fmtDuration(Math.round(v)) },
      { key: 'typedWords', label: 'Words typed', hint: 'Everything typed, including text later deleted (5 characters = 1 word). Pasted and Ask AI text are not counted.', value: (e) => e.process?.typedWords ?? null, fmt: (v) => v.toLocaleString() },
      { key: 'wpm', label: 'Typing speed', hint: 'Words per minute while typing.', value: (e) => e.process?.wpm ?? null, fmt: (v) => `${v} wpm` },
      { key: 'rev', label: 'Deleting edits per 100 words', hint: 'Deleting edits per 100 words typed: each typed edit that left the text shorter, and each undo or redo, counts once (the report’s Deleting edits). Words typed include text later deleted.', value: (e) => e.process?.revisionsPer100Words ?? null, fmt: (v) => v.toFixed(1) },
    ],
  },
  {
    title: 'Ask AI',
    rows: [
      { key: 'questions', label: 'Questions asked', hint: 'Questions the student sent to Ask AI. "off" means Ask AI was off when that attempt started (for attempts from before this was recorded, the assignment\'s current setting).', value: (e) => e.interaction.askAiQuestions, fmt: (v) => String(v), text: askAiCell },
    ],
  },
]

function Spark({ values, current, color }: { values: Array<number | null>; current: number; color?: string }) {
  const pts = sparkPoints(values)
  if (!pts) return null
  const here = pts.find((p) => p.index === current)
  return (
    <svg width={64} height={18} viewBox="0 0 64 18" aria-hidden="true" focusable="false"
      className="text-slate-400 dark:text-slate-500" style={color ? { color } : undefined}>
      <polyline points={pts.map((p) => `${p.x},${p.y}`).join(' ')} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" opacity={0.8} />
      {here && <circle cx={here.x} cy={here.y} r={2.5} fill="currentColor" />}
    </svg>
  )
}

function Cell({ entry, row }: { entry: HistoryEntry; row: Row }) {
  if (row.text) return <>{row.text(entry)}</>
  const v = row.value(entry)
  if (v == null) {
    return (
      <>
        <span aria-hidden="true">—</span>
        <span className="sr-only">not analysed</span>
      </>
    )
  }
  if (row.product && olderEngineEntry(entry)) {
    return (
      <span title="Older analysis: may differ from that submission’s own report">
        {row.fmt(v)}
        <span aria-hidden="true" className="text-slate-400 dark:text-slate-500">*</span>
        <span className="sr-only"> (older analysis)</span>
      </span>
    )
  }
  return <>{row.fmt(v)}</>
}

export function StudentHistoryView({ history }: { history: StudentHistory | null }) {
  if (!history) {
    return (
      <p className="text-[11px] text-slate-500 dark:text-slate-400">
        This student’s history could not be loaded. Reload the page to try again.
      </p>
    )
  }
  const message = historyMessage(history)
  if (message) return <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">{message}</p>

  const entries = history.entries
  const current = entries.findIndex((e) => e.relation === 'this')
  const anyMissing = entries.some((e) => e.product == null || e.process == null)
  // Only an attempt from before the condition was recorded falls back to the
  // assignment's current switch; a recorded "off" is how that attempt began.
  const anyLegacyAiOff = entries.some((e) => !e.context.aiCondition && askAiCondition(e.context) === 'off')
  const anyOlderEngine = entries.some((e) => e.product != null && olderEngineEntry(e))
  const omitted = history.omittedEarlier + history.omittedLater
  const highlight = 'bg-sky-50 dark:bg-sky-950/40'
  // The measure names stay in view while the columns scroll (narrow screens).
  // Background matches the report card it sits on.
  const stickyCol = 'sticky left-0 z-10 bg-white dark:bg-slate-900'

  return (
    <div className="space-y-2">
      <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
        Their submitted work on your other assignments, by date. Assignments differ in task, length,
        time limit and Ask AI setting, so a change from one column to the next is context, not
        evidence on its own.
      </p>
      <div className="overflow-x-auto" role="region" aria-label="This student across submissions" tabIndex={0}>
        <table className="w-full border-collapse text-[11px]">
          <caption className="sr-only">
            This student’s submissions, oldest first, with measures of the final text, the writing
            process and Ask AI use.
          </caption>
          <thead className="align-bottom text-slate-500 dark:text-slate-400">
            <tr>
              <th scope="col" className={`${stickyCol} px-2 py-1 text-left font-medium`}>Measure</th>
              <th scope="col" className="px-1 py-1 text-left font-medium">Trend</th>
              {entries.map((e) => {
                const ctx = contextLine(e.context)
                const isThis = e.relation === 'this'
                return (
                  <th key={e.sessionId} scope="col"
                    className={`min-w-[84px] px-2 py-1 text-right font-medium ${isThis ? `${highlight} rounded-t-md` : ''}`}>
                    <span className={`block ${isThis ? 'font-semibold text-sky-800 dark:text-sky-200' : 'text-slate-700 dark:text-slate-200'}`}>
                      {isThis ? 'This submission' : shortDate(e.submittedAt)}
                    </span>
                    {isThis && <span className="block font-normal">{shortDate(e.submittedAt)}</span>}
                    <span className="ml-auto block max-w-[120px] truncate font-normal" title={e.assignmentTitle}>
                      {e.assignmentTitle}
                    </span>
                    {ctx && <span className="block font-normal text-slate-500 dark:text-slate-400">{ctx}</span>}
                    {e.relation === 'later' && (
                      <span className="mt-0.5 inline-block rounded bg-slate-100 px-1 font-normal text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                        later
                      </span>
                    )}
                    {e.relation !== 'this' && e.attempts > 1 && (
                      <span className="block font-normal text-slate-500 dark:text-slate-400">latest of {e.attempts} attempts</span>
                    )}
                  </th>
                )
              })}
            </tr>
          </thead>
          {GROUPS.map((g) => (
            <tbody key={g.title} className="border-t border-slate-200 dark:border-slate-700">
              <tr>
                <th scope="rowgroup" colSpan={entries.length + 2}
                  className="px-2 pb-0.5 pt-2 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  <span className="sticky left-2 inline-block">{g.title}</span>
                </th>
              </tr>
              {g.rows.map((row) => (
                <tr key={row.key}>
                  <th scope="row" className={`${stickyCol} whitespace-nowrap px-2 py-1 text-left font-normal text-slate-600 dark:text-slate-300`}>
                    <span className="inline-flex items-center gap-1.5">
                      {row.color && <span aria-hidden="true" className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm" style={{ backgroundColor: row.color }} />}
                      {row.label}
                      <HelpTip topic={row.label}>{row.hint}</HelpTip>
                    </span>
                  </th>
                  <td className="px-1 py-1">
                    <Spark values={entries.map(row.value)} current={current} color={row.color} />
                  </td>
                  {entries.map((e) => (
                    <td key={e.sessionId}
                      className={`px-2 py-1 text-right tabular-nums ${e.relation === 'this' ? `${highlight} font-semibold text-slate-800 dark:text-slate-100` : 'text-slate-600 dark:text-slate-300'}`}>
                      <Cell entry={e} row={row} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          ))}
        </table>
      </div>
      <ul className="space-y-0.5 text-[11px] text-slate-500 dark:text-slate-400">
        {anyMissing && <li>— means that submission has not been analysed; open it to see its own report.</li>}
        {anyOlderEngine && (
          <li>* Older analysis: may differ from that submission’s own report.</li>
        )}
        {anyLegacyAiOff && (
          <li>
            “Ask AI off” without “at start” is from before each attempt’s setting was recorded: it is the
            assignment’s current setting, which may differ from when the student wrote.
          </li>
        )}
        {omitted > 0 && (
          <li>
            {history.omittedEarlier > 0 && `${history.omittedEarlier} earlier`}
            {history.omittedEarlier > 0 && history.omittedLater > 0 && ' and '}
            {history.omittedLater > 0 && `${history.omittedLater} later`}
            {` assignment${omitted === 1 ? ' is' : 's are'} not shown; the columns closest to this submission are.`}
          </li>
        )}
        <li>Other attempts at this same assignment are linked in the report header, not compared here.</li>
      </ul>
      <details className="text-[11px] text-slate-500 dark:text-slate-400">
        <summary className="cursor-pointer select-none hover:text-slate-700 dark:hover:text-slate-200">About these measures</summary>
        <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
          {GROUPS.flatMap((g) => g.rows).map((row) => (
            <div key={row.key} className="contents">
              <dt className="font-medium text-slate-600 dark:text-slate-300">{row.label}</dt>
              <dd>{row.hint}</dd>
            </div>
          ))}
        </dl>
      </details>
    </div>
  )
}

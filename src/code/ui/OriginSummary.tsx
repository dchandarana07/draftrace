/**
 * "Where the final code came from": one bar over all files, the legend with
 * what each label means, and a row per file. Counts are non-space
 * characters; starter code is shown apart and never in a denominator.
 */
import type { OriginKind, OriginTotals } from '../../lib/code/origin'
import type { AttemptIndex } from '../attemptIndex'
import { num } from '../format'
import { COUNTED_ORIGINS, ORIGIN_META, originMeans } from '../originMeta'
import { InfoTip, Swatch, barFill } from './bits'

export function countedTotal(t: OriginTotals): number {
  return COUNTED_ORIGINS.reduce((s, k) => s + t[k], 0)
}

export function OriginBar({ totals, height = 'h-2.5', className = '', viewer = 'instructor' }: { totals: OriginTotals; height?: string; className?: string; viewer?: 'instructor' | 'student' }) {
  const total = countedTotal(totals)
  const title = COUNTED_ORIGINS.filter((k) => totals[k] > 0).map((k) => `${ORIGIN_META[k].label}: ${num(totals[k])}`).join(' · ')
  return (
    <div
      className={`flex ${height} w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800 ${className}`}
      role="img"
      aria-label={total ? `Non-space characters by origin. ${title}` : 'No characters yet'}
      title={title ? `${title} · labels as ${viewer === 'student' ? 'your' : 'the student’s'} browser reported them` : undefined}
    >
      {total > 0 &&
        COUNTED_ORIGINS.map((k) =>
          totals[k] > 0 ? <div key={k} style={{ width: `${(totals[k] / total) * 100}%`, ...barFill(k) }} className="h-full min-w-[2px] border-r border-white/70 last:border-r-0 dark:border-slate-900/70" /> : null,
        )}
    </div>
  )
}

/** `programWritten`: of totals.system, the characters the student's program wrote during a run;
 *  when known, the legend names the program's writing and the workspace's apart. */
export function Legend({ totals, kinds, programWritten, viewer = 'instructor' }: { totals: OriginTotals; kinds?: OriginKind[]; programWritten?: number; viewer?: 'instructor' | 'student' }) {
  const shown = (kinds ?? COUNTED_ORIGINS).filter((k) => totals[k] > 0)
  const whose = viewer === 'student' ? 'your' : 'the student’s'
  type Entry = { key: string; kind: OriginKind; label: string; n: number; means: string }
  const entries = shown.flatMap((k): Entry[] => {
    if (k !== 'system' || programWritten === undefined) return [{ key: k, kind: k, label: ORIGIN_META[k].label, n: totals[k], means: originMeans(k, viewer) }]
    const program = Math.min(programWritten, totals.system)
    return [
      ...(program > 0 ? [{ key: 'program', kind: k, label: `Written by ${whose} program during a run`, n: program, means: `Text ${whose} program wrote to a file during a run: the program’s output, not typed. What the program read as input is in the record of that run.` }] : []),
      ...(totals.system - program > 0 ? [{ key: 'workspace', kind: k, label: 'Written by the workspace', n: totals.system - program, means: 'Text the workspace wrote itself: a file reloaded, restored or renamed.' }] : []),
    ]
  })
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-slate-600 dark:text-slate-300">
      {entries.map((x) => (
        <li key={x.key} className="inline-flex items-center gap-1.5">
          <Swatch kind={x.kind} />
          <span>{x.label}</span>
          <span className="tabular-nums font-medium text-slate-900 dark:text-slate-100">{num(x.n)}</span>
          <InfoTip label={`What “${x.label}” means`}>{x.means}</InfoTip>
        </li>
      ))}
    </ul>
  )
}

export function OriginSummary({ index, onPickFile, selectedFile, viewer = 'instructor' }: { index: AttemptIndex; onPickFile: (path: string) => void; selectedFile: string | null; viewer?: 'instructor' | 'student' }) {
  const total = countedTotal(index.totals)
  const starter = index.totals.starter
  const multi = index.files.length > 1
  const largest = Math.max(1, ...index.files.map((f) => countedTotal(f.totals)))
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Where the final code came from</h2>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {total === 0 ? (
            'Nothing beyond the starter code yet.'
          ) : (
            <>
              <span className="tabular-nums font-medium text-slate-700 dark:text-slate-200">{num(total)}</span> {total === 1 ? "character" : "characters"}, not counting spaces
              {starter > 0 && (
                <>
                  {' '}· starter code kept: <span className="tabular-nums">{num(starter)}</span>, not counted
                </>
              )}
            </>
          )}
        </p>
      </div>
      <OriginBar totals={index.totals} height="h-3" className="mt-3" viewer={viewer} />
      <div className="mt-3">
        <Legend totals={index.totals} programWritten={index.limits.programWrittenNonSpace} viewer={viewer} />
      </div>
      {multi && (
        <table className="mt-4 w-full text-xs">
          <caption className="sr-only">Final files by origin</caption>
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400">
              <th className="pb-1.5 font-medium">File</th>
              <th className="hidden pb-1.5 font-medium sm:table-cell">Lines</th>
              <th className="pb-1.5 font-medium">By origin, scaled to the largest file</th>
              <th className="pb-1.5 text-right font-medium">Characters</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {index.files.map((f) => {
              const counted = countedTotal(f.totals)
              const notable = COUNTED_ORIGINS.filter((k) => k !== 'typed' && k !== 'auto' && f.totals[k] > 0)
              return (
                <tr key={f.path} className={selectedFile === f.path ? 'bg-indigo-50/50 dark:bg-indigo-950/30' : ''}>
                  <td className="py-1.5 pr-3">
                    <button
                      type="button"
                      onClick={() => onPickFile(f.path)}
                      className="font-mono text-[12px] text-slate-700 hover:text-indigo-700 hover:underline dark:text-slate-200 dark:hover:text-indigo-300"
                    >
                      {f.path}
                    </button>
                  </td>
                  <td className="hidden py-1.5 pr-3 tabular-nums text-slate-500 sm:table-cell dark:text-slate-400">{num(f.lines)}</td>
                  <td className="w-1/2 py-1.5 pr-3">
                    {counted > 0 ? (
                      <div style={{ width: `${Math.max(4, (counted / largest) * 100)}%` }}>
                        <OriginBar totals={f.totals} height="h-1.5" viewer={viewer} />
                      </div>
                    ) : (
                      <span className="text-slate-500 dark:text-slate-400">starter only</span>
                    )}
                  </td>
                  <td className="py-1.5 text-right tabular-nums text-slate-600 dark:text-slate-300">
                    {num(counted)}
                    {notable.length > 0 && (
                      <span className="ml-1.5 hidden text-slate-500 md:inline dark:text-slate-400">
                        ({notable.map((k) => `${num(f.totals[k])} ${ORIGIN_META[k].label.toLowerCase()}`).join(', ')})
                      </span>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </div>
  )
}

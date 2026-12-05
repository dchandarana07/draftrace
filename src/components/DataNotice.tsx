import { useId } from 'react'
import { noticeSections } from '../lib/dataNotice'

/**
 * The student data notice (copy in src/lib/dataNotice.ts), as a labelled
 * region with one short heading per topic. Used on the quiz name screen
 * (compact) and inside the editor's first-run dialog.
 */
export function DataNotice({
  aiEnabled = true,
  aiLevel,
  title = 'About your data',
  compact = false,
  headingLevel = 2,
}: {
  aiEnabled?: boolean
  /** The assignment's Ask AI level, when known (see noticeSections). */
  aiLevel?: 'clarify' | 'coach'
  title?: string
  compact?: boolean
  /** 3 when nested under another h2 (the first-run dialog). */
  headingLevel?: 2 | 3
}) {
  const headingId = useId()
  const Heading = headingLevel === 3 ? 'h3' : 'h2'
  const sections = noticeSections({ aiEnabled, aiLevel })
  return (
    <section
      aria-labelledby={headingId}
      data-testid="data-notice"
      className={`rounded-lg border border-slate-200 bg-slate-50 text-left dark:border-slate-700 dark:bg-slate-800/50 ${compact ? 'p-3' : 'p-4'}`}
    >
      <Heading id={headingId} className="text-sm font-semibold text-slate-900 dark:text-slate-100">
        {title}
      </Heading>
      <dl className={`mt-2 ${compact ? 'space-y-2' : 'space-y-3'}`}>
        {sections.map((s) => (
          <div key={s.id}>
            <dt className="text-[13px] font-medium text-slate-800 dark:text-slate-200">{s.heading}</dt>
            <dd className="mt-0.5 text-[13px] leading-relaxed text-slate-600 dark:text-slate-300">{s.body}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

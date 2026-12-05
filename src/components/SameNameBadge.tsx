import { sameNameExplanation, sameNameLabel, type SameName } from '../lib/sameNameCopy'

/** Roster note: other quiz-link identities in this quiz typed the same name.
 *  Visible short label; the full explanation is the hover title and, for
 *  screen readers, hidden text read with the label. Neutral colours: it is a
 *  prompt to look, not a finding. */
export function SameNameBadge({ sameName }: { sameName?: SameName | null }) {
  if (!sameName || sameName.others < 1) return null
  const why = sameNameExplanation(sameName)
  return (
    <span
      data-same-name={sameName.others}
      title={why}
      className="ml-1.5 inline-block rounded bg-sky-50 px-1 py-0.5 text-[11px] font-medium text-sky-800 ring-1 ring-inset ring-sky-200 dark:bg-sky-900/30 dark:text-sky-200 dark:ring-sky-800"
    >
      {sameNameLabel(sameName)}
      <span className="sr-only">. {why}</span>
    </span>
  )
}

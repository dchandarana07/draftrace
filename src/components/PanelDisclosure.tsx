/**
 * Collapsible report panels. The report opens on the headline (status band,
 * composition, the document); detail panels show a one-line summary and open
 * on request. Whether a panel is open is remembered per instructor through
 * the prefs store, like the header's "Process details" drawer.
 *
 * The collapsed body stays in the DOM with `hidden`, so find-in-page after
 * opening, server rendering and tests all see the same content.
 */
import { ChevronDown } from '../ui/icons'
import { usePrefsStore } from '../store/prefs'

export function usePanelExpanded(key: string): [boolean, () => void] {
  const expanded = usePrefsStore((s) => s.prefs.expanded?.[key] ?? false)
  const setExpanded = usePrefsStore((s) => s.setExpanded)
  return [expanded, () => setExpanded(key, !expanded)]
}

export function DisclosureButton({
  expanded,
  onToggle,
  controls,
  what,
}: {
  expanded: boolean
  onToggle: () => void
  /** id of the collapsible body */
  controls: string
  /** e.g. "typing automation details", for the accessible name */
  what: string
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      aria-controls={controls}
      aria-label={`${expanded ? 'Hide' : 'Show'} ${what}`}
      className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
    >
      <ChevronDown size={12} aria-hidden className={`transition-transform duration-200 motion-reduce:transition-none ${expanded ? 'rotate-180' : ''}`} />
      {expanded ? 'Hide details' : 'Details'}
    </button>
  )
}

import { useEffect } from 'react'
import { BookMarked, X } from '../ui/icons'

export type PendingPaste = {
  ts: number
  text: string
  textLength: number
}

type Props = {
  pending: PendingPaste | null
  onAddSource: (paste: PendingPaste) => void
  onDismiss: (paste: PendingPaste) => void
}

const AUTO_DISMISS_MS = 18_000

/**
 * Bottom-right floating toast that appears after a substantial paste, offering
 * "Add source" or "Dismiss." Non-blocking — student can keep typing. Toast
 * auto-dismisses after ~18 seconds if untouched (the paste is still recorded;
 * we just stop showing the affordance).
 */
export function PasteToast({ pending, onAddSource, onDismiss }: Props) {
  useEffect(() => {
    if (!pending) return
    const t = window.setTimeout(() => onDismiss(pending), AUTO_DISMISS_MS)
    return () => window.clearTimeout(t)
  }, [pending, onDismiss])

  if (!pending) return null

  return (
    <div
      className="pointer-events-auto fixed bottom-6 right-6 z-40 w-[320px] animate-in fade-in slide-in-from-bottom-2 rounded-lg border border-slate-200 bg-white p-3 shadow-lg ring-1 ring-slate-900/5 dark:border-slate-700 dark:bg-slate-900"
      role="status"
      aria-live="polite"
    >
      <div className="flex items-start gap-2.5">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300">
          <BookMarked size={14} />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium text-slate-800 dark:text-slate-100">
            You pasted {pending.textLength.toLocaleString()} characters
          </p>
          <p className="mt-0.5 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
            Want to tag the source? Books, papers, URLs, your own notes — anything.
          </p>
          <div className="mt-2 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => onAddSource(pending)}
              className="rounded-md bg-violet-600 px-2.5 py-1 text-[11px] font-medium text-white shadow-sm transition hover:bg-violet-700"
            >
              Add source
            </button>
            <button
              type="button"
              onClick={() => onDismiss(pending)}
              className="rounded-md px-2 py-1 text-[11px] font-medium text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
            >
              Skip
            </button>
          </div>
        </div>
        <button
          type="button"
          onClick={() => onDismiss(pending)}
          title="Dismiss"
          className="-mr-1 -mt-1 rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800"
        >
          <X size={13} />
        </button>
      </div>
    </div>
  )
}

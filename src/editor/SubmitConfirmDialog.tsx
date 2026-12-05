import { useEffect, useId, useRef } from 'react'
import { X, CheckCircle2, Loader2, AlertTriangle } from '../ui/icons'
import { useModalFocus } from './DisclosureDialog'

export type SubmitState =
  | { status: 'idle' }
  | { status: 'submitting' }
  | { status: 'done' }
  | { status: 'error'; error: string }

/**
 * Lightweight submit confirmation. The instructor reviews the recorded writing
 * process — there's no external analysis step, so this dialog only reports
 * whether the submission was saved.
 */
export function SubmitConfirmDialog({
  state,
  onClose,
  returnFocus,
}: {
  state: SubmitState
  onClose: () => void
  /** Where focus goes when the dialog closes and the control that opened the
   *  submit flow is gone or disabled (usually the Submit button). */
  returnFocus?: () => HTMLElement | null | undefined
}) {
  const panelRef = useRef<HTMLDivElement>(null)
  const actionRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const bodyId = useId()
  const open = state.status !== 'idle'
  useModalFocus(open, panelRef, undefined, returnFocus)
  // The outcome moves focus to its button, so a keyboard or screen-reader
  // student lands on "Done" or "Close" and hears the result with it.
  useEffect(() => {
    if (state.status === 'done' || state.status === 'error') actionRef.current?.focus()
  }, [state.status])
  // Only while shown, and with the latest onClose from a ref: a listener kept
  // on at all times re-rendered the page on every Escape, which dropped the
  // "Before you submit" dialog's own Escape listener mid-dispatch.
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  if (state.status === 'idle') return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        role={state.status === 'error' ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        aria-busy={state.status === 'submitting' ? true : undefined}
        className="w-full max-w-md overflow-hidden rounded-xl bg-white shadow-2xl focus:outline-none dark:bg-slate-900"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center justify-between border-b border-slate-200 px-5 py-3 dark:border-slate-800">
          <h2 id={titleId} className="text-base font-semibold">
            {state.status === 'done' ? 'Submitted' : state.status === 'error' ? 'Submission failed' : 'Submitting'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            // Distinct from the error footer's "Close" text button: two
            // controls with one accessible name are ambiguous to screen
            // readers and to role-based test locators.
            title="Close dialog"
            aria-label="Close dialog"
            className="rounded-md p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X size={16} />
          </button>
        </header>

        <div id={bodyId} className="p-5">
          {/* One live region from "Submitting" on, so the change to the
              outcome is announced (a region inserted together with its text
              often is not). A failure is an alert of its own, below. */}
          <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
            {state.status === 'submitting' ? 'Saving your work…' : state.status === 'done' ? 'Your work has been submitted. This attempt is now sealed.' : ''}
          </p>
          {state.status === 'submitting' && (
            <div aria-hidden className="flex items-center gap-3 rounded-lg bg-slate-50 px-4 py-6 text-sm text-slate-600 dark:bg-slate-800 dark:text-slate-300">
              <Loader2 size={18} className="animate-spin text-violet-500" />
              Saving your work…
            </div>
          )}

          {state.status === 'done' && (
            <div className="space-y-4">
              <div className="flex items-start gap-3 rounded-xl bg-emerald-50 p-4 ring-1 ring-inset ring-emerald-200 dark:bg-emerald-900/20 dark:ring-emerald-900/40">
                <CheckCircle2 size={26} className="mt-0.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <div>
                  <p className="text-sm font-medium text-emerald-800 dark:text-emerald-200">
                    Your work has been submitted.
                  </p>
                  <p className="mt-1 text-xs text-emerald-700/90 dark:text-emerald-300/80">
                    This attempt is now sealed and your instructor can review your writing process.
                    Need to make changes? Start a new attempt.
                  </p>
                </div>
              </div>
              <div className="flex justify-end">
                <button
                  ref={actionRef}
                  type="button"
                  onClick={onClose}
                  className="rounded-md bg-slate-900 px-4 py-1.5 text-sm font-medium text-white hover:bg-slate-800 dark:bg-slate-200 dark:text-slate-900 dark:hover:bg-white"
                >
                  Done
                </button>
              </div>
            </div>
          )}

          {state.status === 'error' && (
            <div className="space-y-4">
              <div role="alert" className="flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-300">
                <AlertTriangle size={18} className="mt-0.5 shrink-0" />
                <div>
                  <p className="font-medium">We couldn't save your submission.</p>
                  <p className="mt-1 break-words text-xs">{state.error}</p>
                </div>
              </div>
              <div className="flex justify-end">
                <button
                  ref={actionRef}
                  type="button"
                  onClick={onClose}
                  className="rounded-md bg-slate-900 px-4 py-1.5 text-sm font-medium text-white hover:bg-slate-800 dark:bg-slate-200 dark:text-slate-900 dark:hover:bg-white"
                >
                  Close
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

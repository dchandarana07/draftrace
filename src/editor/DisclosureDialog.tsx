import { useEffect, useId, useRef, useState, type RefObject } from 'react'
import { Sparkles, Clipboard, User, X } from '../ui/icons'
import type { SubmissionDisclosure } from '../lib/api'

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'

/**
 * A modal's keyboard focus, the same pattern as ConfirmDialog and Onboarding:
 * while `active`, focus starts inside the panel (`initial`, else the panel
 * itself), Tab and Shift+Tab stay inside it, and on close focus goes back to
 * where it was, or to `fallback` when that element is gone or disabled (the
 * Submit button is disabled while a submission is in flight).
 */
export function useModalFocus(
  active: boolean,
  panel: RefObject<HTMLElement | null>,
  initial?: () => HTMLElement | null | undefined,
  fallback?: () => HTMLElement | null | undefined,
): void {
  const initialRef = useRef(initial)
  initialRef.current = initial
  const fallbackRef = useRef(fallback)
  fallbackRef.current = fallback
  useEffect(() => {
    if (!active) return
    const previous = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement
      : null
    ;(initialRef.current?.() ?? panel.current)?.focus()
    const onKey = (e: KeyboardEvent) => {
      const root = panel.current
      if (e.key !== 'Tab' || !root) return
      const items = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.getClientRects().length > 0)
      const at = document.activeElement
      if (items.length === 0) { e.preventDefault(); root.focus(); return }
      const first = items[0], last = items[items.length - 1]
      if (!root.contains(at)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); return }
      if (e.shiftKey && (at === first || at === root)) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      const usable = (el: HTMLElement | null | undefined): el is HTMLElement =>
        !!el && el.isConnected && !el.hasAttribute('disabled')
      if (usable(previous)) previous.focus()
      else {
        const back = fallbackRef.current?.()
        if (usable(back)) back.focus()
      }
    }
  }, [active, panel])
}

type Props = {
  open: boolean
  onSubmit: (disclosure: SubmissionDisclosure) => void
  onSkip: () => void
  onClose: () => void
}

/**
 * Optional-but-recorded pre-submit disclosure. The student can answer or
 * skip; either way the decision is captured on the submission so the
 * instructor sees what the student said about their own process.
 *
 * Submitting seals the attempt, so the footer keeps three distinct meanings
 * apart: Cancel (back to writing, nothing recorded), submit WITHOUT answering
 * (recorded as skipped), and submit WITH answers — which stays disabled until
 * a box is ticked, so an untouched form can never be recorded as a declaration
 * that the student used nothing and also did not write it themselves.
 *
 * Decision rationale: project_v2_design_decisions memory — disclosure stays
 * optional to preserve agency, and the skip itself is a signal (not a flag).
 */
export function DisclosureDialog({ open, onSubmit, onSkip, onClose }: Props) {
  const panelRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const descriptionId = useId()
  // Focus starts on the first question, not on the page behind the modal.
  useModalFocus(open, panelRef, () => panelRef.current?.querySelector<HTMLElement>('input[type="checkbox"]:not([disabled])'))
  const [usedAI, setUsedAI] = useState(false)
  const [aiDetails, setAiDetails] = useState('')
  const [pastedExternal, setPastedExternal] = useState(false)
  const [pasteDetails, setPasteDetails] = useState('')
  const [selfOnly, setSelfOnly] = useState(false)

  useEffect(() => {
    if (open) {
      setUsedAI(false)
      setAiDetails('')
      setPastedExternal(false)
      setPasteDetails('')
      setSelfOnly(false)
    }
  }, [open])

  // The listener is added once per opening and reads the latest onClose from
  // a ref. Re-adding it whenever the parent re-rendered (a new onClose each
  // time) dropped it mid-dispatch: another Escape listener re-rendered the
  // page between listeners, and this one was removed before its turn, so
  // Escape never closed the dialog.
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      // Escape DISMISSES the dialog without submitting. It must NOT call onSkip
      // — onSkip finalizes (seals) the attempt, so a stray Esc would
      // irreversibly submit. Closing leaves the draft editable.
      if (e.key === 'Escape') onCloseRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  if (!open) return null

  const answered = usedAI || pastedExternal || selfOnly
  const handleSubmit = () => {
    if (!answered) return
    onSubmit({
      usedAI,
      aiDetails: usedAI ? aiDetails.trim() || undefined : undefined,
      pastedExternal,
      pasteDetails: pastedExternal ? pasteDetails.trim() || undefined : undefined,
      selfOnly,
      skipped: false,
      answeredAt: new Date().toISOString(),
    })
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 px-4 dark:bg-slate-950/70"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="w-full max-w-lg overflow-hidden rounded-xl bg-white shadow-2xl ring-1 ring-slate-200 focus:outline-none dark:bg-slate-900 dark:ring-slate-800"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
      >
        <header className="flex items-start justify-between border-b border-slate-200 px-5 py-3 dark:border-slate-800">
          <div>
            <h2 id={titleId} className="text-sm font-semibold text-slate-800 dark:text-slate-100">
              Before you submit
            </h2>
            <p id={descriptionId} className="mt-0.5 text-xs leading-snug text-slate-500 dark:text-slate-400">
              These are optional. Your answers go to your instructor with your submission,
              to explain how you worked. DraftTrace does not score them.
            </p>
            <p className="mt-1 text-xs font-medium leading-snug text-slate-600 dark:text-slate-300">
              Submitting is final: you won't be able to edit this attempt afterwards.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            title="Cancel and keep writing"
            aria-label="Cancel and keep writing"
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800"
          >
            <X size={16} />
          </button>
        </header>

        <div className="space-y-3 px-5 py-4">
          <CheckBlock
            icon={<Sparkles size={14} />}
            label="I used an AI assistant"
            checked={usedAI}
            onChange={setUsedAI}
            disabled={selfOnly}
          >
            {usedAI && (
              <input
                type="text"
                value={aiDetails}
                onChange={(e) => setAiDetails(e.target.value)}
                placeholder="Which tool, what for? (optional)"
                className={inputClass}
              />
            )}
          </CheckBlock>

          <CheckBlock
            icon={<Clipboard size={14} />}
            label="I included pasted text from another source"
            checked={pastedExternal}
            onChange={setPastedExternal}
            disabled={selfOnly}
          >
            {pastedExternal && (
              <input
                type="text"
                value={pasteDetails}
                onChange={(e) => setPasteDetails(e.target.value)}
                placeholder="Where from? (optional)"
                className={inputClass}
              />
            )}
          </CheckBlock>

          <CheckBlock
            icon={<User size={14} />}
            label="I wrote this entirely myself"
            checked={selfOnly}
            onChange={(v) => {
              setSelfOnly(v)
              if (v) {
                setUsedAI(false)
                setPastedExternal(false)
              }
            }}
          />
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3 dark:border-slate-800 dark:bg-slate-900/60">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            Cancel — keep writing
          </button>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={onSkip}
              className="rounded-md px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-800"
              title="Submit now without answering these questions — that you skipped them is recorded too"
            >
              Submit without answering
            </button>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={!answered}
              title={answered ? 'Submit now with the answers you ticked' : 'Tick at least one box to submit with your answers'}
              className="rounded-md bg-violet-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm transition hover:bg-violet-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Submit with my answers
            </button>
          </div>
        </footer>
      </div>
    </div>
  )
}

const inputClass =
  'mt-1.5 w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-sm text-slate-800 placeholder:text-slate-400 focus:border-violet-400 focus:outline-none focus:ring-2 focus:ring-violet-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:focus:border-violet-600 dark:focus:ring-violet-900/40'

function CheckBlock({
  icon,
  label,
  checked,
  onChange,
  disabled,
  children,
}: {
  icon: React.ReactNode
  label: string
  checked: boolean
  onChange: (v: boolean) => void
  disabled?: boolean
  children?: React.ReactNode
}) {
  return (
    <label
      className={`block rounded-md border px-3 py-2.5 transition ${
        checked
          ? 'border-violet-300 bg-violet-50 dark:border-violet-700 dark:bg-violet-900/20'
          : 'border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-800'
      } ${disabled ? 'opacity-50' : 'cursor-pointer'}`}
    >
      <div className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          className="h-3.5 w-3.5"
        />
        <span className="inline-flex items-center gap-1.5 text-sm text-slate-800 dark:text-slate-100">
          <span className="text-slate-400">{icon}</span>
          {label}
        </span>
      </div>
      {children}
    </label>
  )
}

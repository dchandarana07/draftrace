/**
 * Student landing: assignments first (Turnitin-style), the editor second.
 * The student always knows WHERE their work goes before they write a word —
 * each card is one assignment with its availability window, their attempt
 * history, and exactly one obvious action.
 */
import { useEffect, useRef, useState } from 'react'
import {
  CalendarClock,
  ChevronRight,
  CheckCircle2,
  CircleDashed,
  FileText,
  Loader2,
  Lock,
  PenLine,
} from '../ui/icons'
import { api } from '../lib/api'
import { assignmentButtonLabel, withoutStatus } from '../lib/studentUx'
import { ConfirmDialog } from './ConfirmDialog'
import { when } from '../lib/dateFormat'

export type MyAssignment = Awaited<ReturnType<typeof api.myAssignments>>['assignments'][number]

// DOMParser documents are inert: unlike innerHTML on a live-document element,
// parsing here never runs <img onerror> or other handlers in the instructions.
function stripHtml(html: string): string {
  const text = new DOMParser().parseFromString(html, 'text/html').body.textContent
  return text?.replace(/\s+/g, ' ').trim() ?? ''
}

function fmtDate(iso: string | null): string | null {
  if (!iso) return null
  return when(iso)
}

/** The student's standing on one assignment, derived from their attempts. */
function status(a: MyAssignment): {
  label: string
  action: 'start' | 'continue' | 'new_attempt' | 'none'
  actionLabel: string
} {
  const open = a.attempts.find((t) => !t.submittedAt)
  const submitted = a.attempts.filter((t) => t.submittedAt)
  if (a.kind === 'code') {
    // One attempt, in the coding workspace; its tab opens from here. An attempt
    // can always be reached, whatever the window says (its entry page lets it
    // continue, or shows the record once submitted): opening again, closing,
    // or unpublishing stops only new attempts.
    if (open) return { label: 'In progress', action: 'continue', actionLabel: 'Continue' }
    if (submitted.length) return { label: 'Submitted', action: 'continue', actionLabel: 'View your record' }
    if (a.state === 'locked_until') return { label: 'Not yet open', action: 'none', actionLabel: `Opens ${fmtDate(a.unlockAt)}` }
    if (a.state === 'closed') return { label: 'Closed without submission', action: 'none', actionLabel: 'Closed' }
    if (a.state === 'unpublished') return { label: 'Not available', action: 'none', actionLabel: 'Not available' }
    return { label: 'Not started', action: 'start', actionLabel: 'Open the workspace' }
  }
  if (a.state === 'locked_until')
    return { label: 'Not yet open', action: 'none', actionLabel: `Opens ${fmtDate(a.unlockAt)}` }
  if (a.state === 'closed') {
    return submitted.length > 0
      ? { label: `Submitted · attempt ${submitted.length}`, action: 'none', actionLabel: 'Closed' }
      : { label: 'Closed without submission', action: 'none', actionLabel: 'Closed' }
  }
  if (open)
    return {
      label: submitted.length > 0 ? `Attempt ${a.attempts.length} in progress` : 'In progress',
      action: 'continue',
      actionLabel: 'Continue writing',
    }
  if (submitted.length > 0)
    return {
      label: `Submitted · attempt ${submitted.length}`,
      action: 'new_attempt',
      actionLabel: 'Start new attempt',
    }
  return { label: 'Not started', action: 'start', actionLabel: 'Start writing' }
}

export function AssignmentHome({
  onOpenAssignment,
  onOpenPersonal,
  refreshKey,
}: {
  /** Resolves to null once the assignment is open, or to a student-readable
   *  reason when it could not be opened (so the card can offer a retry). */
  onOpenAssignment: (assignmentId: string) => Promise<string | null>
  onOpenPersonal: () => void
  /** Bump to refetch (e.g. after a submission). */
  refreshKey?: number
}) {
  const [data, setData] = useState<MyAssignment[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [opening, setOpening] = useState<string | null>(null)
  const [openError, setOpenError] = useState<{ id: string; message: string } | null>(null)
  /** A submitted assignment: starting again is deliberate, so ask first. */
  const [confirmNew, setConfirmNew] = useState<MyAssignment | null>(null)
  const [reload, setReload] = useState(0)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])

  const open = async (id: string) => {
    if (opening) return
    setOpening(id)
    setOpenError(null)
    let failure: string | null
    try {
      failure = await onOpenAssignment(id)
    } catch (err) {
      failure = withoutStatus((err as Error).message ?? '')
    }
    // Success unmounts this list; a failure must always release the button.
    if (!alive.current) return
    setOpening(null)
    if (failure !== null) {
      setOpenError({ id, message: failure || 'Could not open this assignment. Check your connection and try again.' })
    }
  }

  useEffect(() => {
    let cancelled = false
    api
      .myAssignments()
      .then((r) => {
        if (cancelled) return
        setData(r.assignments)
        setError(null)
      })
      .catch(() => {
        // Keep a list that already loaded; only a first load has nothing to show.
        if (!cancelled) setError('Could not load your assignments. Check your connection and try again.')
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey, reload])

  return (
    <div className="min-h-screen bg-slate-100 dark:bg-slate-950">
      <div className="mx-auto max-w-3xl px-6 py-10">
        <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">Assignments</h1>
        <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
          Your work is recorded as you write — the process is your evidence.
        </p>

        {error && (
          <p role="alert" className="mt-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-300">
            {error}
            <button
              type="button"
              onClick={() => { setError(null); setReload((n) => n + 1) }}
              className="ml-3 font-medium underline underline-offset-2"
            >
              Try again
            </button>
          </p>
        )}

        {!data && !error && (
          <div className="mt-6 space-y-3 animate-pulse" aria-hidden>
            {[0, 1].map((i) => (
              <div key={i} className="h-28 rounded-xl bg-slate-200/70 dark:bg-slate-800/70" />
            ))}
          </div>
        )}

        {data && data.length === 0 && (
          <div className="mt-6 rounded-xl border-2 border-dashed border-slate-200 bg-slate-50/50 px-6 py-12 text-center text-sm text-slate-500 dark:border-slate-700 dark:bg-slate-900/40">
            No assignments here yet. Open DraftTrace from an assignment in your course, and your
            course's assignments will be listed here.
          </div>
        )}

        <div className="mt-6 space-y-3">
          {data?.map((a) => {
            const st = status(a)
            const desc = a.instructions ? stripHtml(a.instructions) : null
            const due = fmtDate(a.dueAt)
            const clickable = st.action !== 'none'
            return (
              <div
                key={a.id}
                className={`card-enter rounded-xl border border-slate-200 bg-white p-5 shadow-sm transition-all duration-200 dark:border-slate-800 dark:bg-slate-900 ${
                  clickable
                    ? 'hover:-translate-y-0.5 hover:border-violet-300 hover:shadow-md motion-reduce:transition-none dark:hover:border-violet-700'
                    : 'opacity-80'
                }`}
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="font-semibold text-slate-800 dark:text-slate-100">
                        {a.title}
                      </h2>
                      <StatusChip assignment={a} />
                    </div>
                    {desc && (
                      <p className="mt-1.5 line-clamp-2 text-[13px] leading-snug text-slate-500 dark:text-slate-400">
                        {desc}
                      </p>
                    )}
                    <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                      {due && (
                        <span className="inline-flex items-center gap-1">
                          <CalendarClock size={12} /> Due {due}
                        </span>
                      )}
                      <span className="inline-flex items-center gap-1">
                        {st.label.startsWith('Submitted') ? (
                          <CheckCircle2 size={12} className="text-emerald-500" />
                        ) : st.label.includes('progress') ? (
                          <PenLine size={12} className="text-violet-500" />
                        ) : (
                          <CircleDashed size={12} />
                        )}
                        {st.label}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={!clickable || opening !== null}
                    aria-busy={opening === a.id}
                    onClick={() => {
                      // A coding assignment opens in a tab of its own, through the course hand-off page.
                      if (a.kind === 'code') window.location.assign(`/api/code/lms/open/${encodeURIComponent(a.id)}`)
                      else if (st.action === 'new_attempt') setConfirmNew(a)
                      else void open(a.id)
                    }}
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium transition ${
                      clickable
                        ? 'bg-violet-600 text-white shadow-sm hover:bg-violet-700'
                        : 'cursor-default border border-slate-200 bg-slate-50 text-slate-400 dark:border-slate-700 dark:bg-slate-800'
                    }`}
                  >
                    {opening === a.id ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : !clickable ? (
                      <Lock size={12} />
                    ) : (
                      <ChevronRight size={13} />
                    )}
                    {assignmentButtonLabel({
                      opening: opening === a.id,
                      failed: openError?.id === a.id,
                      clickable,
                      actionLabel: st.actionLabel,
                    })}
                  </button>
                </div>
                {openError?.id === a.id && (
                  <p role="alert" className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-900/20 dark:text-amber-200">
                    {openError.message}
                  </p>
                )}
              </div>
            )
          })}
        </div>

        {/* Free writing stays available, clearly separated from graded work. */}
        <button
          type="button"
          onClick={onOpenPersonal}
          className="mt-8 flex w-full items-center justify-between rounded-xl border border-dashed border-slate-300 bg-white/60 px-5 py-4 text-left transition hover:border-slate-400 hover:bg-white dark:border-slate-700 dark:bg-slate-900/40 dark:hover:bg-slate-900"
        >
          <span className="flex items-center gap-2.5 text-sm text-slate-600 dark:text-slate-300">
            <FileText size={15} className="text-slate-400" />
            Personal documents
            <span className="text-xs text-slate-500 dark:text-slate-400">— drafts and notes, not tied to an assignment</span>
          </span>
          <ChevronRight size={15} className="text-slate-400" />
        </button>
      </div>
      {confirmNew && (
        <ConfirmDialog
          title={`Start a new attempt on “${confirmNew.title}”?`}
          confirmLabel={`Start attempt ${confirmNew.attempts.length + 1}`}
          cancelLabel="Not now"
          onCancel={() => setConfirmNew(null)}
          onConfirm={() => {
            const id = confirmNew.id
            setConfirmNew(null)
            void open(id)
          }}
        >
          You have already submitted this assignment. A new attempt starts from a blank page and is
          recorded separately. Your submitted work stays on record and is not changed.
        </ConfirmDialog>
      )}
    </div>
  )
}

function StatusChip({ assignment: a }: { assignment: MyAssignment }) {
  if (a.state === 'locked_until')
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:border-amber-900/50 dark:bg-amber-900/20 dark:text-amber-300">
        <Lock size={9} /> Opens {fmtDate(a.unlockAt)}
      </span>
    )
  if (a.state === 'closed')
    return (
      <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500 dark:border-slate-700 dark:bg-slate-800">
        Closed {fmtDate(a.lockAt)}
      </span>
    )
  if (a.lockAt)
    return (
      <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:border-emerald-900/50 dark:bg-emerald-900/20 dark:text-emerald-300">
        Open until {fmtDate(a.lockAt)}
      </span>
    )
  return null
}

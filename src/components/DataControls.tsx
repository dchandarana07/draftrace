/**
 * Staff controls over stored student data, with in-app confirmation:
 *   - AttemptDataPanel: on a report, which data notice applied to this attempt,
 *     and "Delete this attempt…"
 *   - DeleteAssignmentData: on the assignments list, "Delete student data…"
 * The server decides who may delete and refuses attempts still being written
 * (server/routes/dataControls.ts); this UI only asks and explains.
 */
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { AlertTriangle, Shield, Trash2 } from '../ui/icons'
import { ConfirmDialog } from './ConfirmDialog'
import { dataApi, plainError } from '../lib/dataApi'
import { describeNoticeStamp } from '../lib/dataNotice'
import type { ServerSession } from '../lib/api'

/** A refusal, said once: the server's own reason may already say "Nothing
 *  was deleted." (the coding controls do the same). */
export function nothingDeleted(why: string): string {
  return /nothing was deleted/i.test(why) ? why : `Nothing was deleted. ${why}`
}

function ErrorLine({ message }: { message: string }) {
  return (
    <p role="alert" className="mt-2 flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-300">
      <AlertTriangle size={12} className="mt-0.5 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{message}</span>
    </p>
  )
}

export function AttemptDataPanel({ session, studentName, backTo, canDelete = true }: {
  session: ServerSession
  studentName: string
  backTo: string
  /** False for read-only viewers (a course's TAs): the notice stamp still
   *  shows, the delete control does not (the server refuses it anyway). */
  canDelete?: boolean
}) {
  const navigate = useNavigate()
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const remove = async () => {
    setBusy(true)
    setError(null)
    try {
      await dataApi.deleteAttempt(session.id)
      navigate(backTo, { replace: true })
    } catch (err) {
      setError(nothingDeleted(plainError(err)))
      setConfirming(false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      aria-labelledby="attempt-data-heading"
      className="mt-6 rounded-lg border border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900"
    >
      <h2 id="attempt-data-heading" className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
        <Shield size={13} /> Data and privacy
      </h2>
      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 flex-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
          {describeNoticeStamp(session.noticeVersion, session.noticeMode)}
        </p>
        {canDelete && <button
          type="button"
          onClick={() => { setError(null); setConfirming(true) }}
          className="inline-flex items-center gap-1 rounded-md border border-red-200 bg-white px-2.5 py-1 text-xs font-medium text-red-700 transition hover:bg-red-50 dark:border-red-900/50 dark:bg-slate-900 dark:text-red-300 dark:hover:bg-red-900/20"
        >
          <Trash2 size={12} /> Delete this attempt…
        </button>}
      </div>
      {error && <ErrorLine message={error} />}
      {confirming && (
        <ConfirmDialog
          title={`Delete ${studentName}'s attempt?`}
          confirmLabel={busy ? 'Deleting…' : 'Delete permanently'}
          tone="danger"
          busy={busy}
          onConfirm={() => void remove()}
          onCancel={() => { if (!busy) setConfirming(false) }}
        >
          This permanently removes this attempt from DraftTrace: the writing, its replay, Ask AI
          conversation, sources and measures. It cannot be undone. Copies you already exported are not
          affected. If their time is not up, or they had the attempt open in the last 15 minutes,
          nothing is deleted.
        </ConfirmDialog>
      )}
    </section>
  )
}

export function DeleteAssignmentData({
  assignment,
  onDeleted,
}: {
  assignment: { id: string; title: string; sessions: number }
  onDeleted: () => void
}) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const n = assignment.sessions

  const remove = async () => {
    setBusy(true)
    setError(null)
    try {
      const r = await dataApi.deleteAssignmentData(assignment.id)
      setDone(`Deleted ${r.sessions} student attempt${r.sessions === 1 ? '' : 's'}.`)
      setConfirming(false)
      onDeleted()
    } catch (err) {
      setError(nothingDeleted(plainError(err)))
      setConfirming(false)
    } finally {
      setBusy(false)
    }
  }

  if (n === 0 && !done && !error) return null
  return (
    <div className="px-5 pb-2.5">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {done && <span role="status" className="text-[11px] text-slate-600 dark:text-slate-400">{done}</span>}
        {n > 0 && (
          <button
            type="button"
            onClick={() => { setError(null); setDone(null); setConfirming(true) }}
            className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] font-medium text-slate-500 underline-offset-2 transition hover:text-red-700 hover:underline dark:text-slate-400 dark:hover:text-red-300"
          >
            <Trash2 size={11} /> Delete student data…
          </button>
        )}
      </div>
      {error && <ErrorLine message={error} />}
      {confirming && (
        <ConfirmDialog
          title={`Delete all student data for “${assignment.title}”?`}
          confirmLabel={busy ? 'Deleting…' : `Delete ${n} attempt${n === 1 ? '' : 's'}`}
          tone="danger"
          busy={busy}
          onConfirm={() => void remove()}
          onCancel={() => { if (!busy) setConfirming(false) }}
        >
          This permanently removes {n === 1 ? 'the 1 student attempt' : `all ${n} student attempts`} at this
          assignment: their writing, replays, Ask AI conversations, sources and measures. It cannot be
          undone. The assignment itself stays. Copies you already exported are not affected; if you need
          one, download the export from the submissions page first. If any student's time is not up, or
          anyone had their attempt open in the last 15 minutes, nothing is deleted.
        </ConfirmDialog>
      )}
    </div>
  )
}

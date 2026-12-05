/**
 * The data notice and the staff delete controls for coding assignments. The
 * writing app's own (src/components/DataNotice.tsx, DataControls.tsx) describe
 * writing data, Ask AI and exports, which coding attempts do not have, so the
 * coding pages use these, built the same way:
 *   - CodeDataNotice: the notice (src/lib/code/dataNotice.ts), on the entry
 *     page and the student's own record page
 *   - CodeAttemptDataPanel: on the staff record page, which notice the attempt
 *     began under, and "Delete this attempt…" for those with write access
 *   - DeleteCodeAssignmentData: on the assignments list, "Delete student data…"
 * The server decides who may delete and refuses attempts still being worked
 * on (server/routes/dataControls.ts, server/lib/dataDeletion.ts); these only
 * ask and explain. Coding data can be deleted only when the server's
 * CODE_DELETION_ENABLED setting is on; otherwise no delete control shows, and
 * the notice gives its "kept" text (`deletable` below, from the server).
 */
import { useEffect, useId, useState } from 'react'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { AlertTriangle, Shield, Trash2 } from '../../ui/icons'
import { codeNoticeSections, describeCodeNoticeStamp } from '../../lib/code/dataNotice'
import { codeApi } from '../api'

/** Whether the server lets staff delete coding records (GET /api/code/settings), asked once
 *  per page load; null until it answers, and false if it cannot be asked. */
let deletionSetting: Promise<boolean> | null = null
export function useCodeDeletion(): boolean | null {
  const [on, setOn] = useState<boolean | null>(null)
  useEffect(() => {
    let live = true
    deletionSetting ??= fetch('/api/code/settings', { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { dataDeletion?: unknown } | null) => j?.dataDeletion === true, () => false)
    void deletionSetting.then((v) => { if (live) setOn(v) })
    return () => { live = false }
  }, [])
  return on
}

/** `deletable`: the server lets staff delete coding records (its text of the notice). */
export function CodeDataNotice({ title = 'About your data', className = '', deletable }: { title?: string; className?: string; deletable: boolean }) {
  const headingId = useId()
  return (
    <section aria-labelledby={headingId} data-testid="code-data-notice" className={`rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm leading-6 text-slate-700 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-300 ${className}`}>
      <h2 id={headingId} className="font-medium text-slate-900 dark:text-slate-100">{title}</h2>
      <dl className="mt-2 space-y-3">
        {codeNoticeSections(deletable).map((s) => (
          <div key={s.id}>
            <dt className="text-[13px] font-medium text-slate-800 dark:text-slate-200">{s.heading}</dt>
            <dd className="mt-0.5 space-y-1.5 text-[13px] leading-relaxed text-slate-600 dark:text-slate-300">
              <p>{s.body}</p>
              {s.points && (
                <ul className="list-disc space-y-1 pl-5 marker:text-slate-400">
                  {s.points.map((p) => <li key={p}>{p}</li>)}
                </ul>
              )}
              {s.after && <p>{s.after}</p>}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

function ErrorLine({ message }: { message: string }) {
  return (
    <p role="alert" className="mt-2 flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-300">
      <AlertTriangle size={12} className="mt-0.5 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{message}</span>
    </p>
  )
}

/** The words for a delete that failed: says once that nothing was deleted, then why. */
export const failed = (err: unknown) => {
  const text = err instanceof Error ? err.message : ''
  const why = /^(Failed to fetch|NetworkError|Load failed)/i.test(text) ? 'Could not reach the server. Check your connection and try again.' : text || 'Something went wrong. Please try again.'
  // The server's own refusals already say that nothing was deleted: said once.
  return /nothing was deleted/i.test(why) ? why : `Nothing was deleted. ${why}`
}

export function CodeAttemptDataPanel({ attemptId, studentName, notice, canDelete, onDeleted }: {
  attemptId: string
  studentName: string
  notice: { version: number | null; mode: string | null } | undefined
  /** False for read-only viewers (a course's TAs): the stamp shows, the control does not. */
  canDelete: boolean
  onDeleted: () => void
}) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const remove = async () => {
    setBusy(true)
    setError(null)
    try {
      await codeApi.deleteAttempt(attemptId)
      setConfirming(false)
      onDeleted()
    } catch (err) {
      setError(failed(err))
      setConfirming(false)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section aria-labelledby="code-attempt-data-heading" className="rounded-xl border border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900">
      <h2 id="code-attempt-data-heading" className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
        <Shield size={13} /> Data and privacy
      </h2>
      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 flex-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
          {describeCodeNoticeStamp(notice?.version, notice?.mode)}
        </p>
        {canDelete && (
          <button
            type="button"
            onClick={() => { setError(null); setConfirming(true) }}
            className="inline-flex items-center gap-1 rounded-md border border-red-200 bg-white px-2.5 py-1 text-xs font-medium text-red-700 transition hover:bg-red-50 dark:border-red-900/50 dark:bg-slate-900 dark:text-red-300 dark:hover:bg-red-900/20"
          >
            <Trash2 size={12} /> Delete this attempt…
          </button>
        )}
      </div>
      {error && <ErrorLine message={error} />}
      {confirming && (
        <ConfirmDialog
          title={`Delete ${studentName || 'this student'}'s attempt?`}
          confirmLabel={busy ? 'Deleting…' : 'Delete permanently'}
          tone="danger"
          busy={busy}
          onConfirm={() => void remove()}
          onCancel={() => { if (!busy) setConfirming(false) }}
        >
          This permanently removes this attempt from DraftTrace: the files, the record and its replay, runs and
          their output, notes and the reflection. It cannot be undone. If their time is not up, or the attempt was
          open in the last 15 minutes, nothing is deleted. A workspace still open on it stops and tells the student.
        </ConfirmDialog>
      )}
    </section>
  )
}

/** What an assignment-wide deletion removed, in the instructor's words: coding attempts, and
 *  (counted apart) writing sessions opened on the row before setup made it a coding assignment. */
export function deletedCodeDataText(r: { attempts: number; sessions: number }): string {
  const attempts = `${r.attempts} student attempt${r.attempts === 1 ? '' : 's'}`
  if (!r.sessions) return `Deleted ${attempts}.`
  return `Deleted ${attempts} and ${r.sessions} writing session${r.sessions === 1 ? '' : 's'} opened before this was a coding assignment.`
}

export function DeleteCodeAssignmentData({ assignment, onDeleted }: {
  assignment: { id: string; title: string; sessions: number }
  onDeleted: () => void
}) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const allowed = useCodeDeletion()
  // The instructor list reports a coding assignment's attempts as `sessions`.
  const n = assignment.sessions
  const remove = async () => {
    setBusy(true)
    setError(null)
    try {
      setDone(deletedCodeDataText(await codeApi.deleteAssignmentData(assignment.id)))
      setConfirming(false)
      onDeleted()
    } catch (err) {
      setError(failed(err))
      setConfirming(false)
    } finally {
      setBusy(false)
    }
  }
  // No control unless the server lets staff delete coding records.
  if (allowed !== true || (n === 0 && !done && !error)) return null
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
          coding assignment: their files, records and replays, runs and their output, notes and reflections. It
          cannot be undone. Any writing sessions students opened here before it was a coding assignment are deleted
          too. The assignment, its starter files and tests stay. DraftTrace has no export of coding
          records; anything copied from the record pages by hand is not affected. If any student's time is not up, or anyone had their attempt open
          in the last 15 minutes, nothing is deleted.
        </ConfirmDialog>
      )}
    </div>
  )
}

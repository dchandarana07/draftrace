/**
 * Route elements for coding assignments: the instructor's roster and record
 * pages and the student's own record. Loaded lazily from App.tsx so the
 * writing app does not carry this code.
 */
import { useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { CodeAssignmentDialog } from '../../code/CodeAssignmentDialog'
import { CodeApiError, codeApi, codeEntryLink } from '../../code/api'
import { isoToLocalInput } from '../../code/assignmentForm'
import type { SetupInfo } from '../../code/types'
import { ArrowLeft } from '../../ui/icons'
import { CodeAttemptLoader, CodeRosterLoader } from './loaders'
import { useSystemTheme } from '../../code/ui/useSystemTheme'

// The back link reads like the writing report's ("← Submissions"); actions keep a bordered button.
const backLink = 'inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100'
const button = 'shrink-0 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:border-slate-300 hover:text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'

function RosterActions({ assignmentId, token, canEdit, lmsOnly, onSaved }: { assignmentId: string; token: string | null; canEdit: boolean; lmsOnly: boolean; onSaved: () => void }) {
  const [editing, setEditing] = useState(false)
  const [copied, setCopied] = useState(false)
  return (
    <div className="flex items-center gap-2">
      {lmsOnly && <span className="text-xs text-slate-500 dark:text-slate-400">Students start from Canvas</span>}
      {token && !lmsOnly && (
        <button
          type="button"
          className={button}
          onClick={() => {
            void navigator.clipboard.writeText(codeEntryLink(token)).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 2000)
            })
          }}
        >
          {copied ? 'Link copied' : 'Copy student link'}
        </button>
      )}
      {canEdit && <button type="button" className={button} onClick={() => setEditing(true)}>Edit assignment</button>}
      {editing && (
        <CodeAssignmentDialog mode="edit" assignmentId={assignmentId} onClose={() => setEditing(false)} onSaved={onSaved} />
      )}
    </div>
  )
}

export function InstructorCodeRoster() {
  const { assignmentId = '' } = useParams()
  const navigate = useNavigate()
  // Bumped after an edit so the roster reloads with the new title and dates.
  const [version, setVersion] = useState(0)
  const href = (id: string) => `/instructor/code/${assignmentId}/attempts/${id}`
  return (
    <CodeRosterLoader
      key={version}
      assignmentId={assignmentId}
      attemptHref={href}
      onOpenAttempt={(id, e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return
        e.preventDefault()
        navigate(href(id))
      }}
      back={<Link to="/instructor" className={backLink}><ArrowLeft size={13} /> Assignments</Link>}
      actions={(roster) => (
        <RosterActions
          assignmentId={assignmentId}
          token={roster.assignment.entryToken ?? null}
          canEdit={roster.canEdit !== false}
          lmsOnly={roster.config.lmsOnly === true}
          onSaved={() => setVersion((v) => v + 1)}
        />
      )}
    />
  )
}

export function InstructorCodeAttempt() {
  const { assignmentId = '', attemptId = '' } = useParams()
  const navigate = useNavigate()
  return (
    <CodeAttemptLoader
      attemptId={attemptId}
      attemptHref={(id) => `/instructor/code/${assignmentId}/attempts/${id}`}
      back={<Link to={`/instructor/code/${assignmentId}`} className={backLink}><ArrowLeft size={13} /> Attempts</Link>}
      onDeleted={() => navigate(`/instructor/code/${assignmentId}`, { replace: true })}
    />
  )
}

export function StudentCodeRecord() {
  const { token = '', attemptId = '' } = useParams()
  // The student arrives from the workspace, which follows the system's dark or light setting.
  useSystemTheme()
  return <CodeAttemptLoader attemptId={attemptId} back={<a href={`/c/${encodeURIComponent(token)}`} className={backLink}><ArrowLeft size={13} /> Back</a>} />
}

/**
 * A course's assignment (tied to a Canvas assignment) becoming a coding
 * assignment. An instructor's launch of a Canvas link meant for code lands
 * here until it is decided: set up as code (the same launch then opens the
 * roster), or kept as a writing assignment (the launch then opens it as
 * writing for everyone, and students can write in it).
 */
export function InstructorCodeSetup() {
  const { assignmentId = '' } = useParams()
  const navigate = useNavigate()
  const [info, setInfo] = useState<SetupInfo | null>(null)
  const [error, setError] = useState('')
  const [open, setOpen] = useState(false)
  const [keeping, setKeeping] = useState(false)
  const [keepError, setKeepError] = useState('')
  const keepWriting = () => {
    setKeeping(true)
    setKeepError('')
    codeApi.keepWriting(assignmentId).then(
      () => navigate(`/instructor/assignments/${encodeURIComponent(assignmentId)}`, { replace: true }),
      (err) => {
        setKeeping(false)
        setKeepError((err as Error).message)
      },
    )
  }
  useEffect(() => {
    let live = true
    codeApi.setupInfo(assignmentId).then(
      (r) => {
        if (!live) return
        if (r.isCode) navigate(`/instructor/code/${assignmentId}`, { replace: true })
        else setInfo(r)
      },
      (err) => live && setError(err instanceof CodeApiError && err.status === 404 ? 'This assignment was not found, or it is not one of your courses.' : (err as Error).message),
    )
    return () => {
      live = false
    }
  }, [assignmentId, navigate])
  const shell = 'flex min-h-screen items-center justify-center bg-slate-100 p-4 text-slate-900 dark:bg-slate-950 dark:text-slate-100'
  const panel = 'w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 text-sm leading-6 shadow-sm dark:border-slate-800 dark:bg-slate-900'
  if (error) return <div className={shell}><p className={panel} role="alert">{error}</p></div>
  if (!info) return <div className={shell}><p className="text-sm text-slate-600 dark:text-slate-400" role="status">Loading…</p></div>
  return (
    <div className={shell}>
      <main className={panel}>
        <p className="text-slate-500 dark:text-slate-400">Canvas assignment</p>
        <h1 className="mt-1 text-lg font-semibold">{info.assignment.title}</h1>
        {!info.canEdit ? (
          <p className="mt-3 text-slate-700 dark:text-slate-300">This assignment is not set up as a coding assignment yet. Only an instructor of this course can set it up.</p>
        ) : !info.convertible ? (
          <p className="mt-3 text-slate-700 dark:text-slate-300" role="alert">{info.reason}</p>
        ) : (
          <>
            {info.keptAsWriting ? (
              <p className="mt-3 text-slate-700 dark:text-slate-300">
                You chose to keep this as a writing assignment, so students open it in the writing editor. You can still set it up as a coding assignment while nobody has written in it.
              </p>
            ) : (
              <p className="mt-3 text-slate-700 dark:text-slate-300">
                This Canvas assignment is not a coding assignment yet. Set it up once: students who open it from Canvas then work in the coding workspace, under the name Canvas gives them. Until you choose, students who open it see that it is not set up yet.
              </p>
            )}
            <button type="button" onClick={() => setOpen(true)} className="mt-4 w-full rounded-lg bg-indigo-600 px-4 py-2.5 font-medium text-white hover:bg-indigo-700">Set up the coding assignment</button>
            {info.keptAsWriting ? (
              <Link to={`/instructor/assignments/${encodeURIComponent(assignmentId)}`} className="mt-2 block w-full rounded-lg border border-slate-200 px-4 py-2.5 text-center font-medium text-slate-700 hover:border-slate-300 hover:text-slate-900 dark:border-slate-700 dark:text-slate-300">Open the writing submissions</Link>
            ) : (
              <button type="button" disabled={keeping} onClick={keepWriting} className="mt-2 w-full rounded-lg border border-slate-200 px-4 py-2.5 font-medium text-slate-700 hover:border-slate-300 hover:text-slate-900 disabled:opacity-60 dark:border-slate-700 dark:text-slate-300">
                {keeping ? 'Saving…' : 'Keep this as a writing assignment'}
              </button>
            )}
            {keepError && <p className="mt-2 text-red-700 dark:text-red-300" role="alert">{keepError}</p>}
            {open && (
              <CodeAssignmentDialog
                mode="setup"
                assignmentId={assignmentId}
                initial={{
                  title: info.assignment.title,
                  opensAt: isoToLocalInput(info.assignment.unlockAt),
                  closesAt: isoToLocalInput(info.assignment.lockAt),
                  published: info.assignment.published !== 'false',
                }}
                onClose={() => setOpen(false)}
                onSaved={() => navigate(`/instructor/code/${assignmentId}`, { replace: true })}
              />
            )}
          </>
        )}
        <Link to="/instructor" className={`${backLink} mt-4`}><ArrowLeft size={13} /> Assignments</Link>
      </main>
    </div>
  )
}

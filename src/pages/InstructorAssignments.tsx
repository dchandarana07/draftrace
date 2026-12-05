import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { AlertTriangle, Check, ChevronRight, ClipboardList, Clock, Code2, Copy, Users, FileStack, Plus, RefreshCw, CalendarClock, Link2, Sparkles, X } from '../ui/icons'
import { api } from '../lib/api'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { useCurrentUser } from '../hooks/useCurrentUser'
import { RoleSwitcher } from '../components/RoleSwitcher'
import { QuizCreateDialog } from '../components/QuizCreateDialog'
import { CodeAssignmentDialog } from '../code/CodeAssignmentDialog'
import { DeleteAssignmentData } from '../components/DataControls'
import { DeleteCodeAssignmentData } from '../code/ui/DataControls'
import { HelpTip } from '../components/HelpTip'
import { InstructorOnboarding } from '../components/Onboarding'
import { LoadError, SignedOutNotice } from '../components/InstructorAccess'
import { ASK_AI_SETTINGS, ASK_AI_SETTING_HELP, ASK_AI_SETTING_LABEL, askAiSetting, askAiSettingPatch, normalizeAiLevel, type AskAiSetting } from '../lib/aiLevel'
import { availability, canTogglePublish, friendlyError, isPublished, isSignedOutError, publishChipSuffix, publishNote, quizLink, unpublishConfirmText, unpublishTooltip } from '../lib/instructorUi'
import { EMPTY_LIST_NOTE, READ_ONLY_NOTE, canvasSyncNote } from '../lib/courseAccessCopy'
import { when } from '../lib/dateFormat'

type Row = Awaited<ReturnType<typeof api.instructorAssignments>>['assignments'][number]

/**
 * Completion at a glance: submitted (green) → in progress (violet) →
 * not started (gray, only knowable from the Canvas roster). One bar per
 * assignment so the instructor reads the class state without clicking in.
 */
function CompletionBar({ a }: { a: Row }) {
  if (a.id === 'unassigned' || (a.students === 0 && a.enrolled == null)) return null
  const notStarted = a.notStarted ?? 0
  const denom = Math.max(a.enrolled ?? 0, a.students, 1)
  const seg = (n: number) => `${(n / denom) * 100}%`
  const parts: string[] = []
  if (a.submitted > 0) parts.push(`${a.submitted} submitted`)
  if (a.inProgress > 0) parts.push(`${a.inProgress} in progress`)
  if (a.notStarted != null && a.notStarted > 0) parts.push(`${a.notStarted} not started`)
  if (parts.length === 0) parts.push(a.enrolled != null ? 'no one has started yet' : 'no activity yet')
  return (
    <div className="mt-2 flex items-center gap-2.5">
      <div
        className="flex h-1.5 w-36 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700"
        title={parts.join(' · ')}
      >
        <div className="bg-emerald-500" style={{ width: seg(a.submitted) }} />
        <div className="bg-violet-400" style={{ width: seg(a.inProgress) }} />
        <div className="bg-slate-300 dark:bg-slate-600" style={{ width: seg(notStarted) }} />
      </div>
      <span className="text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
        {parts.join(' · ')}
      </span>
    </div>
  )
}

const ACTION_BTN =
  'inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 transition hover:border-indigo-300 hover:text-indigo-700 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-indigo-700 dark:hover:text-indigo-300'

const STATE_CHIP: Record<ReturnType<typeof availability>['state'], string> = {
  open: 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/50 dark:bg-emerald-900/20 dark:text-emerald-300',
  locked_until: 'border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-900/50 dark:bg-sky-900/20 dark:text-sky-300',
  closed: 'border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300',
  unpublished: 'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-900/50 dark:bg-amber-900/20 dark:text-amber-300',
}

/**
 * Per-assignment controls, rendered as their own row UNDER the card link —
 * never inside or on top of it — so a click on a control can't navigate and
 * every control is reachable by keyboard in a sensible order. Errors show in
 * this row, next to the control that caused them.
 */
function AssignmentActions({ a, onChange }: { a: Row; onChange: (patch: Partial<Row>) => void }) {
  const [busy, setBusy] = useState<null | 'publish' | 'rotate' | 'ai'>(null)
  const [confirm, setConfirm] = useState<null | 'rotate' | 'unpublish'>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  const published = isPublished(a)
  const avail = availability(a)
  const link = quizLink(window.location.origin, a)
  const togglable = canTogglePublish(a)
  const note = publishNote(a)

  const run = async (kind: 'publish' | 'rotate' | 'ai', what: string, fn: () => Promise<void>) => {
    setBusy(kind)
    setError(null)
    try {
      await fn()
    } catch (err) {
      setError(`Could not ${what}: ${friendlyError((err as Error).message)}`)
    } finally {
      setBusy(null)
      setConfirm(null)
    }
  }
  const setPublished = (next: boolean) =>
    run('publish', next ? 'publish' : 'unpublish', async () => {
      const r = await api.patchAssignment(a.id, { published: next })
      onChange({ published: r.assignment.published })
    })
  const rotate = () =>
    run('rotate', 'replace the link', async () => {
      const r = await api.rotateAssignmentToken(a.id)
      onChange({ entryToken: r.assignment.entryToken })
    })
  // Per-assignment Ask AI setting: Off / Clarify only / Coach (server-
  // enforced by the chat route). The level is fixed once anyone has started
  // (the server refuses a change), but Off stays available at any time, and
  // turning it back on returns to the fixed level.
  const aiSetting = askAiSetting(a.aiEnabled, a.aiLevel)
  const aiLevel = normalizeAiLevel(a.aiLevel)
  const levelFixed = a.sessions > 0
  const chooseAi = (next: AskAiSetting) => {
    if (next === aiSetting) return
    void run('ai', 'change Ask AI', async () => {
      const r = await api.patchAssignment(a.id, askAiSettingPatch(next))
      onChange({ aiEnabled: r.assignment.aiEnabled, aiLevel: r.assignment.aiLevel ?? a.aiLevel })
    })
  }
  const aiTitle =
    `Ask AI: ${ASK_AI_SETTING_LABEL[aiSetting]}. ${ASK_AI_SETTING_HELP[aiSetting]}` +
    (!levelFixed
      ? ' The level is fixed once a student starts.'
      // Off: the stored level was never shown to anyone, so it is not
      // described as a choice the instructor made.
      : aiSetting === 'off'
        ? ` Students have started, so the level can no longer change: if you turn Ask AI on, it runs as ${ASK_AI_SETTING_LABEL[aiLevel]} for every attempt.`
        : ` The level (${ASK_AI_SETTING_LABEL[aiLevel]}) is fixed now that students have started, so every attempt runs under the same setting. You can still turn Ask AI off or back on.`)
  const copy = async () => {
    if (!link) return
    setError(null)
    try {
      await navigator.clipboard.writeText(link)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      setError(`Could not copy automatically. The student link is ${link}`)
    }
  }

  return (
    <div className="border-t border-slate-100 px-5 py-2.5 dark:border-slate-800">
      <div className="flex flex-wrap items-center gap-2">
        <span
          title={avail.detail + publishChipSuffix(a)}
          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${STATE_CHIP[avail.state]}`}
        >
          {avail.state === 'open' ? <Check size={10} /> : <Clock size={10} />}
          {avail.label}
        </span>
        {/* The chip's explanation without a mouse (its title is hover-only). */}
        <HelpTip topic="when students can start">{avail.detail + publishChipSuffix(a)}</HelpTip>
        {a.mode === 'quiz' && a.timeLimitMin != null && (
          <span className="text-[11px] text-slate-500 dark:text-slate-400">{a.timeLimitMin} min time limit</span>
        )}
        {/* A timed coding assignment says its time limit too (added with the coding pages). */}
        {a.mode === 'code' && a.timeLimitMin != null && (
          <span className="text-[11px] text-slate-500 dark:text-slate-400">{a.timeLimitMin} min time limit</span>
        )}
        {togglable && (
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => (published ? setConfirm('unpublish') : void setPublished(true))}
            title={
              published
                ? unpublishTooltip(a.mode)
                : 'Let students start (within the open and close times, if you set any).'
            }
            className={
              published
                ? ACTION_BTN
                : 'inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-indigo-700 disabled:opacity-50'
            }
          >
            {busy === 'publish' ? 'Saving…' : published ? 'Unpublish' : 'Publish'}
          </button>
        )}
        {note && <span className="text-[11px] text-amber-700 dark:text-amber-300">{note}</span>}
        {link && (
          <>
            <button type="button" onClick={() => void copy()} title={link} className={ACTION_BTN}>
              {copied ? <Check size={11} /> : <Copy size={11} />}
              {copied ? 'Copied' : 'Copy student link'}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => setConfirm('rotate')}
              title="Replace the student link with a new one (for example if it leaked before class)"
              className={ACTION_BTN}
            >
              <RefreshCw size={11} className={busy === 'rotate' ? 'animate-spin' : ''} />
              New link
            </button>
          </>
        )}
        {a.mode !== 'code' && <>
        <label
          title={aiTitle}
          className={`ml-auto inline-flex items-center gap-1 rounded-full border py-0.5 pl-2 pr-1 text-[11px] font-medium transition focus-within:ring-2 focus-within:ring-indigo-300 dark:focus-within:ring-indigo-700 ${
            aiSetting !== 'off'
              ? 'border-yellow-200 bg-yellow-50 text-yellow-800 hover:border-yellow-300 dark:border-yellow-900/50 dark:bg-yellow-900/20 dark:text-yellow-200'
              : 'border-slate-200 bg-slate-50 text-slate-500 hover:border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400'
          }`}
        >
          <Sparkles size={10} aria-hidden /> Ask AI
          <select
            aria-label="Ask AI level"
            value={aiSetting}
            disabled={busy !== null}
            onChange={(e) => chooseAi(e.target.value as AskAiSetting)}
            className="cursor-pointer rounded bg-transparent font-medium outline-none disabled:cursor-wait disabled:opacity-50"
          >
            {ASK_AI_SETTINGS.map((opt) => {
              const locked = levelFixed && opt !== 'off' && opt !== aiLevel
              return (
                <option key={opt} value={opt} disabled={locked} className="bg-white text-slate-800 dark:bg-slate-900 dark:text-slate-100">
                  {ASK_AI_SETTING_LABEL[opt]}{locked ? ' (fixed: students started)' : ''}
                </option>
              )
            })}
          </select>
          {busy === 'ai' && <span className="sr-only" role="status">Saving</span>}
        </label>
        {/* The setting's explanation without a mouse (the label's title is hover-only). */}
        <HelpTip topic="the Ask AI setting">{aiTitle}</HelpTip>
        </>}
      </div>

      {confirm && (
        <ConfirmDialog
          title={confirm === 'rotate' ? 'Replace the student link?' : 'Unpublish this assignment?'}
          confirmLabel={busy !== null ? 'Working…' : confirm === 'rotate' ? 'Replace link' : 'Unpublish'}
          busy={busy !== null}
          onConfirm={() => (confirm === 'rotate' ? void rotate() : void setPublished(false))}
          onCancel={() => { if (busy === null) setConfirm(null) }}
        >
          {confirm === 'rotate'
            ? 'The current link stops working right away. Anyone who has not started yet, or who reloads the page, will need the new link.'
            : unpublishConfirmText(a)}
        </ConfirmDialog>
      )}

      {error && (
        <p role="alert" className="mt-2 flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-300">
          <AlertTriangle size={12} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label="Dismiss" title="Dismiss" className="shrink-0 rounded p-0.5 hover:bg-red-100 dark:hover:bg-red-900/40">
            <X size={12} />
          </button>
        </p>
      )}
    </div>
  )
}

type LoadState =
  | { status: 'loading' }
  | { status: 'ready' }
  | { status: 'signed-out' }
  | { status: 'not-instructor' }
  /** `reload`: the sign-in check itself failed, so retry means reloading. */
  | { status: 'error'; message: string; reload?: boolean }

export default function InstructorAssignments() {
  const userState = useCurrentUser()
  const [rows, setRows] = useState<Row[]>([])
  const [load, setLoad] = useState<LoadState>({ status: 'loading' })
  const [syncing, setSyncing] = useState(false)
  const [showCreate, setShowCreate] = useState(false)
  const [showCreateCode, setShowCreateCode] = useState(false)
  const [canvasConfigured, setCanvasConfigured] = useState(true)
  const [syncNote, setSyncNote] = useState<string | null>(null)
  const isInstructor = userState.status === 'ready' && userState.user.role === 'instructor'

  const fetchRows = useCallback(async (showSpinner: boolean) => {
    if (showSpinner) setLoad({ status: 'loading' })
    try {
      const r = await api.instructorAssignments()
      setRows(r.assignments)
      setCanvasConfigured(r.canvasConfigured !== false)
      setLoad({ status: 'ready' })
    } catch (err) {
      const message = (err as Error).message
      // A 401 here means the sign-in ended after the page loaded (for example
      // the sign-in code was revoked).
      if (isSignedOutError(message)) setLoad({ status: 'signed-out' })
      // A failed background refresh keeps the list that is already on screen.
      else if (showSpinner) setLoad({ status: 'error', message: `Could not load your assignments: ${friendlyError(message)}` })
    }
  }, [])

  useEffect(() => {
    if (userState.status === 'loading') return
    if (userState.status === 'anon') { setLoad({ status: 'signed-out' }); return }
    if (userState.status === 'error') {
      setLoad({ status: 'error', message: `Could not check your sign-in: ${friendlyError(userState.error)}`, reload: true })
      return
    }
    if (userState.user.role !== 'instructor') { setLoad({ status: 'not-instructor' }); return }
    void fetchRows(true)
  }, [userState, fetchRows])

  const loading = load.status === 'loading'
  const ready = load.status === 'ready'

  return (
    <div className="min-h-screen bg-slate-100 dark:bg-slate-950">
      {isInstructor && <InstructorOnboarding />}
      <header className="border-b border-slate-200 bg-white/90 px-4 py-3 sm:px-6 dark:border-slate-800 dark:bg-slate-900/90">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 items-center gap-3">
            <h1 className="min-w-0 break-words text-base font-semibold">DraftTrace — Assignments</h1>
          </div>
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            {isInstructor && (
            <button
              type="button"
              title="Create a timed in-class quiz with an anonymous entry link — no Canvas needed"
              onClick={() => setShowCreate(true)}
              className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-700"
            >
              <Plus size={12} />
              New quiz
            </button>
            )}
            {isInstructor && (
            <button
              type="button"
              title="Create a coding assignment: students write and run code in the browser, and you see how the code got there"
              onClick={() => setShowCreateCode(true)}
              className="inline-flex items-center gap-1.5 rounded-md border border-indigo-200 bg-white px-2.5 py-1.5 text-xs font-medium text-indigo-700 transition hover:border-indigo-300 hover:bg-indigo-50 dark:border-indigo-900/60 dark:bg-slate-900 dark:text-indigo-300"
            >
              <Plus size={12} />
              New coding assignment
            </button>
            )}
            {userState.status === 'ready' && userState.admin && (
              <Link
                to="/instructor/accounts"
                title="Issue sign-in codes for other instructors"
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 transition hover:border-indigo-300 hover:text-indigo-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
              >
                <Users size={12} />
                Instructors
              </Link>
            )}
            {isInstructor && canvasConfigured && (
            <button
              type="button"
              disabled={syncing}
              title="Pull assignments from the Canvas courses you teach — anything created there appears here"
              onClick={async () => {
                setSyncing(true)
                setSyncNote(null)
                try {
                  const r = await api.canvasSync()
                  setSyncNote(canvasSyncNote(r))
                  await fetchRows(false)
                } catch (err) {
                  setSyncNote(`Canvas sync failed: ${friendlyError((err as Error).message)}`)
                } finally {
                  setSyncing(false)
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 transition hover:border-indigo-300 hover:text-indigo-700 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
            >
              <RefreshCw size={12} className={syncing ? 'animate-spin' : ''} />
              Sync from Canvas
            </button>
            )}
            <RoleSwitcher />
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
        {/* Canvas sync results only — per-assignment errors show on their own row. */}
        {syncNote && (
          <p className="mb-3 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs text-slate-500 dark:border-slate-700 dark:bg-slate-900">
            {syncNote}
          </p>
        )}
        {loading && (
          <p className="py-12 text-center text-sm text-slate-400">Loading assignments…</p>
        )}

        {load.status === 'signed-out' && <div className="py-8"><SignedOutNotice /></div>}

        {load.status === 'not-instructor' && (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-700 dark:border-amber-900/40 dark:bg-amber-900/20 dark:text-amber-300">
            <AlertTriangle size={14} className="mr-2 inline" />
            You're signed in as a student, and this page is for instructors.
          </div>
        )}

        {load.status === 'error' && (
          <LoadError
            message={load.message}
            onRetry={() => (load.reload ? window.location.reload() : void fetchRows(true))}
          />
        )}

        {ready && rows.length === 0 && (
          <div className="rounded-md border border-dashed border-slate-300 px-4 py-12 text-center text-sm text-slate-500 dark:border-slate-700 dark:text-slate-400">
            {EMPTY_LIST_NOTE}
          </div>
        )}

        {ready && rows.length > 0 && (
          <ul className="space-y-3">
            {rows.map((a) => (
              <li
                key={a.id}
                className="rounded-xl border border-slate-200 bg-white shadow-sm transition-all duration-200 hover:border-violet-300 hover:shadow-md motion-reduce:transition-none dark:border-slate-800 dark:bg-slate-900 dark:hover:border-violet-700"
              >
                <Link
                  to={a.mode === 'code' ? `/instructor/code/${a.id}` : `/instructor/assignments/${a.id}`}
                  state={{ title: a.title }}
                  className={`group flex items-center justify-between gap-4 px-5 py-4 transition-colors hover:bg-slate-50/70 dark:hover:bg-slate-800/40 ${a.id === 'unassigned' ? 'rounded-xl' : 'rounded-t-xl'}`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      {/* One icon per kind: writing, quiz, coding. */}
                      {a.mode === 'code'
                        ? <Code2 size={16} aria-hidden data-kind-icon="code" className="shrink-0 text-violet-500" />
                        : a.mode === 'quiz'
                          ? <ClipboardList size={16} aria-hidden data-kind-icon="quiz" className="shrink-0 text-violet-500" />
                          : <FileStack size={16} aria-hidden data-kind-icon="writing" className="shrink-0 text-violet-500" />}
                      <span className="truncate font-medium text-slate-800 dark:text-slate-100">
                        {a.title}
                      </span>
                      {a.mode === 'code' && (
                        <span className="shrink-0 rounded-full border border-slate-200 px-2 py-0.5 text-[10px] font-medium text-slate-600 dark:border-slate-700 dark:text-slate-300">
                          Code
                        </span>
                      )}
                      {a.canvasAssignmentId != null && (
                        <span
                          title="Linked to Canvas — created there, synced here automatically"
                          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-600 dark:border-indigo-900/50 dark:bg-indigo-900/20 dark:text-indigo-300"
                        >
                          <Link2 size={10} /> Canvas
                        </span>
                      )}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                      <span className="inline-flex items-center gap-1">
                        <Users size={12} />{' '}
                        {a.enrolled != null
                          ? `${a.enrolled} enrolled`
                          : `${a.students} student${a.students === 1 ? '' : 's'}`}
                      </span>
                      {a.dueAt && (
                        <span className="inline-flex items-center gap-1">
                          <CalendarClock size={12} /> Due {when(a.dueAt)}
                        </span>
                      )}
                      {a.lastActivity && (
                        <span>Last activity {when(a.lastActivity)}</span>
                      )}
                    </div>
                    <CompletionBar a={a} />
                  </div>
                  <ChevronRight
                    size={18}
                    className="shrink-0 text-slate-300 transition group-hover:translate-x-0.5 group-hover:text-violet-500 dark:text-slate-600"
                  />
                </Link>
                {a.id !== 'unassigned' && a.canEdit === false && (
                  <p className="border-t border-slate-100 px-5 py-2.5 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
                    {READ_ONLY_NOTE}
                  </p>
                )}
                {a.id !== 'unassigned' && a.canEdit !== false && (
                  <AssignmentActions
                    a={a}
                    onChange={(patch) => setRows((prev) => prev.map((x) => (x.id === a.id ? { ...x, ...patch } : x)))}
                  />
                )}
                {a.id !== 'unassigned' && a.canEdit !== false && (a.mode === 'code'
                  ? <DeleteCodeAssignmentData assignment={a} onDeleted={() => void fetchRows(false)} />
                  : <DeleteAssignmentData assignment={a} onDeleted={() => void fetchRows(false)} />)}
              </li>
            ))}
          </ul>
        )}
      </div>
      {showCreateCode && (
        <CodeAssignmentDialog
          mode="create"
          onClose={() => setShowCreateCode(false)}
          onSaved={() => void fetchRows(false)}
        />
      )}
      {showCreate && (
        <QuizCreateDialog
          onClose={() => setShowCreate(false)}
          onCreated={() => {
            // refresh the list so the new quiz shows immediately
            void fetchRows(false)
          }}
        />
      )}
    </div>
  )
}

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Link, useParams, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowLeft, FileText, AlertTriangle, Download, Loader2, X } from '../ui/icons'
import { api, type PolicyOverrides } from '../lib/api'
import { DEFAULT_POLICY, type AssignmentPolicy } from '../lib/verdict'
import { useCurrentUser } from '../hooks/useCurrentUser'
import { RoleSwitcher } from '../components/RoleSwitcher'
import { SameNameBadge } from '../components/SameNameBadge'
import { InstructorOnboarding } from '../components/Onboarding'
import { LoadError, SignedOutNotice } from '../components/InstructorAccess'
import { PolicyPanel } from '../components/PolicyPanel'
import { invalidateReportQueue, patchReportQueuePolicy, primeReportQueue } from '../components/ReportQueueNav'
import { HelpTip } from '../components/HelpTip'
import { codeAssignmentRedirect, friendlyError, isSignedOutError, sealedChip, unsubmittedChip } from '../lib/instructorUi'
import { CATEGORY_META } from '../lib/categories'
import { downloadFile } from '../lib/download'
import { codeApi } from '../code/api'
import { lateChip } from '../lib/recorderTiming'
import {
  applyListView,
  listViewQuery,
  matchesStatus,
  parseListView,
  rowComposition,
  rowVerdict,
  SORT_LABEL,
  STATUS_FILTER_LABEL,
  type FromListState,
  type ListView,
  type RowVerdict,
  type SortKey,
  type StatusFilter,
} from '../lib/submissionsList'
import { when } from '../lib/dateFormat'

type Row = Awaited<ReturnType<typeof api.instructorSessions>>['sessions'][number]

const VERDICT_CHIP: Record<RowVerdict['tone'], string> = {
  concern:
    'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300',
  watch:
    'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300',
  good:
    'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
  neutral:
    'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400',
}

const EXPORTS = [
  {
    key: 'summary',
    label: 'Summary',
    path: '/api/instructor/export.csv',
    fallback: 'summary.csv',
    help: 'A spreadsheet with one row per attempt: composition, writing-process measures, review priority and flags such as late edits. Opens in Excel.',
  },
  {
    key: 'package',
    label: 'Full package',
    path: '/api/instructor/export-package.zip',
    fallback: 'data.zip',
    help: 'A ZIP file: the summary plus, for each student, the report tabs as spreadsheets (type-flow figures, the writing timeline, the class comparison and the Ask AI transcript).',
  },
  {
    key: 'raw',
    label: 'Raw logs',
    path: '/api/instructor/export-raw.json',
    fallback: 'raw.json',
    help: 'For analysis: the complete recorded data (every edit, snapshot, Ask AI message and source) as one JSON file. Large.',
  },
] as const

/**
 * Stacked per-category bar for one submission, by characters (rowComposition)
 * — the same palette and the same shares as the report, so the list reads like
 * a row of miniature donuts. Its numbers are also given as text for screen
 * readers.
 */
function CompositionBar({ row, verdict }: { row: Pick<Row, 'categoryChars'>; verdict: RowVerdict }) {
  const c = rowComposition(row, verdict)
  if (!c) return <span className="text-xs text-slate-400 dark:text-slate-500">—</span>
  return (
    <div className="flex h-2 w-28 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800" title={c.summary}>
      <span className="sr-only">{c.summary}</span>
      {c.segments.map((s) => (
        <div
          key={s.category}
          aria-hidden
          style={{ width: `${s.share * 100}%`, backgroundColor: CATEGORY_META[s.category].color }}
        />
      ))}
    </div>
  )
}

function StatusCell({ r }: { r: Row }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {r.submittedAt ? (() => {
        const chip = sealedChip(r)
        return (
          <span
            title={chip.title}
            data-sealed={chip.tone}
            className={
              chip.tone === 'time'
                ? 'rounded-md bg-sky-100 px-1.5 py-0.5 text-xs font-medium text-sky-800 dark:bg-sky-900/30 dark:text-sky-300'
                : chip.tone === 'incomplete'
                ? 'rounded-md bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-800 ring-1 ring-inset ring-amber-400 dark:bg-amber-900/30 dark:text-amber-200 dark:ring-amber-700'
                : chip.tone === 'auto'
                  ? 'rounded-md bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300'
                  : 'rounded-md bg-emerald-100 px-1.5 py-0.5 text-xs font-medium text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
            }
          >
            {chip.label}
            {chip.title && <span className="sr-only">. {chip.title}</span>}
          </span>
        )
      })() : (() => {
        // Same rule as the report's status (attemptStatus): after the close
        // time plus the late-write grace the draft can no longer change.
        const chip = unsubmittedChip(r)
        return (
          <span
            title={chip.title}
            data-unsubmitted={chip.closed ? 'closed' : 'open'}
            className="rounded-md bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-400"
          >
            {chip.label}
            {chip.title && <span className="sr-only">. {chip.title}</span>}
          </span>
        )
      })()}
      {(() => {
        // Device time vs arrival time, worded for what each can show
        // (src/lib/recorderTiming.ts): a clock running ahead is not late work.
        const chip = lateChip(r.lateEvents, r.lateArrivals, r.lateStampedArrived ?? 0)
        if (!chip) return null
        return (
          <span
            title={chip.title}
            data-late={chip.tone}
            className={
              chip.tone === 'review'
                ? 'rounded-md bg-rose-100 px-1.5 py-0.5 text-xs font-medium text-rose-700 dark:bg-rose-900/30 dark:text-rose-300'
                : chip.tone === 'caution'
                  ? 'rounded-md bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300'
                  : 'rounded-md bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-400'
            }
          >
            {chip.label}
            <span className="sr-only">. {chip.title}</span>
          </span>
        )
      })()}
      {r.attemptCount > 1 && (
        <span
          title={`This student has ${r.attemptCount} attempts. This is the latest; earlier ones are linked from the report header.`}
          className="rounded-md bg-violet-100 px-1.5 py-0.5 text-xs font-medium text-violet-700 dark:bg-violet-900/30 dark:text-violet-300"
        >
          attempt {r.attempt} of {r.attemptCount}
        </span>
      )}
    </span>
  )
}

export default function InstructorList() {
  const userState = useCurrentUser()
  const navigate = useNavigate()
  const { assignmentId } = useParams<{ assignmentId?: string }>()
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const stateTitle = (location.state as { title?: string } | null)?.title ?? null
  const [rows, setRows] = useState<Row[]>([])
  const [overrides, setOverrides] = useState<PolicyOverrides | null>(null)
  // False for a read-only viewer of this assignment (a course's TA). An older
  // server sends nothing, which keeps the editor as before.
  const [canEdit, setCanEdit] = useState(true)
  const [title, setTitle] = useState<string | null>(stateTitle)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // Signed out (no session, or a revoked sign-in code) — a state of its own,
  // not an endless "Loading…".
  const [signedOut, setSignedOut] = useState(false)
  // Set when the sign-in check itself failed: retrying means reloading.
  const [reloadToRetry, setReloadToRetry] = useState(false)
  const [notInstructor, setNotInstructor] = useState(false)
  const [exporting, setExporting] = useState<string | null>(null)
  const [exportNote, setExportNote] = useState<{ ok: boolean; text: string } | null>(null)
  const searchId = useId()
  const sortId = useId()

  const policy: AssignmentPolicy = useMemo(() => ({ ...DEFAULT_POLICY, ...(overrides ?? {}) }), [overrides])
  const view = useMemo(() => parseListView(searchParams), [searchParams])
  // The search box shows its own state, updated within the keystroke: the URL
  // (which the list reads) commits in a router transition, and a box bound to
  // it puts the caret at the end after every character. It follows URL
  // changes made elsewhere (Clear, back/forward) only while not being typed in.
  const searchRef = useRef<HTMLInputElement>(null)
  const [qDraft, setQDraft] = useState(view.q)
  useEffect(() => {
    if (document.activeElement !== searchRef.current) setQDraft(view.q)
  }, [view.q])
  // Merge into the address bar's CURRENT query, not this render's view (the
  // router's own "previous" params are this render's too): two quick changes
  // (a filter click, then a sort, before React re-renders) must not undo each
  // other. The history update is synchronous, so window.location is current.
  const setView = useCallback(
    (patch: Partial<ListView>) => {
      const next = { ...parseListView(new URLSearchParams(window.location.search)), ...patch }
      setSearchParams(new URLSearchParams(listViewQuery(next).replace(/^\?/, '')), {
        replace: true,
        state: location.state,
      })
    },
    [setSearchParams, location.state],
  )

  const fetchRows = useCallback(async () => {
    setLoading(true)
    setError(null)
    const real = !!assignmentId && assignmentId !== 'unassigned'
    // Previous/Next in a report must not walk a class list older than this
    // one (a deleted attempt, a changed policy).
    if (real) invalidateReportQueue(assignmentId)
    try {
      const r = await api.instructorSessions(assignmentId)
      setRows(r.sessions)
      setOverrides(r.policy ?? null)
      // api.ts does not type this field yet; the server sends it per assignment.
      setCanEdit((r as { canEdit?: boolean }).canEdit !== false)
      if (real) primeReportQueue(assignmentId, r)
      // Resolve the assignment title even on a deep-link/refresh (no nav state).
      if (!stateTitle && assignmentId && assignmentId !== 'unassigned') {
        const { assignments } = await api.instructorAssignments()
        setTitle(assignments.find((a) => a.id === assignmentId)?.title ?? null)
      }
    } catch (err) {
      // A coding assignment's attempts are on its own page: go there, and
      // never paint "No students have started" for it.
      const codePage = codeAssignmentRedirect(err, assignmentId)
      if (codePage) {
        navigate(codePage, { replace: true })
        return
      }
      const message = (err as Error).message
      if (isSignedOutError(message)) setSignedOut(true)
      else setError(`Could not load the submissions: ${friendlyError(message)}`)
      setLoading(false)
      return
    }
    setLoading(false)
  }, [assignmentId, stateTitle, navigate])

  useEffect(() => {
    if (userState.status === 'loading') return
    setSignedOut(false)
    setNotInstructor(false)
    setReloadToRetry(false)
    if (userState.status === 'anon') {
      setSignedOut(true)
      setLoading(false)
      return
    }
    if (userState.status === 'error') {
      setError(`Could not check your sign-in: ${friendlyError(userState.error)}`)
      setReloadToRetry(true)
      setLoading(false)
      return
    }
    if (userState.user.role !== 'instructor') {
      setNotInstructor(true)
      setLoading(false)
      return
    }
    void fetchRows()
  }, [userState, fetchRows])

  const shown = useMemo(() => applyListView(rows, policy, view), [rows, policy, view])
  // Counts per status over the whole list (search applied), for the filter chips.
  const counts = useMemo(() => {
    const searched = applyListView(rows, policy, { ...view, status: 'all' })
    const out = {} as Record<StatusFilter, number>
    for (const key of Object.keys(STATUS_FILTER_LABEL) as StatusFilter[]) {
      out[key] = searched.filter(({ r, v }) => matchesStatus(r, v, key)).length
    }
    return out
  }, [rows, policy, view])
  const toReview = useMemo(
    () => rows.filter((r) => matchesStatus(r, rowVerdict(r.categoryWords, r.categoryChars, policy), 'needs_review')).length,
    [rows, policy],
  )
  const submitted = rows.filter((r) => r.submittedAt).length
  const filtered = view.q.trim() !== '' || view.status !== 'all'
  const showList = !loading && !error && !signedOut && !notInstructor
  const realAssignment = !!assignmentId && assignmentId !== 'unassigned'
  const listSearch = listViewQuery(view)
  const openReport = (id: string) => navigate(`/instructor/sessions/${id}`, { state: { listSearch } satisfies FromListState })

  const runExport = async (e: (typeof EXPORTS)[number]) => {
    if (!assignmentId || exporting) return
    setExporting(e.key)
    setExportNote(null)
    const result = await downloadFile(`${e.path}?assignmentId=${encodeURIComponent(assignmentId)}`, e.fallback)
    setExporting(null)
    setExportNote(
      result.ok
        ? { ok: true, text: `Downloaded ${result.filename}.` }
        : { ok: false, text: `Could not download the ${e.label.toLowerCase()}: ${result.message}` },
    )
  }

  return (
    <div className="min-h-screen bg-slate-100 dark:bg-slate-950">
      {userState.status === 'ready' && userState.user.role === 'instructor' && (
        <InstructorOnboarding />
      )}
      <header className="border-b border-slate-200 bg-white/90 px-4 py-3 sm:px-6 dark:border-slate-800 dark:bg-slate-900/90">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 items-center gap-3">
            <Link
              to="/instructor"
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
            >
              <ArrowLeft size={13} /> Assignments
            </Link>
            <h1 className="min-w-0 break-words text-base font-semibold text-slate-900 dark:text-slate-100">
              {title ?? (assignmentId === 'unassigned' ? 'Other submissions' : 'Submissions')}
            </h1>
          </div>
          <RoleSwitcher />
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
        {loading && (
          <p className="py-12 text-center text-sm text-slate-500 dark:text-slate-400">Loading submissions…</p>
        )}

        {signedOut && <div className="py-8"><SignedOutNotice /></div>}

        {notInstructor && (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:border-amber-900/40 dark:bg-amber-900/20 dark:text-amber-300">
            <AlertTriangle size={14} className="mr-2 inline" />
            You're signed in as a student, and this page is for instructors.
          </div>
        )}

        {error && !loading && (
          <LoadError
            message={error}
            onRetry={() => (reloadToRetry ? window.location.reload() : void fetchRows())}
          />
        )}

        {showList && rows.length === 0 && (
          <div className="rounded-md border border-dashed border-slate-300 px-4 py-12 text-center text-sm text-slate-500 dark:border-slate-700 dark:text-slate-400">
            No students have started this assignment yet.
          </div>
        )}
        {/* Shown only while it can still become a coding assignment (no writing work on it). */}
        {showList && realAssignment && canEdit && <CodeSetupHint assignmentId={assignmentId!} />}

        {showList && rows.length > 0 && (
          <>
            {/* Assignment-wide controls: the review policy and the downloads
                belong to the assignment, not to any one student's report. */}
            <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-slate-600 dark:text-slate-300">
              <span>
                {rows.length} student{rows.length === 1 ? '' : 's'} · {submitted} submitted
              </span>
              {toReview > 0 && (
                <span className="inline-flex items-center gap-1 rounded-md bg-rose-50 px-2 py-0.5 font-medium text-rose-700 dark:bg-rose-900/20 dark:text-rose-300">
                  <AlertTriangle size={11} aria-hidden /> {toReview} to review
                </span>
              )}
              {realAssignment && (
                <div className="ml-auto flex flex-wrap items-center gap-2">
                  <PolicyPanel
                    assignmentId={assignmentId!}
                    effective={policy}
                    isDefault={!overrides || Object.keys(overrides).length === 0}
                    onSaved={(p) => { setOverrides(p); patchReportQueuePolicy(assignmentId!, p) }}
                    readOnly={!canEdit}
                  />
                  <span className="font-medium text-slate-600 dark:text-slate-300" id={`${searchId}-dl`}>Download:</span>
                  <span role="group" aria-labelledby={`${searchId}-dl`} className="inline-flex flex-wrap items-center gap-1.5">
                    {EXPORTS.map((e) => (
                      <span key={e.key} className="inline-flex items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => void runExport(e)}
                          disabled={exporting !== null}
                          aria-busy={exporting === e.key}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                        >
                          {exporting === e.key ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <Download size={12} aria-hidden />}
                          {exporting === e.key ? `Preparing ${e.label.toLowerCase()}…` : e.label}
                        </button>
                        <HelpTip topic={`the ${e.label} download`}>{e.help}</HelpTip>
                      </span>
                    ))}
                  </span>
                </div>
              )}
            </div>
            <div>
              {exportNote && (
                <p
                  role={exportNote.ok ? 'status' : 'alert'}
                  className={`mb-3 flex items-start gap-2 rounded-md border px-3 py-2 text-xs ${
                    exportNote.ok
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/40 dark:bg-emerald-900/20 dark:text-emerald-200'
                      : 'border-red-200 bg-red-50 text-red-700 dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-300'
                  }`}
                >
                  {!exportNote.ok && <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />}
                  <span className="min-w-0 flex-1">{exportNote.text}</span>
                  <button
                    type="button"
                    onClick={() => setExportNote(null)}
                    aria-label="Dismiss"
                    className="shrink-0 rounded p-0.5 hover:bg-black/5 dark:hover:bg-white/10"
                  >
                    <X size={12} />
                  </button>
                </p>
              )}
            </div>

            {/* Find a student: search, status filter, sort. Kept in the URL. */}
            <div className="mb-3 flex flex-wrap items-end gap-3">
              <div className="flex min-w-[14rem] flex-1 flex-col gap-1 sm:max-w-xs">
                <label htmlFor={searchId} className="text-xs font-medium text-slate-600 dark:text-slate-300">
                  Search students
                </label>
                <input
                  ref={searchRef}
                  id={searchId}
                  type="search"
                  value={qDraft}
                  onChange={(e) => { setQDraft(e.target.value); setView({ q: e.target.value }) }}
                  placeholder="Name or title"
                  autoComplete="off"
                  className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-800 placeholder:text-slate-400 focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-200 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:ring-indigo-900"
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor={sortId} className="text-xs font-medium text-slate-600 dark:text-slate-300">
                  Sort by
                </label>
                <select
                  id={sortId}
                  value={view.sort}
                  onChange={(e) => setView({ sort: e.target.value as SortKey })}
                  className="rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm text-slate-800 focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-200 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:focus:ring-indigo-900"
                >
                  {(Object.keys(SORT_LABEL) as SortKey[]).map((k) => (
                    <option key={k} value={k}>{SORT_LABEL[k]}</option>
                  ))}
                </select>
              </div>
              <div role="group" aria-label="Show" className="flex flex-wrap items-center gap-1.5">
                {(Object.keys(STATUS_FILTER_LABEL) as StatusFilter[])
                  .filter((k) => k === 'all' || k === view.status || counts[k] > 0)
                  .map((k) => (
                    <button
                      key={k}
                      type="button"
                      aria-pressed={view.status === k}
                      onClick={() => setView({ status: k })}
                      className={`rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                        view.status === k
                          ? 'border-indigo-600 bg-indigo-600 text-white dark:border-indigo-500 dark:bg-indigo-500'
                          : 'border-slate-300 bg-white text-slate-600 hover:border-slate-400 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-slate-500'
                      }`}
                    >
                      {STATUS_FILTER_LABEL[k]} <span className="tabular-nums opacity-80">{counts[k]}</span>
                    </button>
                  ))}
              </div>
            </div>

            <p className="mb-2 text-xs text-slate-500 dark:text-slate-400" aria-live="polite">
              {filtered
                ? `Showing ${shown.length} of ${rows.length} · sorted by ${SORT_LABEL[view.sort].toLowerCase()}`
                : `Sorted by ${SORT_LABEL[view.sort].toLowerCase()}`}
              {' '}· latest attempt per student
            </p>

            {shown.length === 0 ? (
              <div className="rounded-md border border-dashed border-slate-300 px-4 py-10 text-center text-sm text-slate-500 dark:border-slate-700 dark:text-slate-400">
                No students match.{' '}
                <button
                  type="button"
                  onClick={() => { setQDraft(''); setView({ q: '', status: 'all' }) }}
                  className="font-medium text-indigo-600 underline underline-offset-2 hover:text-indigo-800 dark:text-indigo-300"
                >
                  Clear search and filter
                </button>
              </div>
            ) : (
              // relative: every sr-only span inside the table (band suffixes,
              // chip titles, HelpTips) is positioned against this scroller and
              // clipped by it, instead of widening the page on a phone.
              <div className="relative overflow-x-auto rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
                <table className="w-full text-sm">
                  <caption className="sr-only">
                    Submissions for {title ?? 'this assignment'}, {SORT_LABEL[view.sort].toLowerCase()} order. Open a row to see the student's report.
                  </caption>
                  <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                    <tr>
                      <th scope="col" className="px-4 py-2.5 font-medium">Student</th>
                      <th scope="col" className="px-4 py-2.5 font-medium">Title</th>
                      <th scope="col" className="px-4 py-2.5 font-medium">
                        <span className="inline-flex items-center gap-1">
                          Composition
                          <HelpTip topic="Composition">
                            Where the final text came from, by characters: typed, Ask AI, cited paste, uncited paste. Same shares and colors as the report.
                          </HelpTip>
                        </span>
                      </th>
                      <th scope="col" className="px-4 py-2.5 font-medium">
                        <span className="inline-flex items-center gap-1">
                          Review priority
                          <HelpTip topic="Review priority">
                            An advisory band from the share of the final text that is uncited paste (pasted with no source given), by characters, using this assignment's policy. It says where to look first, not what happened; the report shows the evidence.
                          </HelpTip>
                        </span>
                      </th>
                      <th scope="col" className="px-4 py-2.5 font-medium">Status</th>
                      <th scope="col" className="px-4 py-2.5 font-medium">Last activity</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {shown.map(({ r, v }) => (
                      <tr
                        key={r.id}
                        onClick={() => openReport(r.id)}
                        className="cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/60"
                      >
                        <td className="px-4 py-2.5 text-slate-800 dark:text-slate-200">
                          {r.userName}
                          <SameNameBadge sameName={r.sameName} />
                          {r.userHandle.startsWith('quiz-') ? (
                            <span
                              className="ml-1.5 rounded bg-slate-100 px-1 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-400"
                              title="Took the quiz through its link, without a course account"
                            >
                              quiz link
                            </span>
                          ) : !r.userHandle.startsWith('lti_') ? (
                            <span className="text-xs text-slate-500 dark:text-slate-400"> @{r.userHandle}</span>
                          ) : null}
                        </td>
                        <td className="px-4 py-2.5">
                          <Link
                            to={`/instructor/sessions/${r.id}`}
                            state={{ listSearch } satisfies FromListState}
                            onClick={(e) => e.stopPropagation()}
                            className="inline-flex items-center gap-1.5 font-medium text-violet-700 hover:underline dark:text-violet-300"
                          >
                            <FileText size={13} aria-hidden />
                            {r.title === r.userName ? 'Open report' : r.title}
                          </Link>
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="flex items-center gap-2">
                            <CompositionBar row={r} verdict={v} />
                            {v.uncitedText && (
                              <span className="tabular-nums text-xs text-slate-500 dark:text-slate-400">
                                {v.uncitedText}% uncited
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-2.5">
                          <span
                            className={`inline-flex items-center rounded-md px-1.5 py-0.5 text-xs font-medium ${VERDICT_CHIP[v.tone]}`}
                          >
                            {v.label}
                            {v.rank === 0 && <span className="sr-only">: fewer words than this assignment's minimum</span>}
                          </span>
                        </td>
                        <td className="px-4 py-2.5">
                          <StatusCell r={r} />
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-xs text-slate-500 dark:text-slate-400">
                          {when(r.lastSeenAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

/** On a course's assignment nobody has started: it can still become a coding assignment. */
function CodeSetupHint({ assignmentId }: { assignmentId: string }) {
  const [convertible, setConvertible] = useState(false)
  useEffect(() => {
    let live = true
    codeApi.setupInfo(assignmentId).then((r) => live && setConvertible(r.convertible && r.canEdit), () => {})
    return () => {
      live = false
    }
  }, [assignmentId])
  if (!convertible) return null
  return (
    <p className="mt-2 text-center text-xs text-slate-500 dark:text-slate-400">
      Is this Canvas assignment for code?{' '}
      <Link to={`/instructor/code/${encodeURIComponent(assignmentId)}/setup`} className="font-medium text-indigo-700 underline underline-offset-2 hover:text-indigo-900 dark:text-indigo-300">
        Set it up as a coding assignment
      </Link>
    </p>
  )
}

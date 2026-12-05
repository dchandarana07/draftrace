/**
 * Previous / next student, inside a report. Walks the submissions list in the
 * order the instructor left it (search, filter and sort come along in the
 * navigation state, or the list's defaults on a deep link), so grading a class
 * does not mean bouncing back to the list between every student.
 *
 * Quiet by design: while the list loads, if it fails, or if this attempt is
 * not in it (an earlier attempt, or one the filter hides), nothing renders and
 * the report is unaffected.
 */
import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { Link } from 'react-router-dom'
import { ChevronLeft, ChevronRight } from '../ui/icons'
import { api, type PolicyOverrides } from '../lib/api'
import { DEFAULT_POLICY } from '../lib/verdict'
import { applyListView, parseListView, queuePosition, type FromListState } from '../lib/submissionsList'

type Rows = Awaited<ReturnType<typeof api.instructorSessions>>

/** The last assignment's list, so walking student to student (each report
 *  mounts afresh) keeps the buttons in place and does not refetch the whole
 *  class on every click. Refreshed in the background once it is a little old. */
const FRESH_MS = 30_000
let cache: { assignmentId: string; at: number; data: Rows } | null = null

/** The submissions list just loaded this assignment's rows: walk exactly what
 *  the instructor saw (after a delete, a policy change or a refresh). */
export function primeReportQueue(assignmentId: string, data: Rows): void {
  cache = { assignmentId, at: Date.now(), data }
}

/** The assignment's review policy changed: re-band the cached queue with it. */
export function patchReportQueuePolicy(assignmentId: string, policy: PolicyOverrides | null): void {
  if (cache?.assignmentId === assignmentId) cache = { ...cache, at: Date.now(), data: { ...cache.data, policy } }
}

/** Forget the cached list (all of it, or one assignment's). */
export function invalidateReportQueue(assignmentId?: string): void {
  if (!assignmentId || cache?.assignmentId === assignmentId) cache = null
}

/** The assignment whose cached list holds this attempt, so the nav can render
 *  before the attempt's own report has loaded. */
export function queueAssignmentFor(sessionId: string): string | null {
  return cache && cache.data.sessions.some((r) => r.id === sessionId) ? cache.assignmentId : null
}

/** Where this attempt sits in the class list, in the list's view and under
 *  the list's policy. */
export function reportQueuePosition(data: Rows, listSearch: string, sessionId: string) {
  const view = parseListView(new URLSearchParams(listSearch.replace(/^\?/, '')))
  const policy = { ...DEFAULT_POLICY, ...(data.policy ?? {}) }
  const queue = applyListView(data.sessions, policy, view).map(({ r }) => r.id)
  return queuePosition(queue, sessionId)
}

/** The cached list for an assignment, if any (for tests and the nav). */
export function cachedReportQueue(assignmentId: string): Rows | null {
  return cache?.assignmentId === assignmentId ? cache.data : null
}

/** Which link was used to get here, so the next report puts keyboard focus
 *  back on it (the whole report remounts per student). One-shot, and only
 *  for a few seconds, so a report that never showed the nav cannot leave it
 *  armed for some later one. */
const REFOCUS_MS = 10_000
let refocus: { side: 'prev' | 'next'; at: number } | null = null

const NAV_LINK =
  'inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
const NAV_OFF =
  'inline-flex items-center gap-1 rounded-md border border-slate-100 px-2 py-1 text-xs font-medium text-slate-400 dark:border-slate-800 dark:text-slate-500'

export function ReportQueueNav({
  assignmentId,
  sessionId,
  listSearch = '',
}: {
  assignmentId: string
  sessionId: string
  /** The list's query string ('?q=…&sort=…'), or '' for its default view. */
  listSearch?: string
}) {
  const [data, setData] = useState<Rows | null>(() => (cache?.assignmentId === assignmentId ? cache.data : null))
  useEffect(() => {
    let cancelled = false
    const cached = cache?.assignmentId === assignmentId ? cache : null
    setData(cached?.data ?? null)
    if (cached && Date.now() - cached.at < FRESH_MS) return
    api
      .instructorSessions(assignmentId)
      .then((r) => {
        cache = { assignmentId, at: Date.now(), data: r }
        if (!cancelled) setData(r)
      })
      // Keep showing a cached list rather than nothing; without one, hide.
      .catch(() => { if (!cancelled && !cached) setData(null) })
    return () => { cancelled = true }
  }, [assignmentId])

  const names = useMemo(() => new Map((data?.sessions ?? []).map((r) => [r.id, r.userName])), [data])
  const pos = useMemo(() => (data ? reportQueuePosition(data, listSearch, sessionId) : null), [data, listSearch, sessionId])

  const prevRef = useRef<HTMLAnchorElement>(null)
  const nextRef = useRef<HTMLAnchorElement>(null)
  useEffect(() => {
    if (!refocus || !pos) return
    const { side, at } = refocus
    refocus = null
    if (Date.now() - at > REFOCUS_MS) return
    const want = side === 'next' ? nextRef.current : prevRef.current
    // At either end of the class the link used is gone: take the other one.
    const el = want ?? (side === 'next' ? prevRef.current : nextRef.current)
    el?.focus({ preventScroll: true })
  }, [pos])

  if (!pos || pos.total < 2) return null
  const state: FromListState = { listSearch }
  // A plain click only: a modified or middle click opens another tab, and
  // must not steal focus on some later report.
  const remember = (side: 'prev' | 'next') => (e: MouseEvent) => {
    refocus = e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey ? { side, at: Date.now() } : null
  }
  return (
    <nav aria-label="Other students" className="flex items-center gap-1.5">
      {pos.prev ? (
        <Link ref={prevRef} to={`/instructor/sessions/${pos.prev}`} state={state} onClick={remember('prev')} className={NAV_LINK} title={`Previous: ${names.get(pos.prev) ?? ''}`}>
          <ChevronLeft size={12} aria-hidden /> Previous<span className="sr-only"> student: {names.get(pos.prev)}</span>
        </Link>
      ) : (
        <span className={NAV_OFF} aria-disabled="true"><ChevronLeft size={12} aria-hidden /> Previous</span>
      )}
      <span className="text-xs tabular-nums text-slate-500 dark:text-slate-400">
        {pos.index + 1} of {pos.total}
      </span>
      {pos.next ? (
        <Link ref={nextRef} to={`/instructor/sessions/${pos.next}`} state={state} onClick={remember('next')} className={NAV_LINK} title={`Next: ${names.get(pos.next) ?? ''}`}>
          Next<span className="sr-only"> student: {names.get(pos.next)}</span> <ChevronRight size={12} aria-hidden />
        </Link>
      ) : (
        <span className={NAV_OFF} aria-disabled="true">Next <ChevronRight size={12} aria-hidden /></span>
      )}
    </nav>
  )
}

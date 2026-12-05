/**
 * The submissions list's decisions — review band per row, search, status
 * filter, sort, and the previous/next queue the report walks — as pure
 * functions, so the list and the report always agree on the order and the
 * rules are testable without a browser.
 *
 * The list's search, filter and sort live in the URL (?q=&status=&sort=), so
 * a reload, a shared link, or "back to submissions" from a report returns to
 * the same view, and the report's previous/next walks exactly that view.
 */
import { CATEGORY_META, CATEGORY_ORDER, type Category } from './categories'
import { bandPct, REVIEW_BAND_LABEL, reviewBand, sharePct, type AssignmentPolicy } from './verdict'
import { isIncompleteAutoSeal } from './instructorUi'

/** The fields of a submissions-list row these rules read. */
export type ListRow = {
  id: string
  title: string
  userName: string
  userHandle: string
  submittedAt: string | null
  lastSeenAt: string
  autoSubmitted?: boolean | null
  replayMismatch?: boolean | null
  lateEvents: number
  lateArrivals: number
  /** Edits both stamped and received after the deadline (+2 min). */
  lateStampedArrived?: number
  categoryWords: Record<string, number> | null
  categoryChars: Record<string, number> | null
}

/**
 * Advisory review band for one row, from its category composition and the
 * assignment's integrity policy. The band is on CHARACTER share (with a
 * word-count floor for "too short"), identical to deriveVerdict on the report,
 * so the list and the opened report never disagree.
 * `rank` drives the review-priority sort (higher = needs a look sooner).
 */
export type RowVerdict = {
  rank: number
  label: string
  tone: 'good' | 'watch' | 'concern' | 'neutral'
  uncitedPct: number | null
  /** The share as printed: never 0 or 100 for a real share, and never on
   *  the wrong side of the band's threshold (bandPct). Null when not shown. */
  uncitedText?: string | null
}

const BAND_RANK = { fully_human: 1, borderline: 2, likely_copied: 3, copied: 4 } as const
const BAND_TONE = { fully_human: 'good', borderline: 'watch', likely_copied: 'concern', copied: 'concern' } as const

export function rowVerdict(
  words: Record<string, number> | null,
  chars: Record<string, number> | null,
  policy: AssignmentPolicy,
): RowVerdict {
  if (!words) return { rank: -1, label: '—', tone: 'neutral', uncitedPct: null }
  const totalWords = CATEGORY_ORDER.reduce((n, c) => n + (words[c] ?? 0), 0)
  if (totalWords === 0) return { rank: -1, label: '—', tone: 'neutral', uncitedPct: null }
  if (totalWords < policy.minWords) {
    return { rank: 0, label: REVIEW_BAND_LABEL.insufficient, tone: 'neutral', uncitedPct: null }
  }
  const totalChars = CATEGORY_ORDER.reduce((n, c) => n + (chars?.[c] ?? 0), 0)
  const uncited = totalChars > 0 ? (chars?.external_unattributed ?? 0) / totalChars : 0
  const band = reviewBand(uncited, policy)
  return {
    rank: BAND_RANK[band],
    label: REVIEW_BAND_LABEL[band],
    tone: BAND_TONE[band],
    uncitedPct: Math.round(uncited * 100),
    uncitedText: uncited > 0 ? bandPct(uncited, policy) : null,
  }
}

/**
 * The composition bar on one list row: each category's share of the final
 * text and the same shares as one line of text (tooltip and screen readers).
 * By CHARACTERS, like everything else that gives these shares: the report's
 * chips and donut (instructorReport pct), the review band and its policy
 * thresholds (rowVerdict above), typeflow.csv pct_*. Each share is rounded as
 * the report rounds it (sharePct); the uncited share is printed exactly as the
 * label beside the bar prints it (`v.uncitedText`), so one row never shows
 * two numbers for it.
 */
export type RowComposition = {
  segments: Array<{ category: Category; share: number }>
  summary: string
}

export function rowComposition(
  r: Pick<ListRow, 'categoryChars'>,
  v: Pick<RowVerdict, 'uncitedText'>,
): RowComposition | null {
  const chars = r.categoryChars
  if (!chars) return null
  const total = CATEGORY_ORDER.reduce((n, c) => n + (chars[c] ?? 0), 0)
  if (total === 0) return null
  const segments = CATEGORY_ORDER.filter((c) => (chars[c] ?? 0) > 0).map((c) => ({ category: c, share: (chars[c] ?? 0) / total }))
  const shown = (s: (typeof segments)[number]) =>
    s.category === 'external_unattributed' && v.uncitedText ? v.uncitedText : sharePct(s.share)
  const summary = `By characters: ${segments.map((s) => `${CATEGORY_META[s.category].short} ${shown(s)}%`).join(' · ')}`
  return { segments, summary }
}

// ── View state (search, status filter, sort) ───────────────────────────────

export type StatusFilter = 'all' | 'needs_review' | 'submitted' | 'in_progress' | 'auto_sealed' | 'late'
export type SortKey = 'priority' | 'name' | 'recent' | 'uncited'
export type ListView = { q: string; status: StatusFilter; sort: SortKey }

export const DEFAULT_LIST_VIEW: ListView = { q: '', status: 'all', sort: 'priority' }

export const STATUS_FILTER_LABEL: Record<StatusFilter, string> = {
  all: 'All',
  needs_review: 'Needs review',
  submitted: 'Submitted',
  in_progress: 'In progress',
  auto_sealed: 'Auto-submitted',
  late: 'Late activity',
}

export const SORT_LABEL: Record<SortKey, string> = {
  priority: 'Review priority',
  name: 'Student name',
  recent: 'Most recent activity',
  uncited: 'Most uncited paste',
}

const STATUS_KEYS = Object.keys(STATUS_FILTER_LABEL) as StatusFilter[]
const SORT_KEYS = Object.keys(SORT_LABEL) as SortKey[]

/** Read the view from the URL; unknown values fall back to the defaults. */
export function parseListView(params: URLSearchParams): ListView {
  const status = params.get('status') as StatusFilter | null
  const sort = params.get('sort') as SortKey | null
  return {
    q: (params.get('q') ?? '').slice(0, 200),
    status: status && STATUS_KEYS.includes(status) ? status : DEFAULT_LIST_VIEW.status,
    sort: sort && SORT_KEYS.includes(sort) ? sort : DEFAULT_LIST_VIEW.sort,
  }
}

/** The URL query for a view ('' for the default view, so links stay clean). */
export function listViewQuery(view: ListView): string {
  const p = new URLSearchParams()
  if (view.q.trim()) p.set('q', view.q)
  if (view.status !== DEFAULT_LIST_VIEW.status) p.set('status', view.status)
  if (view.sort !== DEFAULT_LIST_VIEW.sort) p.set('sort', view.sort)
  const s = p.toString()
  return s ? `?${s}` : ''
}

/** Case- and accent-insensitive, so "jose" finds "José". */
function fold(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
}

/** Machine handles (LTI ids, anonymous quiz identities) are not searchable:
 *  nobody knows them, and a hex fragment would match at random. */
function searchableHandle(handle: string): string {
  return handle.startsWith('lti_') || handle.startsWith('quiz-') ? '' : handle
}

export function matchesQuery(row: ListRow, q: string): boolean {
  const terms = fold(q).split(/\s+/).filter(Boolean)
  if (terms.length === 0) return true
  const hay = fold(`${row.userName} ${row.title} ${searchableHandle(row.userHandle)}`)
  return terms.every((t) => hay.includes(t))
}

export function matchesStatus(row: ListRow, v: RowVerdict, status: StatusFilter): boolean {
  switch (status) {
    case 'all': return true
    case 'needs_review': return v.rank >= 2 || isIncompleteAutoSeal(row)
    case 'submitted': return !!row.submittedAt
    case 'in_progress': return !row.submittedAt
    case 'auto_sealed': return !!row.submittedAt && !!row.autoSubmitted
    case 'late': return row.lateEvents > 0 || row.lateArrivals > 0
  }
}

const time = (iso: string) => {
  const t = new Date(iso).getTime()
  return Number.isFinite(t) ? t : 0
}

function compare(sort: SortKey) {
  return (a: { r: ListRow; v: RowVerdict }, b: { r: ListRow; v: RowVerdict }): number => {
    const recent = time(b.r.lastSeenAt) - time(a.r.lastSeenAt)
    const byName = a.r.userName.localeCompare(b.r.userName, undefined, { sensitivity: 'base' })
    const uncited = (b.v.uncitedPct ?? -1) - (a.v.uncitedPct ?? -1)
    switch (sort) {
      case 'name': return byName || recent || a.r.id.localeCompare(b.r.id)
      case 'recent': return recent || byName || a.r.id.localeCompare(b.r.id)
      case 'uncited': return uncited || b.v.rank - a.v.rank || recent || a.r.id.localeCompare(b.r.id)
      case 'priority':
      default:
        // Most concerning first (band, then uncited share, then recency), so
        // the rows that need an instructor's eyes float to the top.
        return b.v.rank - a.v.rank || uncited || recent || a.r.id.localeCompare(b.r.id)
    }
  }
}

/** The rows the list shows, in the order it shows them. */
export function applyListView<R extends ListRow>(
  rows: R[],
  policy: AssignmentPolicy,
  view: ListView,
): Array<{ r: R; v: RowVerdict }> {
  return rows
    .map((r) => ({ r, v: rowVerdict(r.categoryWords, r.categoryChars, policy) }))
    .filter(({ r, v }) => matchesQuery(r, view.q) && matchesStatus(r, v, view.status))
    .sort(compare(view.sort))
}

/** Navigation state a report receives from the list: the list's query string,
 *  so "back to submissions" and previous/next keep the same view. */
export type FromListState = { listSearch?: string }

/** A listSearch from navigation state, accepted only if it is a query string. */
export function safeListSearch(state: unknown): string {
  const s = (state as FromListState | null)?.listSearch
  return typeof s === 'string' && /^\?[^#]*$/.test(s) && s.length <= 400 ? s : ''
}

/** Where one report sits in the list the instructor came from. */
export type QueuePosition = {
  index: number
  total: number
  prev: string | null
  next: string | null
}

/** Null when the attempt is not in the list (an earlier attempt opened from
 *  the report header, or a row the filter hides): no previous/next then. */
export function queuePosition(queue: string[], id: string): QueuePosition | null {
  const index = queue.indexOf(id)
  if (index < 0) return null
  return {
    index,
    total: queue.length,
    prev: index > 0 ? queue[index - 1] : null,
    next: index < queue.length - 1 ? queue[index + 1] : null,
  }
}

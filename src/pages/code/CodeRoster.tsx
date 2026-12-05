/**
 * All attempts at one coding assignment, for deciding which to open. Each
 * row shows where that attempt's final code came from and the plain counts
 * behind it. Rows are in name order by default; the one other order is by
 * most recent activity, never by how much was pasted, and nothing here is a score.
 *
 * Mount it with the response of GET /api/code/assignments/:id/attempts.
 */
import { useMemo, useState, type ReactNode } from 'react'
import type { RosterResponse, RosterRow } from '../../code/types'
import { LANGUAGE_NAME } from '../../code/types'
import { duration, num, plural, when } from '../../code/format'
import { ORIGIN_META, COUNTED_ORIGINS } from '../../code/originMeta'
import { OriginBar, countedTotal } from '../../code/ui/OriginSummary'
import { card, Chip, InfoTip, Swatch } from '../../code/ui/bits'
import { summaryTestClaim } from '../../code/testClaims'
import { sealChip, sealLimit } from '../../code/sealLimit'
import type { LateArrival } from '../../lib/code/summary'
import '../../code/ui/code.css'

type Sort = 'name' | 'recent'
type Show = 'all' | 'submitted' | 'open'

export type CodeRosterProps = {
  roster: RosterResponse
  /** Link target for an attempt's record. */
  attemptHref: (attemptId: string) => string
  /** Called instead of following the link (for client-side routing); call e.preventDefault() yourself if you navigate. */
  onOpenAttempt?: (attemptId: string, e: React.MouseEvent) => void
  /** Left of the header, e.g. a link back to the assignment list. */
  back?: ReactNode
  /** Right of the header, e.g. an "Edit assignment" button. */
  actions?: ReactNode
}

/** The limits as they were at the seal when the summary says so; the attempt's and today's otherwise. */
function StatusCell({ r, lockAt }: { r: RosterRow; lockAt: string | null }) {
  if (!r.submittedAt) return <Chip tone="indigo">In progress</Chip>
  if (r.autoSubmitted) {
    const basis = r.summary?.basis?.asOf === 'seal' ? r.summary.basis : null
    return <Chip>{sealChip(sealLimit(basis ? basis.deadlineAt : r.deadlineAt, basis ? basis.lockAt : lockAt, r.submittedAt))}</Chip>
  }
  return <Chip tone="emerald">Submitted</Chip>
}

/** Above the row's link, so a pointer, a tap or the keyboard reaches it. */
const overLink = 'relative z-10'

function PasteCell({ r }: { r: RosterRow }) {
  const s = r.summary
  if (!s) return <span className="text-slate-300 dark:text-slate-600">—</span>
  const input = inputPastesText(r)
  const unlinked = unlinkedText(r)
  const others = [input, unlinked].filter(Boolean).join(' · ')
  // No paste into a file, but text pasted into a program's input that the program wrote into one.
  const programWrote = s.externalPastes === 0 ? s.origin['paste.external'] ?? 0 : 0
  if (programWrote > 0) return <span className="tabular-nums">{num(programWrote)} ch pasted<span className="block text-[11px] text-slate-500 dark:text-slate-400">written into the files by the program{others ? ` · ${others}` : ''}</span></span>
  if (s.externalPastes === 0) return others ? <span className="tabular-nums">none in the files<span className="block text-[11px] text-slate-500 dark:text-slate-400">{others}</span></span> : <span className="text-slate-500 dark:text-slate-400">none</span>
  return (
    <span className="tabular-nums">
      {plural(s.externalPastes, 'paste')}
      <span className="block text-[11px] text-slate-500 dark:text-slate-400">
        {num(s.origin['paste.external'])} ch in final code ·{' '}
        {s.workspaceNotedPastes === undefined
          ? // Summarised before notes said who wrote them: the count may include the workspace's own notes.
            (s.notedPastes === s.externalPastes ? (s.externalPastes === 1 ? 'with a note' : 'all with notes') : s.notedPastes === 0 ? 'no notes' : `${s.notedPastes} with notes`)
          : s.notedPastes === s.externalPastes ? (s.externalPastes === 1 ? 'with a student note' : 'all with student notes') : s.notedPastes === 0 ? 'no student notes' : `${s.notedPastes} with student notes`}
        {!!s.workspaceNotedPastes && ` · ${s.workspaceNotedPastes} noted only by the workspace`}
        {!!s.workspaceNotes?.notHeld && ` · ${s.workspaceNotes.notHeld} workspace ${s.workspaceNotes.notHeld === 1 ? 'note' : 'notes'} not holding when the server checked`}
        {others && ` · and ${others}`}
      </span>
    </span>
  )
}

/** Arrival after a limit, in a few words, for the status cell: how many, and how long after. */
function LateLine({ r }: { r: RosterRow }) {
  const late = r.summary?.late
  if (!late) return null
  const d = late.afterDeadline
  const c = late.afterClose
  const firstAfter = (l: LateArrival) => duration(Math.max(0, new Date(l.firstReceivedAt).getTime() - new Date(l.limit).getTime()))
  const one = (l: LateArrival, what: string) => `${plural(l.events, 'event')} received after ${what}, ${l.events === 1 ? '' : 'the first '}${firstAfter(l)} after`
  const parts = d && c && d.events === c.events && d.firstSeq === c.firstSeq
    ? [one(d, 'the time limit and the close')]
    : [d && one(d, 'the time limit'), c && one(c, 'the close')].filter(Boolean)
  return (
    <span className="mt-1 flex items-start gap-1 text-[11px] text-slate-500 dark:text-slate-400">
      <span>{parts.join(' · ')}</span>
      <span className={overLink}>
        <InfoTip label="About events received late">
          By the server’s clock. The workspace sends work a moment after it is done, and records the end of a run a limit stopped, so a few events seconds after a limit is how the end of an attempt usually arrives. Later ones may have been sent late (a lost connection, a closed laptop) or written after the limit; the record cannot tell which. The record says how many changed the files.
        </InfoTip>
      </span>
    </span>
  )
}

/** "record incomplete", with where the replay stops. */
function Incomplete({ problemSeq }: { problemSeq: number | null }) {
  return (
    <span className="mt-1 flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
      record incomplete
      <span className={overLink}>
        <InfoTip label="About an incomplete record">The event list stops replaying at event {problemSeq ?? '?'}: later events are not shown in the files. Open the record for details.</InfoTip>
      </span>
    </span>
  )
}

/** Outside pastes whose text no edit carries (the file was outside the record then). */
function unlinkedText(r: RosterRow): string | null {
  const n = r.summary?.unlinkedExternalPastes
  return n ? `${plural(n, 'paste')} from outside not traced into the files` : null
}

/** Facts the server checked about the record itself, under the status. */
function ServerChecks({ r }: { r: RosterRow }) {
  const shapes = r.summary?.unproducedShapes
  const refused = r.refused
  if (!(shapes && shapes.events > 0) && !(refused && refused.events > 0)) return null
  return (
    <>
      {refused && refused.events > 0 && (
        <span className="mt-1 flex items-start gap-1 text-[11px] text-slate-500 dark:text-slate-400">
          <span>{plural(refused.events, 'event')} refused after the limit</span>
          <span className={overLink}>
            <InfoTip label="About refused events">The student’s browser sent {plural(refused.events, 'more event')} after the attempt was sealed or its time and grace were over. The server refused {refused.events === 1 ? 'it' : 'them'}: {refused.events === 1 ? 'it is' : 'they are'} not in the record or the files, and what {refused.events === 1 ? 'it' : 'they'} held was not kept.</InfoTip>
          </span>
        </span>
      )}
      {shapes && shapes.events > 0 && (
        <span className="mt-1 flex items-start gap-1 text-[11px] text-slate-500 dark:text-slate-400">
          <span>{plural(shapes.events, 'edit')} of a shape the workspace does not record</span>
          <span className={overLink}>
            <InfoTip label="About edits of an unrecorded shape">{shapes.events === 1 ? 'One edit has' : `${num(shapes.events)} edits have`} a shape this workspace never records under the label {shapes.events === 1 ? 'it carries' : 'they carry'}, such as several characters from one key press (first: event {shapes.firstSeq ?? '?'}). The record shows the label as sent; it cannot say what produced {shapes.events === 1 ? 'it' : 'them'}.</InfoTip>
          </span>
        </span>
      )}
    </>
  )
}

/** Pastes into a running program's input, when the summary counts them. */
function inputPastesText(r: RosterRow): string | null {
  const n = r.summary?.programInputPastes
  return n ? `${plural(n, 'paste')} into the program’s input` : null
}

/** The last test result, bounded and attributed: counts come from the student's browser.
 *  A summary that does not say how many tests the run set out to run (one made
 *  before it did) is never written as a fraction: the run may have been stopped. */
function testsText(r: RosterRow): string | null {
  const c = r.summary ? summaryTestClaim(r.summary) : null
  if (!c) return null
  if (c.kind === 'beyond') return `reported ${num(c.passed)}/${num(c.passed + c.failed)} tests; ${num(c.visibleTests)} shown to students`
  if (c.complete === true) return `last tests ${num(c.passed)}/${num(c.total ?? c.ran)} passed · reported`
  if (c.total !== null) return `last tests: ${num(c.ran)} of ${num(c.total)} run, ${num(c.passed)} passed · reported`
  return `last tests: ${num(c.passed)} passed, ${num(c.failed)} did not · reported`
}

/** Why a row has no summary, or how far behind its summary is; null when it is current. */
function summaryState(r: RosterRow): string | null {
  if (!r.summary) {
    if (r.events === 0) return 'no events yet'
    return r.summaryPending ? `summary being worked out · ${plural(r.events, 'event')} so far` : `no summary yet · ${plural(r.events, 'event')} so far`
  }
  if (!r.submittedAt && r.summaryAsOfSeq !== undefined && r.summaryAsOfSeq < r.events) {
    return `summary covers ${num(r.summaryAsOfSeq)} of ${plural(r.events, 'event')}${r.summaryComputedAt ? `, as of ${when(r.summaryComputedAt)}` : ''}`
  }
  return null
}

/** Rows that share a name: which one this is, by start time. */
function useSameName(rows: RosterRow[]) {
  return useMemo(() => {
    const key = (n: string) => n.trim().replace(/\s+/g, ' ').toLowerCase()
    const groups = new Map<string, RosterRow[]>()
    for (const r of rows) groups.set(key(r.studentName), [...(groups.get(key(r.studentName)) ?? []), r])
    const out = new Map<string, { k: number; of: number }>()
    for (const g of groups.values()) {
      const of = Math.max(g.length, ...g.map((r) => r.sameNameAttempts ?? 1))
      if (of < 2) continue
      const sorted = [...g].sort((a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime())
      sorted.forEach((r, i) => out.set(r.id, { k: i + 1, of }))
    }
    return out
  }, [rows])
}

/** Under the name: which of several attempts under it this is, other attempts started from the
 *  same browser, and, when the roster mixes both kinds, that the name is an account's rather than typed. */
/** How the row's name was established; older servers send only nameTyped. */
const identityOf = (r: RosterRow) => r.identity ?? (r.nameTyped ? 'typed' : 'account')
// Typed names are explained once, above the table.
const IDENTITY_NOTE = { lms: 'name from Canvas', account: 'name from a signed-in account', typed: null } as const

function NameNote({ r, same, mixed, attemptHref }: { r: RosterRow; same: { k: number; of: number } | undefined; mixed: boolean; attemptHref: (id: string) => string }) {
  // Said on each row only when the roster holds more than one kind (typed names are explained above the table).
  // An attempt by the course's own staff (an instructor trying it from Canvas) always says so.
  const staff = identityOf(r) === 'lms' && r.courseStaff === true
  const account = staff ? 'course staff in Canvas · name from Canvas' : mixed ? IDENTITY_NOTE[identityOf(r)] : null
  const browser = r.sameBrowser ?? []
  if (!same && !account && !browser.length) return null
  return (
    <span className="mt-0.5 block text-[11px] font-normal text-slate-500 dark:text-slate-400">
      {account}
      {account && same && ' · '}
      {same && <>{same.k} of {same.of} attempts under this name · started {when(r.startedAt)}</>}
      {browser.length > 0 && (
        <span className="block">
          {browser.every((o) => o.oneAfterOther) ? 'same browser, one after the other, as' : 'started in the same browser as'}{' '}
          {browser.slice(0, 2).map((o, k) => (
            <span key={o.attemptId}>
              {k > 0 && (k === browser.length - 1 ? ' and ' : ', ')}
              <a href={attemptHref(o.attemptId)} className={`${overLink} underline decoration-slate-300 underline-offset-2 hover:text-indigo-700 dark:decoration-slate-600 dark:hover:text-indigo-300`}>{o.name || 'Unnamed student'}</a>
            </span>
          ))}
          {browser.length > 2 && ` and ${browser.length - 2} more (a shared computer does this too)`}
        </span>
      )}
    </span>
  )
}

/** Said above the table when the server sent only part of the roster. */
export const rosterCappedText = (c: { shown: number; total: number }) =>
  `This list shows the first ${num(c.shown)} of ${num(c.total)} attempts, by student name. The counts, filters and notes about the same name or browser on this page cover only those.`

export function CodeRoster({ roster, attemptHref, onOpenAttempt, back, actions }: CodeRosterProps) {
  const [sort, setSort] = useState<Sort>('name')
  const [show, setShow] = useState<Show>('all')
  const [query, setQuery] = useState('')
  const rows = roster.attempts
  const submitted = rows.filter((r) => r.submittedAt).length

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = rows.filter(
      (r) => (show === 'all' || (show === 'submitted') === !!r.submittedAt) && (!q || r.studentName.toLowerCase().includes(q)),
    )
    const by: Record<Sort, (a: RosterRow, b: RosterRow) => number> = {
      name: (a, b) => a.studentName.localeCompare(b.studentName),
      recent: (a, b) => new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime(),
    }
    // Ties (one name, several attempts) in the order they were started.
    const started = (r: RosterRow) => new Date(r.startedAt).getTime()
    return [...list].sort((a, b) => by[sort](a, b) || a.studentName.localeCompare(b.studentName) || started(a) - started(b))
  }, [rows, show, sort, query])

  const legendKinds = COUNTED_ORIGINS.filter((k) => rows.some((r) => (r.summary?.origin[k] ?? 0) > 0))
  const sameName = useSameName(rows)
  const typedNames = rows.some((r) => identityOf(r) === 'typed')
  const fromCanvas = rows.filter((r) => identityOf(r) === 'lms').length
  // Both kinds in one roster (an instructor trying their own link, a student from the LMS): rows say which.
  const mixed = new Set(rows.map(identityOf)).size > 1
  const open = (id: string) => (e: React.MouseEvent) => onOpenAttempt?.(id, e)

  return (
    <div className="min-h-screen bg-slate-100 dark:bg-slate-950">
      <header className="border-b border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="mx-auto flex max-w-[1360px] flex-wrap items-center justify-between gap-3 px-3 py-3 sm:px-6">
          <div className="flex min-w-0 flex-col items-start gap-x-3 gap-y-1.5 sm:flex-row sm:items-center">
            {back}
            <div className="min-w-0">
              <h1 className="text-base font-semibold sm:truncate text-slate-900 dark:text-slate-100">{roster.assignment.title}</h1>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                {LANGUAGE_NAME[roster.config.language] ?? roster.config.language} · {plural(rows.length, 'attempt')} · {num(submitted)} submitted
                {roster.assignment.lockAt && ` · closes ${when(roster.assignment.lockAt)}`}
              </p>
            </div>
          </div>
          {actions}
        </div>
      </header>

      <main className="mx-auto max-w-[1360px] px-3 py-4 sm:px-6 sm:py-5">
        {roster.capped && (
          <p role="status" data-testid="roster-capped" className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
            {rosterCappedText(roster.capped)}
          </p>
        )}
        {rows.length === 0 ? (
          // The same words as the writing roster's empty state (src/pages/InstructorList.tsx).
          <div className={`${card} px-6 py-14 text-center text-sm text-slate-500 dark:text-slate-400`}>No students have started this assignment yet.</div>
        ) : (
          <>
            <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
              <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 text-xs dark:border-slate-700 dark:bg-slate-900" role="group" aria-label="Show">
                {(
                  [
                    ['all', `All ${rows.length}`],
                    ['submitted', `Submitted ${submitted}`],
                    ['open', `In progress ${rows.length - submitted}`],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    aria-pressed={show === k}
                    onClick={() => setShow(k)}
                    className={`rounded-md px-2.5 py-1 ${show === k ? 'bg-slate-800 text-white dark:bg-slate-200 dark:text-slate-900' : 'text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800'}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400">
                Order
                <select value={sort} onChange={(e) => setSort(e.target.value as Sort)} className="rounded-md border border-slate-200 bg-white py-1 pl-2 pr-7 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200">
                  <option value="name">Name</option>
                  <option value="recent">Most recent activity</option>
                </select>
              </label>
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Find a student"
                aria-label="Find a student"
                className="w-full rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs outline-none focus:border-indigo-500 sm:w-48 dark:border-slate-700 dark:bg-slate-900"
              />
              {legendKinds.length > 0 && (
                <ul className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-600 lg:ml-auto dark:text-slate-400" aria-label="Colours in the bars">
                  {legendKinds.map((k) => (
                    <li key={k} className="inline-flex items-center gap-1">
                      <Swatch kind={k} /> {ORIGIN_META[k].label}
                    </li>
                  ))}
                  <li>
                    <InfoTip label="About the bars" align="right">
                      Each bar is one attempt’s final code by captured origin; “ch” is characters not counting spaces. Starter code is left out. A bar says how the text entered the files, not whether it is the student’s own work, and a paste is an ordinary thing; a note, if any, says where it came from. Attempts in progress are summarised from the events so far; a summary that is behind says so.
                    </InfoTip>
                  </li>
                </ul>
              )}
            </div>

            {typedNames && (
              <p className="mb-3 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                Names on attempts started from the student link are what was typed there, not checked against anything: anyone can type any name, and one person can start more than one attempt. Attempts that share a name say so, with when each started{mixed ? '; each row says where its name comes from' : ''}. Attempts started in the same browser name each other; a shared computer does that too.
              </p>
            )}
            {fromCanvas > 0 && (
              <p className="mb-3 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                {fromCanvas === rows.length ? 'Every attempt here is' : `${plural(fromCanvas, 'attempt')} here ${fromCanvas === 1 ? 'is' : 'are'}`} under the name Canvas sent when it was opened from the course, not a typed name.
              </p>
            )}

            {/* Table on wide screens */}
            <div className={`${card} cr-scroll hidden overflow-x-auto md:block`}>
              <table className="w-full text-[13px]">
                <thead className="border-b border-slate-200 bg-slate-50 text-left text-[11px] uppercase tracking-wide text-slate-500 dark:border-slate-800 dark:bg-slate-800/60 dark:text-slate-400">
                  <tr>
                    <th className="px-4 py-2 font-medium">Student</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">Final code by origin</th>
                    <th className="px-3 py-2 font-medium">Pasted from outside</th>
                    <th className="px-3 py-2 font-medium">Unknown cause</th>
                    <th className="px-3 py-2 font-medium">
                      <span className="inline-flex items-center gap-1">
                        Runs
                        <InfoTip label="About runs and tests">Runs and test results are what the student’s browser reported; the server does not run the code. A reported count larger than the tests students are shown is not a result.</InfoTip>
                      </span>
                    </th>
                    <th className="px-3 py-2 font-medium">Active time</th>
                    <th className="hidden px-4 py-2 font-medium lg:table-cell">Last activity</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {shown.map((r) => {
                    const s = r.summary
                    const total = s ? countedTotal(s.origin) : 0
                    return (
                      <tr key={r.id} className="group relative hover:bg-slate-50 dark:hover:bg-slate-800/50">
                        <td className="min-w-[8.5rem] px-4 py-2.5">
                          <a href={attemptHref(r.id)} onClick={open(r.id)} className="font-medium text-slate-800 after:absolute after:inset-0 group-hover:text-indigo-700 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-indigo-500 dark:text-slate-100 dark:group-hover:text-indigo-300">
                            {r.studentName || 'Unnamed student'}
                          </a>
                          <NameNote r={r} same={sameName.get(r.id)} mixed={mixed} attemptHref={attemptHref} />
                        </td>
                        <td className="px-3 py-2.5">
                          <StatusCell r={r} lockAt={roster.assignment.lockAt} />
                          <LateLine r={r} />
                          {s && !s.replayOk && <Incomplete problemSeq={s.problemSeq} />}
                          <ServerChecks r={r} />
                        </td>
                        <td className="w-[26%] px-3 py-2.5">
                          {s ? (
                            <div className="flex items-center gap-2.5">
                              <OriginBar totals={s.origin} height="h-2" className={`${overLink} min-w-[90px]`} />
                              <span className="w-16 shrink-0 whitespace-nowrap text-right text-xs tabular-nums text-slate-500 dark:text-slate-400">{num(total)} ch</span>
                            </div>
                          ) : null}
                          {summaryState(r) && <span className={`block text-[11px] text-slate-500 dark:text-slate-400 ${s ? 'mt-1' : ''}`}>{summaryState(r)}</span>}
                        </td>
                        <td className="min-w-[8.5rem] px-3 py-2.5 text-slate-600 dark:text-slate-300"><PasteCell r={r} /></td>
                        <td className="px-3 py-2.5 tabular-nums text-slate-600 dark:text-slate-300">
                          {s ? (s.origin.unknown ? `${num(s.origin.unknown)} ch` : <span className="text-slate-500 dark:text-slate-400">none</span>) : <span className="text-slate-300 dark:text-slate-600">—</span>}
                        </td>
                        <td className="px-3 py-2.5 tabular-nums text-slate-600 dark:text-slate-300">
                          {s ? (
                            <>
                              {s.runs === 0 ? <span className="text-slate-500 dark:text-slate-400">none</span> : num(s.runs)}
                              {testsText(r) && <span className={`block text-[11px] text-slate-500 dark:text-slate-400 ${summaryTestClaim(r.summary!)?.kind === 'counts' ? 'xl:whitespace-nowrap' : ''}`}>{testsText(r)}</span>}
                            </>
                          ) : (
                            <span className="text-slate-300 dark:text-slate-600">—</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 tabular-nums text-slate-600 dark:text-slate-300">
                          {s ? (
                            <>
                              {duration(s.activeMs)}
                              {s.sittings > 1 && <span className="block text-[11px] text-slate-500 dark:text-slate-400">{s.sittings} sittings</span>}
                            </>
                          ) : (
                            <span className="text-slate-300 dark:text-slate-600">—</span>
                          )}
                        </td>
                        <td className="hidden whitespace-nowrap px-4 py-2.5 text-xs tabular-nums text-slate-500 lg:table-cell dark:text-slate-400">{when(r.lastSeenAt)}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              {shown.length === 0 && <p className="px-4 py-8 text-center text-sm text-slate-500 dark:text-slate-400">No attempts match.</p>}
            </div>

            {/* Cards on narrow screens */}
            <ul className="space-y-2 md:hidden">
              {shown.map((r) => {
                const s = r.summary
                return (
                  <li key={r.id}>
                    {/* The name is the link; it covers the card, and the explanations sit above it. */}
                    <div className={`${card} relative p-3.5 hover:border-slate-300 focus-within:ring-2 focus-within:ring-indigo-500`}>
                      <div className="flex items-center justify-between gap-2">
                        <a href={attemptHref(r.id)} onClick={open(r.id)} className="min-w-0 truncate text-sm font-medium text-slate-800 after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none dark:text-slate-100">{r.studentName || 'Unnamed student'}</a>
                        <span className="flex shrink-0 items-center gap-2">
                          <StatusCell r={r} lockAt={roster.assignment.lockAt} />
                        </span>
                      </div>
                      <NameNote r={r} same={sameName.get(r.id)} mixed={mixed} attemptHref={attemptHref} />
                      {s && !s.replayOk && <Incomplete problemSeq={s.problemSeq} />}
                      <ServerChecks r={r} />
                      {s ? (
                        <>
                          <OriginBar totals={s.origin} height="h-2" className="mt-2.5" />
                          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                            {num(countedTotal(s.origin))} ch · {s.externalPastes ? `${plural(s.externalPastes, 'paste')} from outside, ${s.notedPastes} with a${s.workspaceNotedPastes === undefined ? '' : ' student'} note${s.workspaceNotedPastes ? `, ${s.workspaceNotedPastes} noted only by the workspace` : ''}` : s.origin['paste.external'] ? `${num(s.origin['paste.external'])} ch of pasted text written into the files by the program` : 'no outside pastes into the files'}{inputPastesText(r) ? `, ${inputPastesText(r)}` : ''}{unlinkedText(r) ? `, ${unlinkedText(r)}` : ''}
                            {s.origin.unknown ? ` · ${num(s.origin.unknown)} ch unknown cause` : ''} · {s.runs === 0 ? 'no runs' : plural(s.runs, 'run')}{testsText(r) ? ` (${testsText(r)})` : ''} · {duration(s.activeMs)} active
                          </p>
                          {summaryState(r) && <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">{summaryState(r)}</p>}
                        </>
                      ) : (
                        <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">{summaryState(r)} · last activity {when(r.lastSeenAt)}</p>
                      )}
                      <LateLine r={r} />
                    </div>
                  </li>
                )
              })}
            </ul>
          </>
        )}
      </main>
    </div>
  )
}

export default CodeRoster

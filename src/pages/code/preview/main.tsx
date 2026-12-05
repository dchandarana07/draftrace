/**
 * Standalone preview of the coding record pages, with fixture attempts built
 * through the real capture adapter (src/code/fixtures). Open
 * /code-preview.html on the Vite dev server.
 *
 *   ?v=roster | typed | pastes | multi | unknown | empty | long | student | notes | notes-student | zero | broken
 *      | late | late-student | claims | claims-student | odd-files | stopped | program | program-student | close
 *   &n=40     functions in the long attempt (18 ≈ 4.9k events, 40 ≈ 11k, 80 ≈ 22k)
 *   &dark=1   dark theme
 *
 * The roster links open the fixture attempts in place.
 */
import React, { useMemo } from 'react'
import ReactDOM from 'react-dom/client'
import { IconContext, ArrowLeft } from '../../../ui/icons'
import { CodeAttemptReport } from '../CodeAttemptReport'
import { CodeRoster } from '../CodeRoster'
import { checksAttempt, claimsAttempt, closeSealedAttempt, emptyAttempt, lateAttempt, longAttempt, multiAttempt, notesAttempt, pastesAttempt, programWritesAttempt, rosterFixture, stoppedTestsAttempt, typedAttempt, unknownAttempt } from '../../../code/fixtures/attempts'
import type { AttemptRecord } from '../../../code/types'
import type { CodeEvent } from '../../../lib/code/protocol'
import '../../../index.css'

const params = new URLSearchParams(window.location.search)
if (params.get('dark') === '1') document.documentElement.classList.add('dark')
const longN = Number(params.get('n') ?? 40)

const VIEWS: Record<string, { label: string; make: () => AttemptRecord }> = {
  typed: { label: 'Mostly typed', make: () => typedAttempt() },
  pastes: { label: 'Pastes and notes', make: () => pastesAttempt() },
  multi: { label: 'Several files, two days', make: () => multiAttempt() },
  unknown: { label: 'Unknown causes', make: () => unknownAttempt() },
  empty: { label: 'Just started', make: () => emptyAttempt() },
  long: { label: 'Long', make: () => longAttempt(longN) },
  student: { label: 'Student view', make: () => pastesAttempt('student') },
  notes: { label: 'Workspace notes', make: () => notesAttempt() },
  'notes-student': { label: 'Workspace notes, student view', make: () => notesAttempt('student') },
  zero: { label: 'No events', make: () => noEvents() },
  broken: { label: 'Replay breaks', make: () => brokenReplay() },
  late: { label: 'Arrived late', make: () => lateAttempt() },
  'late-student': { label: 'Arrived late, student view', make: () => lateAttempt('student') },
  claims: { label: 'Test claims, output not kept', make: () => claimsAttempt() },
  'claims-student': { label: 'Test claims, student view', make: () => claimsAttempt('student') },
  'odd-files': { label: 'File names the runner refuses', make: () => oddFiles() },
  stopped: { label: 'Test runs stopped part way', make: () => stoppedTestsAttempt() },
  program: { label: 'Program wrote files', make: () => programWritesAttempt() },
  'program-student': { label: 'Program wrote files, student view', make: () => programWritesAttempt('student') },
  close: { label: 'Sealed at close', make: () => closeSealedAttempt() },
  checks: { label: 'Server checks', make: () => checksAttempt() },
}

/** Recorded before new file names had to suit the code runner: the student
 *  created a file the runner would refuse (the server accepted such names then). */
function oddFiles(): AttemptRecord {
  const r = typedAttempt()
  const name = 'notes (old)!.txt'
  const content = 'scratch notes\n'
  const last = r.events[r.events.length - 1]
  const create: CodeEvent = { type: 'file.create', seq: last.seq + 1, ts: last.ts + 5_000, file: name, content, cause: { kind: 'type' } }
  const files = { ...r.files, [name]: content }
  return {
    ...r,
    events: [...r.events, create],
    receivedAt: [...r.receivedAt, r.receivedAt[r.receivedAt.length - 1] + 5_000],
    files,
    submission: r.submission && { ...r.submission, files },
  }
}

/** Right after start: the server holds the starter and nothing else. */
function noEvents(): AttemptRecord {
  const r = emptyAttempt()
  return { ...r, events: [], receivedAt: [], files: r.starter, attempt: { ...r.attempt, lastSeq: 0 } }
}

/** One stored edit no longer fits the files (what a damaged record looks like). */
function brokenReplay(): AttemptRecord {
  const r = pastesAttempt()
  const events = r.events.map((e, i) => (i === 120 && e.type === 'edit' ? { ...e, changes: [{ ...e.changes[0], r: e.changes[0].r + 'zz' }] } : e))
  return { ...r, events }
}

const href = (v: string) => {
  const p = new URLSearchParams(window.location.search)
  p.set('v', v)
  return `?${p.toString()}`
}

function Nav({ current }: { current: string }) {
  return (
    <nav className="flex flex-wrap items-center gap-1 border-b border-slate-800 bg-slate-900 px-4 py-1.5 text-xs text-slate-300">
      <span className="mr-2 font-medium text-slate-400">Preview</span>
      {[['roster', 'Roster'], ...Object.entries(VIEWS).map(([k, v]) => [k, v.label])].map(([k, label]) => (
        <a key={k} href={href(k)} className={`rounded px-2 py-0.5 ${current === k ? 'bg-slate-700 text-white' : 'hover:bg-slate-800'}`}>
          {label}
        </a>
      ))}
      <a href="/code-form-preview.html" className="ml-auto rounded px-2 py-0.5 hover:bg-slate-800">Assignment form</a>
    </nav>
  )
}

const ROSTER_EXTRA = ['typed', 'pastes', 'multi', 'unknown', 'empty', 'long', 'late', 'claims', 'stopped', 'program', 'close', 'checks']

function App() {
  const v = params.get('v') ?? 'roster'
  const t0 = performance.now()
  const content = useMemo(() => {
    if (v === 'roster') {
      const roster = rosterFixture(ROSTER_EXTRA.map((k) => (k === 'long' ? longAttempt(18) : VIEWS[k].make())))
      return <CodeRoster roster={roster} attemptHref={(id) => href(id.replace(/^att-/, ''))} />
    }
    const view = VIEWS[v] ?? VIEWS.typed
    const record = view.make()
    ;(window as unknown as { __built: number }).__built = performance.now() - t0
    return (
      <CodeAttemptReport
        record={record}
        attemptHref={(id) => href(id.replace(/^att-/, ''))}
        back={
          <a href={href('roster')} className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800">
            <ArrowLeft size={13} /> Attempts
          </a>
        }
      />
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v])
  return (
    <>
      <Nav current={v} />
      {content}
    </>
  )
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <IconContext.Provider value={{ weight: 'bold' }}>
      <App />
    </IconContext.Provider>
  </React.StrictMode>,
)

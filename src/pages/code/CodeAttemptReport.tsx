/**
 * The record of one coding attempt. One component for both readers: the
 * instructor who owns the assignment and the student who made the attempt
 * see the same content (the server leaves hidden tests out for the student);
 * only a few words change.
 *
 * Mount it with the response of GET /api/code/attempts/:id/record (see
 * src/code/api.ts and CodeAttemptRoute.tsx for a ready-made loader).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { awayWords, buildIndex, positionAtX, Seeker, xOfPosition, type Insertion, type RunInfo } from '../../code/attemptIndex'
import type { AttemptRecord } from '../../code/types'
import { noteBy, type NoteEvent } from '../../lib/code/protocol'
import { LANGUAGE_NAME } from '../../code/types'
import { clock, duration, num, plural, sameDay, when } from '../../code/format'
import { languageOf } from '../../code/highlight'
import { insertedRanges } from '../../code/lineModel'
import { card, Chip, InfoTip } from '../../code/ui/bits'
import { sealChip, sealLimit, sealWords } from '../../code/sealLimit'
import { CodeView, type ScrollRequest } from '../../code/ui/CodeView'
import { describeEvent, runEndings } from '../../code/ui/describe'
import { InsertionDetail, InsertionList, NoteLine } from '../../code/ui/Insertions'
import { attemptLimits, LimitsSection } from '../../code/ui/Limits'
import { OriginSummary } from '../../code/ui/OriginSummary'
import { RunList } from '../../code/ui/Runs'
import { TestRunNow } from '../../code/ui/TestRunNow'
import { Timeline } from '../../code/ui/Timeline'
import { CodeAttemptDataPanel, CodeDataNotice } from '../../code/ui/DataControls'
import { beyondWords, claimWords, recordTestBound, testClaim } from '../../code/testClaims'
import { Check, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, FileText, Pause, Play, SkipBack, SkipForward } from '../../ui/icons'
import '../../code/ui/code.css'

type Panel = 'insertions' | 'runs' | 'notes'
/** Playback speeds: working time per second of playback. Pauses and breaks
 *  pass at their drawn (short) width, so long gaps do not stall playback. */
const SPEEDS = [
  { ms: 30_000, label: '30 s of work a second' },
  { ms: 120_000, label: '2 min of work a second' },
  { ms: 600_000, label: '10 min of work a second' },
] as const

function useCodeHeight(): number {
  const get = () => (typeof window === 'undefined' ? 560 : Math.max(360, Math.min(720, window.innerHeight - 300)))
  const [h, setH] = useState(get)
  useEffect(() => {
    const on = () => setH(get())
    window.addEventListener('resize', on)
    return () => window.removeEventListener('resize', on)
  }, [])
  return h
}

function Fact({ label, children, tip }: { label: string; children: ReactNode; tip?: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
        {label}
        {tip && <InfoTip label={`About “${label}”`}>{tip}</InfoTip>}
      </dt>
      <dd className="mt-0.5 text-[13px] leading-snug text-slate-800 dark:text-slate-100">{children}</dd>
    </div>
  )
}

const iconBtn =
  'inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900 disabled:pointer-events-none disabled:opacity-35 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-500 dark:text-slate-300 dark:hover:bg-slate-800'

export type CodeAttemptReportProps = {
  record: AttemptRecord
  /** Rendered at the left of the header, e.g. a link back to the roster. */
  back?: ReactNode
  /** Link to another attempt's record (attempts started from the same browser). */
  attemptHref?: (attemptId: string) => string
  /** After staff deleted this attempt from its page (e.g. back to the roster). */
  onDeleted?: () => void
}

export function CodeAttemptReport({ record, back, attemptHref, onDeleted }: CodeAttemptReportProps) {
  const index = useMemo(
    () =>
      buildIndex(record.starter, record.events, {
        receivedAt: record.receivedAt,
        runOutputs: record.runs,
        serverFiles: record.files,
        submissionFiles: record.submission?.files ?? null,
        // As the roster bounds it: the tests shown at seal, when the summary stored them.
        visibleTests: recordTestBound(record).visibleTests,
        visibleTestsAsOf: recordTestBound(record).asOf,
        noteChecks: record.workspaceNoteChecks,
        noteChecksLimited: record.workspaceNoteChecksLimited,
      }),
    [record],
  )
  const seeker = useMemo(() => new Seeker(index), [index])
  const n = index.events.length
  const end = index.applied
  const student = record.viewer === 'student'
  const language = record.config.language

  const finalFiles = useMemo(() => Object.keys(index.final.files).sort(), [index])
  const [position, setPositionRaw] = useState(end)
  const [file, setFile] = useState<string>(() => (index.final.files[record.config.entry] !== undefined ? record.config.entry : finalFiles[0] ?? record.config.entry))
  const [panel, setPanel] = useState<Panel>(() => (index.insertions.length || !index.runs.length ? 'insertions' : 'runs'))
  const [picked, setPicked] = useState<Insertion | null>(null)
  const [openRun, setOpenRun] = useState<string | null>(null)
  const [tint, setTint] = useState(true)
  const [follow, setFollow] = useState(true)
  const [playing, setPlaying] = useState(false)
  // Default: the speed that plays the whole attempt in roughly 20 to 60 seconds.
  const [speed, setSpeed] = useState<number>(() => (SPEEDS.find((v) => index.axisMs / v.ms <= 60) ?? SPEEDS[SPEEDS.length - 1]).ms)
  const [dragging, setDragging] = useState(false)
  const panelRef = useRef<HTMLElement>(null)
  const [scrollReq, setScrollReq] = useState<ScrollRequest | null>(null)
  const viewHeight = useCodeHeight()
  // As tall as the longest file gets (so the box does not jump while
  // replaying), within the window.
  const longest = useMemo(() => {
    let max = 0
    for (const t of [...Object.values(index.final.files), ...Object.values(index.starter)]) max = Math.max(max, t.split('\n').length)
    for (const i of index.insertions) max = Math.max(max, i.lines)
    return max
  }, [index])
  const codeHeight = Math.max(320, Math.min(viewHeight, longest * 20 + 24))
  const nonce = useRef(0)

  const snap = useMemo(() => seeker.at(position), [seeker, position])
  const eventAt = position > 0 ? index.events[position - 1] : null

  const scrollTo = useCallback((line: number) => setScrollReq({ line, nonce: ++nonce.current }), [])

  /** Moves the playhead; when following, shows the file the event changed. */
  const setPosition = useCallback(
    (p: number, opts: { follow?: boolean } = {}) => {
      const q = Math.max(0, Math.min(end, p))
      setPositionRaw(q)
      const e = q > 0 ? index.events[q - 1] : null
      if ((opts.follow ?? follow) && e && (e.type === 'edit' || e.type === 'file.create')) {
        setFile(e.file)
        if (e.type === 'edit') {
          const text = seeker.at(q).files[e.file] ?? ''
          const at = Math.min(...e.changes.map((c) => c.o))
          scrollTo(text.slice(0, at).split('\n').length)
        }
      }
    },
    [end, follow, index, seeker, scrollTo],
  )

  // Playback runs along the compressed time axis, so a paste and a minute
  // of typing take the time they took (pauses drawn short), not one frame
  // against hundreds.
  useEffect(() => {
    if (!playing) return
    let raf = 0
    let last = performance.now()
    let x = xOfPosition(index, position)
    const perMs = index.axisMs > 0 ? speed / index.axisMs / 1000 : 0
    const tick = (now: number) => {
      const dt = Math.min(100, now - last)
      last = now
      x = perMs > 0 ? x + dt * perMs : x
      setPositionRaw((p) => {
        const q = perMs > 0 ? Math.max(p, Math.min(end, positionAtX(index, x))) : Math.min(end, p + 1)
        return q
      })
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
    // Restarted only when playing or speed changes; `position` is read once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, speed, end, index])

  // While playing: stop at the end, and follow the file being edited.
  useEffect(() => {
    if (!playing) return
    if (position >= end) setPlaying(false)
    const e = position > 0 ? index.events[position - 1] : null
    if (follow && e && (e.type === 'edit' || e.type === 'file.create')) {
      setFile(e.file)
      if (e.type === 'edit') {
        const t = snap.files[e.file] ?? ''
        scrollTo(t.slice(0, Math.min(...e.changes.map((c) => c.o))).split('\n').length)
      }
    }
  }, [position, playing, end, follow, index, snap, scrollTo])

  const text = snap.files[file]
  const runs = snap.runs.get(file) ?? []
  const fresh = useMemo(() => (eventAt?.type === 'edit' && eventAt.file === file ? insertedRanges(eventAt.changes) : undefined), [eventAt, file])
  const pickedSeqs = useMemo(() => new Set(picked?.seqs ?? []), [picked])
  const openable = useMemo(() => new Set(index.insertions.flatMap((i) => i.seqs)), [index])
  const insertionBySeq = useMemo(() => {
    const m = new Map<number, Insertion>()
    for (const i of index.insertions) for (const q of i.seqs) m.set(q, i)
    return m
  }, [index])

  const filesNow = useMemo(() => {
    const now = Object.keys(snap.files)
    const later = finalFiles.filter((f) => !now.includes(f))
    return [...now.sort().map((f) => ({ path: f, exists: true })), ...later.map((f) => ({ path: f, exists: false }))]
  }, [snap, finalFiles])

  // Text before an edit's first changed offset is the same before and after
  // it, so the line can be read from the snapshot after the event.
  const lineOf = useCallback(
    (f: string, offset: number) => {
      const after = snap.files[f]
      return after === undefined ? null : after.slice(0, offset).split('\n').length
    },
    [snap],
  )
  const status = eventAt ? describeEvent(eventAt, lineOf, index.visibleTests, index.visibleTestsAsOf) : n === 0 ? 'Nothing has been recorded yet.' : 'The starter files, before the first event.'

  /** On narrow screens the side panel sits below the code; bring it into view. */
  const revealPanel = () => {
    if (typeof window !== 'undefined' && window.innerWidth < 1024) requestAnimationFrame(() => panelRef.current?.scrollIntoView({ block: 'start', behavior: 'auto' }))
  }
  const openInsertion = (ins: Insertion) => {
    setPicked(ins)
    setPanel('insertions')
    setPlaying(false)
    setFile(ins.file)
    setPosition(ins.endIdx + 1, { follow: false })
    scrollTo(ins.line)
    revealPanel()
  }
  const choosePanel = (p: Panel) => {
    setPanel(p)
    if (p !== 'insertions') setPicked(null)
  }
  const showRun = (r: RunInfo) => {
    setPlaying(false)
    setPicked(null)
    setPosition((r.end?.idx ?? r.idx) + 1, { follow: false })
    if (r.end?.errorLine && (r.end.errorFile ?? r.entry)) {
      setFile(r.end.errorFile ?? r.entry)
      scrollTo(r.end.errorLine)
    } else setFile(r.entry)
  }
  const insertionStops = index.insertions.map((i) => i.endIdx + 1)
  const prevStop = [...insertionStops].reverse().find((p) => p < position)
  const nextStop = insertionStops.find((p) => p > position)

  const s = index.summary
  const limits = attemptLimits(index, record)
  const firstLimit = limits[0]
  const cautions = limits.filter((l) => l.tone === 'note')
  const lastRun = [...index.runs].reverse().find((r) => r.end && (r.end.passed !== undefined || r.end.failed !== undefined))
  const lastClaim = lastRun?.end ? testClaim(lastRun.end.passed, lastRun.end.failed, index.visibleTests, { total: lastRun.end.total, status: lastRun.end.status }) : null
  const whose = student ? 'your' : 'the student’s'
  const awayMs = index.away.reduce((t, a) => t + (a.ms ?? 0), 0)
  /** Pastes from outside into a running program's input (the terminal), not into a file. */
  /** Outside pastes whose text no edit carries (the file was outside what the record holds then). */
  const unlinked = s.unlinkedExternalPastes ?? 0
  const inputPastes = index.runs.flatMap((r) => r.inputs).filter((x) => x.via !== 'at-once' && x.origin === 'external' && !x.fact)
  /** Of the characters pasted from outside, those a program wrote from its pasted input: in the
   *  character counts, but not pastes of their own (the summary counts the pastes into the input). */
  const programPasted = index.insertions.filter((r) => r.kind === 'paste.external' && r.detail === 'program input').reduce((t, r) => t + r.nonSpace, 0)
  const studentNotes = index.notes.filter((x) => noteBy(x) === 'student')
  const workspaceNotes = index.notes.filter((x) => noteBy(x) === 'workspace')
  // The student's own notes; the workspace's are listed apart, under their own heading.
  const notesCount = studentNotes.filter((x) => x.kind !== 'skipped').length + (record.submission?.reflection ? 1 : 0)
  const multiDay = index.sittings.length > 1 && !sameDay(index.sittings[0].startTs, index.sittings[index.sittings.length - 1].endTs)
  const openRunInfo = openRun ? index.runs.find((r) => r.runId === openRun) : undefined
  const markLine = panel === 'runs' && openRunInfo?.end?.errorLine && (openRunInfo.end.errorFile ?? openRunInfo.entry) === file ? openRunInfo.end.errorLine : null

  const noteItem = (note: NoteEvent) => {
    const about = note.ref !== undefined ? index.insertions.find((i) => i.notes.includes(note)) : undefined
    return (
      <li key={note.seq} className="space-y-1">
        <NoteLine note={note} viewer={record.viewer} showTime check={index.noteChecks.get(note.seq)} />
        {about && (
          <button type="button" onClick={() => openInsertion(about)} className="pl-2.5 text-xs text-indigo-700 hover:underline dark:text-indigo-300">
            About: {about.kind === 'paste.external' ? 'paste' : 'insertion'} of {plural(about.chars, 'character')} at {clock(about.ts)}
          </button>
        )}
      </li>
    )
  }

  const sub = record.submission
  // The chip names the state in the roster's words; the time beside it is plain text, so it can wrap.
  const startedTs = new Date(record.attempt.startedAt).getTime()
  // When it was submitted, as the roster says it: the moment the submit reached the server, at
  // which it was judged (a submit can wait a little for its turn before the seal is written).
  const submittedAt = sub ? record.attempt.submittedAt ?? sub.createdAt : null
  const statusAt = submittedAt ?? record.attempt.lastSeenAt
  // An automatic submission names the limit that applied (the earlier of the time limit and the
  // close, among those passed by the seal) and when it was sealed, which can be well after.
  const atSeal = record.basis?.asOf === 'seal' ? record.basis : null
  const sealed = sub?.autoSubmitted ? sealLimit(atSeal ? atSeal.deadlineAt : record.attempt.deadlineAt, atSeal ? atSeal.lockAt : record.assignment.lockAt, statusAt) : null
  const statusChip = sub ? (
    sub.autoSubmitted ? <Chip tone="slate">{sealChip(sealed)}</Chip> : <Chip tone="emerald">Submitted</Chip>
  ) : (
    <Chip tone="indigo">In progress</Chip>
  )
  const sameBrowser = !student ? record.sameBrowser ?? [] : []

  return (
    <div className="min-h-screen bg-slate-100 dark:bg-slate-950">
      <header className="border-b border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="mx-auto flex max-w-[1360px] flex-wrap items-center justify-between gap-x-6 gap-y-2 px-3 py-3 sm:px-6">
          <div className="flex min-w-0 flex-col items-start gap-x-3 gap-y-1.5 sm:flex-row sm:items-center">
            {back}
            <div className="min-w-0">
              <h1 className="text-base font-semibold text-slate-900 sm:truncate dark:text-slate-100">
                {student && <span className="font-normal text-slate-500 dark:text-slate-400">Your record · </span>}
                {record.assignment.title}
              </h1>
              <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                {!student && (
                  <>
                    <span className="font-medium text-slate-700 dark:text-slate-200">{record.studentName || 'Unnamed student'}</span>
                    {record.nameTyped && (
                      <>
                        <span aria-hidden>·</span>
                        <span className="inline-flex items-center gap-1">
                          name typed on the assignment link
                          <InfoTip label="About names typed on the link">Anyone who has the assignment link can type any name; it is not checked against an account or a class list. One person can also start more than one attempt under different names.</InfoTip>
                        </span>
                      </>
                    )}
                    {record.identity === 'lms' && (
                      <>
                        <span aria-hidden>·</span>
                        <span className="inline-flex items-center gap-1">
                          name from Canvas
                          <InfoTip label="About names from Canvas">The name is the one Canvas sent for this student when they opened this course from Canvas. It was not typed here.</InfoTip>
                        </span>
                      </>
                    )}
                    <span aria-hidden>·</span>
                  </>
                )}
                {statusChip}
                <span>
                  {sub ? (sub.autoSubmitted ? sealWords(sealed, statusAt) : when(statusAt)) : <>last activity {when(statusAt)}</>}
                </span>
                <span aria-hidden>·</span>
                <span>started {sameDay(startedTs, new Date(statusAt).getTime()) ? clock(startedTs) : when(record.attempt.startedAt)}</span>
                {record.attempt.deadlineAt && !(sub?.autoSubmitted && sealed?.kind === 'time-limit') && (
                  <>
                    <span aria-hidden>·</span>
                    <span>time limit ends {when(record.attempt.deadlineAt)}</span>
                  </>
                )}
              </p>
            </div>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {LANGUAGE_NAME[language] ?? language} · Run uses <span className="font-mono text-slate-700 dark:text-slate-200">{record.config.entry}</span>
          </p>
        </div>
      </header>

      <main className="mx-auto max-w-[1360px] space-y-4 px-3 py-4 sm:px-6 sm:py-5">
        {student && (
          <p className="text-[13px] text-slate-600 dark:text-slate-300">
            This is the record your instructor sees, built from what the workspace captured while you worked. Hidden tests are the only thing left out.
          </p>
        )}
        {student && (
          <details className="group rounded-xl border border-slate-200 bg-white px-4 py-3 text-[13px] dark:border-slate-800 dark:bg-slate-900">
            <summary className="cursor-pointer font-medium text-slate-700 dark:text-slate-200">About your data: what is recorded, who can see it, how long it is kept</summary>
            <CodeDataNotice className="mt-3" title="The data notice for coding assignments" deletable={record.dataDeletion === true} />
          </details>
        )}

        {sameBrowser.length > 0 && (
          <section aria-label="Who this attempt is under" className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-[13px] leading-relaxed text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
            Started in the same browser as {plural(sameBrowser.length, 'other attempt')} at this assignment:{' '}
            {sameBrowser.map((o, k) => (
              <span key={o.attemptId}>
                {k > 0 && (k === sameBrowser.length - 1 ? ' and ' : ', ')}
                {attemptHref ? <a href={attemptHref(o.attemptId)} className="font-medium text-indigo-700 hover:underline dark:text-indigo-300">{o.name || 'Unnamed student'}</a> : <span className="font-medium text-slate-800 dark:text-slate-100">{o.name || 'Unnamed student'}</span>}
                {` (started ${when(o.startedAt)}${o.oneAfterOther ? '; one was submitted before the other started' : ''})`}
              </span>
            ))}
            . A shared computer does this too; it does not mean the same person.
          </section>
        )}

        <section className={`${card} p-5`} aria-label="Summary">
          <OriginSummary index={index} viewer={record.viewer} selectedFile={file} onPickFile={(f) => { setFile(f); setPosition(end, { follow: false }) }} />
          <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-4 border-t border-slate-100 pt-4 sm:grid-cols-3 xl:grid-cols-6 dark:border-slate-800">
            <Fact label="Time" tip="Active time adds up the gaps between events of two minutes or less. A gap of 2 to 30 minutes is a pause; over 30 minutes starts a new sitting.">
              {n === 0 ? '—' : (
                <>
                  {duration(s.activeMs)} active
                  <span className="block text-xs text-slate-500 dark:text-slate-400">{plural(s.sittings, 'sitting')}{index.pauses.length > 0 && `, ${plural(index.pauses.length, 'pause')}`}</span>
                </>
              )}
            </Fact>
            <Fact label="Runs">
              {s.runs === 0 && !s.runsNotStarted ? 'None' : <>{num(s.runs)}<span className="block text-xs text-slate-500 dark:text-slate-400">{s.runs > 0 && runEndings(s)}{s.runs > 0 && s.runsNotStarted ? ' · ' : ''}{s.runsNotStarted ? `${num(s.runsNotStarted)} could not start` : ''}</span></>}
            </Fact>
            <Fact label="Last test run" tip={`Test results come from ${whose} browser, which runs the code and sends the counts. The server does not run it, so it cannot check them.`}>
              {lastRun && lastClaim ? (
                <>
                  {lastClaim.kind === 'counts' ? claimWords(lastClaim).replace(/^./, (c) => c.toUpperCase()) : <>Reported {num(lastClaim.passed)} of {num(lastClaim.passed + lastClaim.failed)} passed</>}
                  <span className="block text-xs text-slate-500 dark:text-slate-400">
                    {lastClaim.kind === 'beyond'
                      ? <>{beyondWords(lastClaim, index.visibleTestsAsOf)} Sent by {whose} browser at {multiDay ? when(lastRun.ts) : clock(lastRun.ts)}.</>
                      : <>
                          {lastRun.end?.status === 'stopped' && (lastClaim.complete === null ? 'Stopped before the end (how many tests it set out to run was not recorded), ' : lastClaim.complete === false ? 'Stopped before every test ran, ' : 'Stopped after every test ran, ')}
                          at {multiDay ? when(lastRun.ts) : clock(lastRun.ts)}, as {whose} browser reported
                        </>}
                  </span>
                </>
              ) : (
                'No test run'
              )}
            </Fact>
            <Fact label="Pasted from outside">
              {s.externalPastes === 0 && index.pastedNonSpace === 0 ? (inputPastes.length === 0 && !unlinked ? 'None' : <>None in the files<span className="block text-xs text-slate-500 dark:text-slate-400">{[inputPastes.length ? `${plural(inputPastes.length, 'paste')} into the program’s input while it ran` : '', unlinked ? `${plural(unlinked, 'paste')} whose text the record could not follow into the files` : ''].filter(Boolean).join(' · ')}</span></>) : (
                <>
                  {s.externalPastes > 0 ? `${plural(s.externalPastes, 'paste')}, ` : ''}{plural(index.pastedNonSpace, 'character')}
                  <span className="block text-xs text-slate-500 dark:text-slate-400">
                    {num(index.totals['paste.external'])} in the final code
                    {s.externalPastes > 0 && ` · ${index.notedPastes === 0 ? `no notes from ${student ? 'you' : 'the student'}` : `${index.notedPastes} with a note from ${student ? 'you' : 'the student'}`}`}
                    {index.workspaceNotedPastes > 0 && ` · ${index.workspaceNotedPastes} noted only by the workspace`}
                    {programPasted > 0 && ` · ${s.externalPastes > 0 ? `${plural(programPasted, 'character')} of them` : 'all'} written into the files by the program from its pasted input`}
                    {inputPastes.length > 0 && ` · and ${plural(inputPastes.length, 'paste')} into the program’s input while it ran`}
                    {unlinked > 0 && ` · and ${plural(unlinked, 'paste')} whose text the record could not follow into the files`}
                  </span>
                </>
              )}
            </Fact>
            <Fact label="Window not in focus">
              {index.away.length === 0 ? 'None recorded' : <>{plural(index.away.length, 'time')}<span className="block text-xs text-slate-500 dark:text-slate-400">{awayWords(index.away, awayMs, duration)}</span></>}
            </Fact>
            <Fact label="Recorded" tip="An event is one recorded step: a key press, a paste, a run starting or ending, the window losing focus, a note, and so on. Event numbers on this page count them in order.">
              {plural(n, 'event')}
              <span className="block text-xs text-slate-500 dark:text-slate-400">
                {s.firstTs !== null && s.lastTs !== null ? `${when(s.firstTs)} to ${sameDay(s.firstTs, s.lastTs) ? clock(s.lastTs) : when(s.lastTs)}` : 'nothing yet'}
                {index.limits.clockBackwards > 0 && ' (the clock went back during the attempt)'}
              </span>
            </Fact>
          </dl>
        </section>

        {cautions.length > 0 ? (
          <section aria-label="Things to know about this record" className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 dark:border-slate-800 dark:bg-slate-900/60">
            <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">{cautions.length === 1 ? 'One thing to know about this record' : `${cautions.length} things to know about this record`}</p>
            <ul className="mt-1.5 space-y-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              {cautions.map((c) => (
                <li key={c.key} className="flex gap-2">
                  <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-slate-500" />
                  <span>{c.text}</span>
                </li>
              ))}
            </ul>
            <a href="#record-limits" className="mt-2 inline-block text-xs font-medium text-slate-600 underline decoration-slate-300 underline-offset-2 hover:text-indigo-700 hover:decoration-indigo-300 dark:text-slate-300 dark:decoration-slate-600 dark:hover:text-indigo-300">
              How to read this record
            </a>
          </section>
        ) : (
          firstLimit && (
            <p className="flex items-start gap-2 px-1 text-xs leading-5 text-slate-600 dark:text-slate-300">
              {firstLimit.tone === 'ok' && <Check size={13} className="mt-[3px] shrink-0 text-slate-500 dark:text-slate-400" />}
              <span>
                {firstLimit.text}{' '}
                <a href="#record-limits" className="whitespace-nowrap font-medium text-slate-600 underline decoration-slate-300 underline-offset-2 hover:text-indigo-700 hover:decoration-indigo-300 dark:text-slate-300 dark:decoration-slate-600 dark:hover:text-indigo-300">
                  How to read this record
                </a>
              </span>
            </p>
          )
        )}

        <section className={`${card} overflow-hidden`} aria-label="Replay">
          <div className="border-b border-slate-100 px-4 pb-3 pt-3 sm:px-5 dark:border-slate-800">
            <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">How the work unfolded</h2>
              {n > 0 && <p className="text-[11px] text-slate-500 dark:text-slate-400">Drag or use the arrow keys to move through the record; the files below follow.</p>}
            </div>
            {n > 0 ? (
              <Timeline
                index={index}
                viewer={record.viewer}
                position={position}
                onPosition={(p, how) => {
                  setPlaying(false)
                  if (how === 'drag') setDragging(true)
                  setPosition(p)
                }}
                onDragEnd={() => setDragging(false)}
                onPickInsertion={openInsertion}
                onPickRun={(r) => {
                  choosePanel('runs')
                  setOpenRun(r.runId)
                  showRun(r)
                  revealPanel()
                }}
                picked={picked}
              />
            ) : (
              <p className="py-4 text-sm text-slate-500 dark:text-slate-400">No events yet. The files below are the starter.</p>
            )}
            {n > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
              <div className="flex items-center" role="group" aria-label="Playback">
                <button type="button" className={iconBtn} onClick={() => { setPlaying(false); setPosition(0) }} disabled={position === 0} aria-label="Go to the start" title="Start (starter files)">
                  <SkipBack size={15} />
                </button>
                <button type="button" className={iconBtn} onClick={() => { setPlaying(false); setPosition(position - 1) }} disabled={position === 0} aria-label="One event back" title="One event back">
                  <ChevronLeft size={15} />
                </button>
                <button
                  type="button"
                  className="mx-1 inline-flex h-8 w-8 items-center justify-center rounded-full bg-slate-900 text-white hover:bg-slate-700 disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 dark:bg-white dark:text-slate-900 dark:hover:bg-slate-200"
                  onClick={() => {
                    if (!playing && position >= end) setPositionRaw(0)
                    setPlaying(!playing)
                  }}
                  disabled={n === 0}
                  aria-label={playing ? 'Pause' : 'Play'}
                >
                  {playing ? <Pause size={14} /> : <Play size={14} />}
                </button>
                <button type="button" className={iconBtn} onClick={() => { setPlaying(false); setPosition(position + 1) }} disabled={position >= end} aria-label="One event forward" title="One event forward">
                  <ChevronRight size={15} />
                </button>
                <button type="button" className={iconBtn} onClick={() => { setPlaying(false); setPosition(end) }} disabled={position >= end} aria-label="Go to the end" title="End (final files)">
                  <SkipForward size={15} />
                </button>
              </div>
              <div className="flex items-center gap-1 border-l border-slate-200 pl-3 dark:border-slate-700">
                <button type="button" className={iconBtn} disabled={prevStop === undefined} onClick={() => { const i = index.insertions.find((x) => x.endIdx + 1 === prevStop); if (i) openInsertion(i) }} aria-label="Previous insertion" title="Previous insertion">
                  <ChevronsLeft size={15} />
                </button>
                <span className="text-xs text-slate-500 dark:text-slate-400">Insertions</span>
                <button type="button" className={iconBtn} disabled={nextStop === undefined} onClick={() => { const i = index.insertions.find((x) => x.endIdx + 1 === nextStop); if (i) openInsertion(i) }} aria-label="Next insertion" title="Next insertion">
                  <ChevronsRight size={15} />
                </button>
              </div>
              <label className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                Speed
                <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} className="rounded-md border border-slate-200 bg-white py-0.5 pl-1.5 pr-6 text-xs dark:border-slate-700 dark:bg-slate-900">
                  {SPEEDS.map((v) => (
                    <option key={v.ms} value={v.ms}>
                      {v.label}
                    </option>
                  ))}
                </select>
              </label>
              <p className="text-xs tabular-nums text-slate-500 sm:ml-auto dark:text-slate-400" aria-live={playing || dragging ? 'off' : 'polite'}>
                {position === n && position > 0 ? 'Final files · ' : position === end && end < n ? 'Replay stops here · ' : ''}
                {n > 0 ? `event ${num(position)} of ${num(n)}` : ''}
                {eventAt ? ` · ${when(eventAt.ts)}` : ''}
              </p>
            </div>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-[200px_minmax(0,1fr)_380px]">
            {/* files */}
            <nav aria-label="Files" className="border-b border-slate-100 lg:border-b-0 lg:border-r dark:border-slate-800">
              <p className="hidden px-4 pb-1 pt-3 text-[11px] font-medium uppercase tracking-wide text-slate-500 lg:block dark:text-slate-400">Files at this moment</p>
              <ul className="flex gap-1 overflow-x-auto px-2 py-2 lg:block lg:space-y-0.5 lg:overflow-visible lg:py-1">
                {filesNow.map((f) => {
                  const changing = eventAt && (eventAt.type === 'edit' || eventAt.type === 'file.create') && eventAt.file === f.path
                  return (
                    <li key={f.path} className="shrink-0">
                      <button
                        type="button"
                        onClick={() => setFile(f.path)}
                        aria-current={file === f.path ? 'true' : undefined}
                        className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-[12px] ${
                          file === f.path ? 'bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100' : 'text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800/60'
                        } ${f.exists ? '' : 'opacity-50'}`}
                        title={f.exists ? undefined : 'Not created yet at this moment'}
                      >
                        <FileText size={13} className="shrink-0 text-slate-400" />
                        <span className="truncate">{f.path}</span>
                        {changing && <span className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full bg-indigo-600" aria-label="changed by this event" />}
                      </button>
                    </li>
                  )
                })}
              </ul>
              <div className="hidden space-y-2 border-t border-slate-100 px-4 py-3 text-xs text-slate-600 lg:block dark:border-slate-800 dark:text-slate-300">
                <label className="flex items-start gap-2">
                  <input type="checkbox" checked={tint} onChange={(e) => setTint(e.target.checked)} className="mt-0.5 accent-indigo-600" />
                  Tint text by origin
                </label>
                <label className="flex items-start gap-2">
                  <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} className="mt-0.5 accent-indigo-600" />
                  Follow the file being edited
                </label>
              </div>
            </nav>

            {/* code */}
            <div className="min-w-0 border-b border-slate-100 lg:border-b-0 lg:border-r dark:border-slate-800">
              <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-4 py-1.5 dark:border-slate-800">
                <span className="truncate font-mono text-[12px] text-slate-700 dark:text-slate-200">{file}</span>
                <span className="flex items-center gap-3 text-[11px] text-slate-500 dark:text-slate-400">
                  <label className="flex items-center gap-1 lg:hidden">
                    <input type="checkbox" checked={tint} onChange={(e) => setTint(e.target.checked)} className="accent-indigo-600" /> Tint
                  </label>
                  <label className="flex items-center gap-1 lg:hidden">
                    <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} className="accent-indigo-600" /> Follow edits
                  </label>
                  <span className="tabular-nums text-slate-500 dark:text-slate-400">{text !== undefined ? `${plural(text.split('\n').length, 'line')}` : ''}</span>
                </span>
              </div>
              {text !== undefined ? (
                <CodeView
                  text={text}
                  runs={runs}
                  language={languageOf(file, language)}
                  tint={tint}
                  fresh={fresh}
                  picked={pickedSeqs}
                  openable={openable}
                  onPickSeq={(q) => {
                    const ins = insertionBySeq.get(q)
                    if (ins) {
                      setPicked(ins)
                      setPanel('insertions')
                      revealPanel()
                    }
                  }}
                  scrollTo={scrollReq}
                  markLine={markLine}
                  label={`${file} at event ${position}`}
                  height={codeHeight}
                />
              ) : (
                <div className="flex items-center justify-center px-6 text-center text-sm text-slate-500 dark:text-slate-400" style={{ height: codeHeight }}>
                  {file} does not exist at this moment.
                </div>
              )}
              <p className="border-t border-slate-100 px-4 py-2 text-xs text-slate-600 lg:truncate dark:border-slate-800 dark:text-slate-300" title={status}>
                {status}
              </p>
            </div>

            {/* side panel */}
            <aside ref={panelRef} className="min-w-0 scroll-mt-2" aria-label="Details">
              <div
                role="tablist"
                aria-label="Details"
                className="flex border-b border-slate-100 px-2 dark:border-slate-800"
                onKeyDown={(e) => {
                  const order: Panel[] = ['insertions', 'runs', 'notes']
                  const k = order.indexOf(panel)
                  const next = e.key === 'ArrowRight' ? order[(k + 1) % 3] : e.key === 'ArrowLeft' ? order[(k + 2) % 3] : null
                  if (!next) return
                  e.preventDefault()
                  choosePanel(next)
                  document.getElementById(`cr-tab-${next}`)?.focus()
                }}
              >
                {(
                  [
                    ['insertions', 'Insertions', index.insertions.length],
                    ['runs', 'Runs', index.runs.length],
                    ['notes', 'Notes', notesCount],
                  ] as const
                ).map(([key, label, count]) => (
                  <button
                    key={key}
                    role="tab"
                    id={`cr-tab-${key}`}
                    type="button"
                    aria-selected={panel === key}
                    aria-controls="cr-panel"
                    tabIndex={panel === key ? 0 : -1}
                    onClick={() => choosePanel(key)}
                    className={`-mb-px border-b-2 px-3 py-2 text-[13px] ${
                      panel === key ? 'border-slate-900 font-medium dark:border-white text-slate-900 dark:text-slate-100' : 'border-transparent text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 dark:text-slate-400'
                    }`}
                  >
                    {label} <span className="tabular-nums text-slate-500 dark:text-slate-400">{count}</span>
                  </button>
                ))}
              </div>
              <div className="cr-scroll overflow-y-auto lg:max-h-[var(--panel-h)]" style={{ ['--panel-h' as string]: `${codeHeight + 70}px` }} role="tabpanel" id="cr-panel" aria-labelledby={`cr-tab-${panel}`}>
                {panel === 'insertions' &&
                  (picked ? (
                    <InsertionDetail
                      ins={picked}
                      index={index}
                      language={language}
                      viewer={record.viewer}
                      onBack={() => setPicked(null)}
                      onShowMoment={() => {
                        setFile(picked.file)
                        setPosition(picked.endIdx + 1, { follow: false })
                        scrollTo(picked.line)
                      }}
                      onShowNow={(f, line) => {
                        setFile(f)
                        setPosition(end, { follow: false })
                        scrollTo(line)
                      }}
                    />
                  ) : (
                    <InsertionList index={index} onOpen={openInsertion} picked={picked} viewer={record.viewer} />
                  ))}
                {/* Kept mounted while another tab is shown, so a run in progress and its result stay. */}
                {!student && record.config.tests.length > 0 && (
                  <div hidden={panel !== 'runs'}>
                    <TestRunNow record={record} />
                  </div>
                )}
                {panel === 'runs' && <RunList index={index} record={record} onShowRun={showRun} openRun={openRun} setOpenRun={setOpenRun} />}
                {panel === 'notes' && (
                  <div className="space-y-4 px-4 py-3">
                    {sub?.reflection && (
                      <div>
                        <p className="mb-1 text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">Reflection at submission</p>
                        <p className="text-[13px] leading-relaxed text-slate-700 dark:text-slate-200">{sub.reflection}</p>
                      </div>
                    )}
                    {studentNotes.length === 0 && !sub?.reflection && (
                      <p className="py-6 text-center text-sm text-slate-500 dark:text-slate-400">{student ? 'You have not added any notes.' : 'The student added no notes.'}</p>
                    )}
                    {studentNotes.length > 0 && <ol className="space-y-3" aria-label={student ? 'Your notes' : 'The student’s notes'}>{studentNotes.map(noteItem)}</ol>}
                    {workspaceNotes.length > 0 && (
                      <div>
                        <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">Written by the workspace</p>
                        <ol className="space-y-3" aria-label="Notes written by the workspace">{workspaceNotes.map(noteItem)}</ol>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </aside>
          </div>
        </section>

        <LimitsSection index={index} record={record} />

        {!student && (
          <CodeAttemptDataPanel
            attemptId={record.attempt.id}
            studentName={record.studentName}
            notice={record.notice}
            canDelete={record.canDelete === true}
            // Staff can reach this page by the student's own link too: then back to the attempts.
            onDeleted={() => (onDeleted ? onDeleted() : window.location.assign(`/instructor/code/${encodeURIComponent(record.assignment.id)}`))}
          />
        )}
      </main>
    </div>
  )
}

export default CodeAttemptReport

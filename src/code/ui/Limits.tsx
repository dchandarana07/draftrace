/**
 * What the record can and cannot say: first the things specific to this
 * attempt (replay check, clock, unknown causes, scripted input, capture
 * problems), then the limits every record shares. Short sentences, each
 * next to a fact; no general disclaimer text.
 */
import type { ReactNode } from 'react'
import { awayWords, type AttemptIndex } from '../attemptIndex'
import type { AttemptRecord } from '../types'
import type { LateArrival } from '../../lib/code/summary'
import { clock, duration, num, plural, when } from '../format'
import { ORIGIN_META, detailWords } from '../originMeta'
import { OUTPUT_NOT_KEPT } from '../../lib/code/runUpload'
import { changesFiles } from '../../lib/code/protocol'
import { HISTORY_WALK } from '../../lib/code/origin'
import { testClaim } from '../testClaims'
import { Check, AlertTriangle } from '../../ui/icons'
import { card } from './bits'

export type LimitNote = { key: string; tone: 'ok' | 'note'; text: ReactNode }

function browserOf(ua: string): string {
  const b = /Edg\/(\d+)/.exec(ua) ? `Edge ${/Edg\/(\d+)/.exec(ua)![1]}` : /Chrome\/(\d+)/.exec(ua) ? `Chrome ${/Chrome\/(\d+)/.exec(ua)![1]}` : /Firefox\/(\d+)/.exec(ua) ? `Firefox ${/Firefox\/(\d+)/.exec(ua)![1]}` : /Safari\//.test(ua) ? 'Safari' : 'a browser'
  const os = /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'ChromeOS' : /Android/.test(ua) ? 'Android' : /Linux/.test(ua) ? 'Linux' : /iPhone|iPad/.test(ua) ? 'iOS' : null
  return os ? `${b} on ${os}` : b
}

/** The attempt-specific notes, in the order they matter. */
export function attemptLimits(index: AttemptIndex, record: AttemptRecord): LimitNote[] {
  const L = index.limits
  const out: LimitNote[] = []
  const n = index.events.length
  const subject = record.viewer === 'student' ? 'your' : 'the student’s'
  if (L.replayProblem) {
    out.push({
      key: 'replay',
      tone: 'note',
      text: <>Replay stops at event {num(L.replayProblem.seq)} of {num(n)} ({L.replayProblem.reason}). Later events are not shown in the files or listed as insertions. The counts of pastes, runs and notes at the top include them; the bar and the files do not.</>,
    })
  } else if (L.replayMatchesSubmission === false || L.replayMatchesServer === false) {
    out.push({ key: 'replay', tone: 'note', text: <>Replaying the {num(n)} events does not give the stored files exactly. The files shown here are the replay.</> })
  } else if (n > 0) {
    out.push({
      key: 'replay',
      tone: 'ok',
      text: (
        <>
          Replaying the {num(n)} recorded events from the starter gives exactly the {record.submission ? 'submitted' : 'stored'} files: the record is consistent with itself. That is all this check shows; it does not confirm how the events were produced.
        </>
      ),
    })
  }

  // Python runs started in a browser that could not pass typed input (no JSPI: ide/src/session/runModel.ts).
  const noInput = index.events.filter((e) => e.type === 'meta' && e.info.kind === 'no-typed-input')
  if (noInput.length) {
    const one = noInput.length === 1
    out.push({
      key: 'no-typed-input',
      tone: 'note',
      text: (
        <>
          {one ? 'One run' : `${num(noInput.length)} runs`} of {subject} program started in a browser that could not pass typed input to Python programs (first: event {num(noInput[0].seq)}). In {one ? 'that run' : 'those runs'} input() received nothing, so an EOFError at input() came from the browser, not from a mistake in the code.
        </>
      ),
    })
  }

  // Events that reached the server after the time limit or the close, by its own clock.
  const late = record.late
  const limitWord = record.viewer === 'student' ? 'your time limit ended' : 'the attempt’s time limit ended'
  const arrivals = [
    late?.afterDeadline && { l: late.afterDeadline, what: limitWord },
    late?.afterClose && { l: late.afterClose, what: 'the assignment closed' },
  ].filter((x): x is { l: LateArrival; what: string } => !!x)
  if (arrivals.length) {
    const counted = (l: LateArrival) => `${l.events === 1 ? 'One event' : `${num(l.events)} events`}${l.events === 1 ? ` (event ${num(l.firstSeq)})` : `, from event ${num(l.firstSeq)} on,`}`
    // How long after the limit they arrived, and how many changed the files, from the receipt times.
    const span = (l: LateArrival) => {
      const at = index.events.findIndex((e) => e.seq === l.firstSeq)
      const limit = new Date(l.limit).getTime()
      const firstMs = new Date(l.firstReceivedAt).getTime() - limit
      let lastAt = new Date(l.firstReceivedAt).getTime()
      let changed = 0
      let stampedAfter = 0
      if (at >= 0) {
        // Only the events this arrival counts.
        for (let i = at; i < Math.min(index.events.length, at + l.events); i++) {
          if (record.receivedAt[i] !== undefined) lastAt = Math.max(lastAt, record.receivedAt[i])
          if (changesFiles(index.events[i])) changed++
          if (index.events[i].ts > limit) stampedAfter++
        }
      }
      return { firstMs, lastMs: lastAt - limit, changed: at >= 0 ? changed : null, stampedAfter: at >= 0 ? stampedAfter : null }
    }
    const after = (l: LateArrival) => {
      const t = span(l)
      const first = duration(Math.max(0, t.firstMs))
      const last = duration(Math.max(0, t.lastMs))
      const times = l.events === 1 ? `${first} after it` : first === last ? `all ${first} after it` : `the first ${first} after it, the last ${last} after it`
      const files = t.changed === null ? '' : t.changed === 0 ? ` None of ${l.events === 1 ? 'it' : 'them'} changed the files.` : l.events === 1 ? ' It changed the files.' : t.changed === l.events ? ' All of them changed the files.' : ` ${num(t.changed)} of them changed the files.`
      // The event's own time, from the student's computer: a claim, but one the page can state.
      const stamped = t.stampedAfter === null ? '' : l.events === 1
        ? (t.stampedAfter ? ` By ${subject} computer’s clock it was made after the limit.` : ` By ${subject} computer’s clock it was made before the limit.`)
        : t.stampedAfter === 0 ? ` By ${subject} computer’s clock all of them were made before the limit.` : ` By ${subject} computer’s clock ${num(t.stampedAfter)} of them ${t.stampedAfter === 1 ? 'was' : 'were'} made after the limit.`
      return { times, files: files + stamped, lastMs: t.lastMs }
    }
    // The same events after both limits read as one sentence.
    const same = arrivals.length === 2 && arrivals[0].l.events === arrivals[1].l.events && arrivals[0].l.firstSeq === arrivals[1].l.firstSeq
    const many = arrivals.some((a) => a.l.events > 1)
    // Work done up to a limit reaches the server a moment later, and a run the limit stopped
    // records its end then: arriving within a minute is the usual end of an attempt.
    const soon = arrivals.every((a) => after(a.l).lastMs <= 60_000)
    out.push({
      key: 'late-arrivals',
      tone: 'note',
      text: (
        <>
          {same ? (
            <>{counted(arrivals[0].l)} reached the server after {arrivals[0].what} ({when(arrivals[0].l.limit)}) and after {arrivals[1].what} ({when(arrivals[1].l.limit)}): {after(arrivals[1].l).times}, by the server’s clock.{after(arrivals[1].l).files} </>
          ) : (
            arrivals.map((a) => <span key={a.what}>{counted(a.l)} reached the server after {a.what} ({when(a.l.limit)}): {after(a.l).times}, by the server’s clock.{after(a.l).files} </span>)
          )}
          {soon
            ? <>The workspace sends work a moment after it is done, and records the end of a run a limit stopped, so work from the last moments before a limit can reach the server seconds after it. The record cannot tell when each event was written. </>
            : <>{many ? 'They' : 'It'} may have been written before then and sent late (after a lost connection or a closed laptop, for example) or written after; the record cannot tell which. </>}
          {many ? 'They are' : 'It is'} part of the files shown here{record.submission ? ' and of the submission' : ''}.
        </>
      ),
    })
  }

  // Work refused after the limit: the browser's claim that it had more; none of it is in the record.
  const refused = record.refused
  if (refused && refused.events > 0) {
    out.push({
      key: 'refused',
      tone: 'note',
      text: (
        <>
          {refused.events === 1 ? 'One more event' : `${num(refused.events)} more events`} from {subject} browser {refused.events === 1 ? 'was' : 'were'} refused: {refused.events === 1 ? 'it' : 'they'} reached the server after the attempt was sealed, or after its time and the grace after it were over
          {refused.firstAt ? <>, {refused.lastAt && refused.lastAt !== refused.firstAt ? <>from {when(refused.firstAt)} to {when(refused.lastAt)}</> : when(refused.firstAt)}, by the server’s clock</> : null}. {refused.events === 1 ? 'It is' : 'They are'} not in this record or in the files, and what {refused.events === 1 ? 'it' : 'they'} held was not kept. The count is what the browser sent.
        </>
      ),
    })
  }

  // Edits whose shape the workspace never records under the label they carry (the server checks).
  const shapes = record.shapes
  if (shapes && shapes.events > 0) {
    out.push({
      key: 'shapes',
      tone: 'note',
      text: (
        <>
          {shapes.events === 1 ? 'One edit has' : `${num(shapes.events)} edits have`} a shape this workspace never records under the label {shapes.events === 1 ? 'it carries' : 'they carry'}, such as several characters from one key press{shapes.firstSeq !== null && <> (first: event {num(shapes.firstSeq)})</>}. {shapes.events === 1 ? 'It is' : 'They are'} shown with {shapes.events === 1 ? 'its' : 'their'} label as recorded; the record cannot say what produced {shapes.events === 1 ? 'it' : 'them'}.
        </>
      ),
    })
  }

  // Workspace notes the server checked and found not to hold.
  const notHeld = (record.workspaceNoteChecks ?? []).filter((c) => c.held === false)
  if (notHeld.length) {
    out.push({
      key: 'notes-not-held',
      tone: 'note',
      text: (
        <>
          {notHeld.length === 1 ? 'One note' : `${num(notHeld.length)} notes`} marked as written by the workspace {notHeld.length === 1 ? 'does' : 'do'} not hold when the server checks {notHeld.length === 1 ? 'it' : 'them'} against what it holds (first: event {num(notHeld[0].seq)}). A workspace note is a sentence {subject} browser sent; the server’s check is next to each note.
        </>
      ),
    })
  }

  // "Already in the files" notes the server could not check because the record stops replaying before their paste.
  const replayBroke = (record.workspaceNoteChecks ?? []).filter((c) => c.held === null && !c.unchecked && c.fact === 'in-files')
  if (replayBroke.length) {
    const one = replayBroke.length === 1
    out.push({
      key: 'notes-replay-broke',
      tone: 'note',
      text: (
        <>
          {one ? 'One note' : `${num(replayBroke.length)} notes`} marked as written by the workspace {one ? 'says' : 'say'} the pasted text was already in the files, but the record stops replaying before {one ? 'that paste' : 'those pastes'} (first: event {num(replayBroke[0].seq)}), so the server could not check {one ? 'it' : 'them'}. {one ? 'It is' : 'They are'} not counted as holding or not holding.
        </>
      ),
    })
  }

  // Workspace notes the server did not check: the record needed more work than it allows for one record.
  const unchecked = record.workspaceNoteChecksLimited
  if (unchecked) {
    out.push({
      key: 'notes-unchecked',
      tone: 'note',
      text: (
        <>
          The server checked {num(unchecked.checked)} of the {num(unchecked.notes)} notes marked as written by the workspace (first not checked: event {num(unchecked.firstUncheckedSeq)}). Checking the rest needed more work than it does for one record. A note it did not check is not counted as holding or not holding.
        </>
      ),
    })
  }

  if (index.summary.analysisLimitedAt !== undefined) {
    out.push({
      key: 'analysis-limited',
      tone: 'note',
      text: (
        <>
          From event {num(index.summary.analysisLimitedAt)} on, the record was too long for the page to match every undo to the edit it reverses and repeated text to where it repeats. Labels from there are the events’ own causes, so an undo, or a paste of text copied in the workspace, may show as unknown, and a copy as an editor command, rather than keep the label of the text it brought back.
        </>
      ),
    })
  }

  if (L.beyondHistory) {
    const one = L.beyondHistory.count === 1
    out.push({
      key: 'undo-beyond-history',
      tone: 'note',
      text: (
        <>
          {one ? 'One undo or redo' : `${num(L.beyondHistory.count)} undos or redos`} could not be matched to the edits {one ? 'it reverses' : 'they reverse'} within the part of the file’s history the record keeps, at most its newest {num(HISTORY_WALK)} edits (first: event {num(L.beyondHistory.first)}). What {one ? 'it' : 'they'} brought back is labelled unknown, rather than keep {one ? 'its earlier label' : 'their earlier labels'}.
        </>
      ),
    })
  }

  if (L.programWrittenNonSpace > 0) {
    out.push({
      key: 'program-written',
      tone: 'note',
      text: (
        <>
          {plural(L.programWrittenNonSpace, 'character')} in the final files {L.programWrittenNonSpace === 1 ? 'was' : 'were'} written by {subject} program during runs. The record shows what was pasted or typed into the program’s input, and labels written lines that match that input as pasted; it does not see how the program produced the rest, so text the program changed on the way (decoded, for example, or read from another file) is labelled as the program’s.
        </>
      ),
    })
  }

  const beyond = index.runs.flatMap((r) => {
    const c = r.end ? testClaim(r.end.passed, r.end.failed, index.visibleTests, { total: r.end.total, status: r.end.status }) : null
    return c?.kind === 'beyond' ? [{ r, c }] : []
  })
  if (beyond.length) {
    const { r, c } = beyond[0]
    out.push({
      key: 'tests-beyond',
      tone: 'note',
      text: (
        <>
          {beyond.length === 1 ? 'One test run' : `${num(beyond.length)} test runs`} reported more tests than the assignment {index.visibleTestsAsOf === 'seal' ? 'showed students when the attempt was submitted' : 'shows students now'} ({num(c.visibleTests)}), {beyond.length === 1 ? '' : 'the first '}at {clock(r.ts)}: {num(c.passed)} passed and {num(c.failed)} failed. Test counts are sent by {subject} browser, so {beyond.length === 1 ? 'this one is' : 'these are'} shown as reported, not as a result.
        </>
      ),
    })
  }

  const notKept = index.runs.filter((r) => r.output?.detail === OUTPUT_NOT_KEPT).length
  const withOutput = index.runs.filter((r) => r.output).length
  // Runs that could not start had nothing to keep.
  const pastCount = record.runOutputLimits && withOutput >= record.runOutputLimits.runs ? index.runs.filter((r) => !r.output && r.end?.status !== 'not-started').length : 0
  if (notKept + pastCount > 0) {
    out.push({
      key: 'output-not-kept',
      tone: 'note',
      text: (
        <>
          The output of {plural(notKept + pastCount, 'run')} was not kept: this attempt reached the server’s storage limit for program output. How each run ended, and any test counts, are still in the record.
        </>
      ),
    })
  }

  const unknownTotal = L.unknownByDetail.reduce((s, u) => s + u.nonSpace, 0)
  if (unknownTotal > 0) {
    out.push({
      key: 'unknown',
      tone: 'note',
      text: (
        <>
          {plural(unknownTotal, 'character')} in the final files have an unknown cause
          {L.unknownByDetail.length > 0 && ': '}
          {L.unknownByDetail.map((u, k) => (
            <span key={k}>
              {k > 0 && (k === L.unknownByDetail.length - 1 ? ' and ' : ', ')}
              {num(u.nonSpace)} when {detailWords(u.detail ?? undefined) ?? 'nothing more was recorded'}
            </span>
          ))}
          .
        </>
      ),
    })
  }
  if (L.scriptedInputNotices.length) {
    out.push({
      key: 'scripted',
      tone: 'note',
      text: (
        <>
          The browser marked input as not coming from the user at least {plural(L.scriptedInputAtLeast, 'time')}, first at {clock(index.events[L.scriptedInputNotices[0].idx].ts)}. Browser extensions, password managers, accessibility tools and automation all do this.
        </>
      ),
    })
  }
  for (const d of L.degraded) {
    out.push({ key: `deg${d.idx}`, tone: 'note', text: <>At {clock(index.events[d.idx].ts)} the recorder reported: “{d.detail}”. Labels after that point carry less information.</> })
  }
  for (const d of L.integrity) {
    out.push({ key: `int${d.idx}`, tone: 'note', text: <>At {clock(index.events[d.idx].ts)} the recorder’s copy of {d.file} stopped matching the editor. Labels in that file after that point may be off.</> })
  }
  if (L.clockBackwards > 0) {
    out.push({
      key: 'clock',
      tone: 'note',
      text: <>The computer’s clock went backwards {plural(L.clockBackwards, 'time')} during the attempt, so times and gaps around {L.clockBackwards === 1 ? 'that point' : 'those points'} are not reliable. The order of events is.</>,
    })
  }
  if (L.longestDelivery !== null && L.longestDelivery > 10 * 60_000) {
    out.push({
      key: 'late',
      tone: 'note',
      text: <>Some events reached the server up to {duration(L.longestDelivery)} after their recorded time. The workspace keeps events while offline and sends them later; a clock set wrong looks the same.</>,
    })
  }
  if (index.legacyWorkspaceWording > 0) {
    out.push({
      key: 'legacy-notes',
      tone: 'note',
      text: <>{index.legacyWorkspaceWording === 1 ? 'One note begins' : `${num(index.legacyWorkspaceWording)} notes begin`} “Noted by the workspace” but {index.legacyWorkspaceWording === 1 ? 'does' : 'do'} not say who wrote {index.legacyWorkspaceWording === 1 ? 'it' : 'them'} (notes recorded before notes carried their author do not), so the record cannot tell whether the workspace wrote {index.legacyWorkspaceWording === 1 ? 'it' : 'them'} or {record.viewer === 'student' ? 'you' : 'the student'} typed {index.legacyWorkspaceWording === 1 ? 'it' : 'them'}. {index.legacyWorkspaceWording === 1 ? 'It is' : 'They are'} shown and counted as {subject} own.</>,
    })
  }
  if (L.clockAhead > 0) {
    out.push({ key: 'ahead', tone: 'note', text: <>{plural(L.clockAhead, 'event')} carry a time later than when the server received them, so {subject} computer clock was ahead.</> })
  }
  return out
}

export function LimitsSection({ index, record }: { index: AttemptIndex; record: AttemptRecord }) {
  const L = index.limits
  const notes = attemptLimits(index, record)
  const awayMs = index.away.reduce((s, a) => s + (a.ms ?? 0), 0)
  const student = record.viewer === 'student'
  const they = student ? 'you' : 'the student'
  const whose = student ? 'your' : 'the student’s'
  return (
    <section id="record-limits" aria-labelledby="record-limits-h" className={`${card} p-5`}>
      <h2 id="record-limits-h" className="text-sm font-semibold text-slate-900 dark:text-slate-100">
        What this record can and cannot tell you
      </h2>
      <div className="mt-4 grid gap-8 lg:grid-cols-2">
        <div>
          <h3 className="text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">This attempt</h3>
          <ul className="mt-2 space-y-2.5 text-[13px] leading-relaxed text-slate-600 dark:text-slate-300">
            {notes.map((x) => (
              <li key={x.key} className="flex gap-2">
                {x.tone === 'ok' ? <Check size={14} className="mt-[3px] shrink-0 text-slate-500 dark:text-slate-400" /> : <AlertTriangle size={14} className="mt-[3px] shrink-0 text-slate-500 dark:text-slate-400" />}
                <span>{x.text}</span>
              </li>
            ))}
            <li className="flex gap-2">
              <span className="mt-[9px] h-1 w-1 shrink-0 rounded-full bg-slate-400" />
              <span>
                Times on this page are the times {student ? 'your' : 'the student’s'} computer’s clock gave each event, shown in this browser’s time zone ({Intl.DateTimeFormat().resolvedOptions().timeZone}).
                {L.receivedFirst !== null && L.receivedLast !== null && (
                  <> By the server’s own clock, it received these events between {when(L.receivedFirst)} and {when(L.receivedLast)}.</>
                )}
              </span>
            </li>
            {L.sessions.length > 0 && (
              <li className="flex gap-2">
                <span className="mt-[9px] h-1 w-1 shrink-0 rounded-full bg-slate-400" />
                <span>
                  The workspace was opened {plural(L.sessions.length, 'time')}, in {[...new Set(L.sessions.map((s) => browserOf(s.userAgent)))].join(', ')}, as the browser reported itself.
                </span>
              </li>
            )}
            {index.runs.length > 0 && (
              <li className="flex gap-2">
                <span className="mt-[9px] h-1 w-1 shrink-0 rounded-full bg-slate-400" />
                <span>Run output and test results are as {student ? 'your' : 'the student’s'} browser reported them; the code runs in the browser, not on the server.</span>
              </li>
            )}
            {index.away.length > 0 && (
              <li className="flex gap-2">
                <span className="mt-[9px] h-1 w-1 shrink-0 rounded-full bg-slate-400" />
                <span>
                  The window was not in focus or was hidden {plural(index.away.length, 'time')}, {awayWords(index.away, awayMs, duration)}. Reading the instructions in another tab counts too; what happened outside the window is not recorded.
                </span>
              </li>
            )}
          </ul>
        </div>
        <div>
          <h3 className="text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">Every record</h3>
          <ul className="mt-2 space-y-2.5 text-[13px] leading-relaxed text-slate-600 dark:text-slate-300">
            <li>
              <span className="font-medium text-slate-800 dark:text-slate-100">Every label is what {whose} browser sent.</span> The workspace page records each change as it happens and sends it; the server checks that the steps fit together, not where they came from. Someone who alters that page, or what it sends, can produce any label, time or test result. Text whose cause was not captured is labelled {ORIGIN_META.unknown.label.toLowerCase()}, not typed.
            </li>
            <li>
              <span className="font-medium text-slate-800 dark:text-slate-100">Nothing is inferred from speed or size.</span> Typed means key presses in this editor produced the text, so retyping from another screen, or software that types for {they}, is recorded as typing. Pasted from outside means the text was not copied inside this workspace: {whose} own earlier code looks the same as anyone else’s. {student ? 'Your' : 'The student’s'} note, if any, is the only account of where it came from. A note marked as written by the workspace is one of a few fixed sentences the workspace records on its own, such as that the text was copied from the instructions it showed.
            </li>
            <li>
              <span className="font-medium text-slate-800 dark:text-slate-100">Moved text keeps its first label</span> when the record can match it: undo, cut and paste, moving lines and copying inside the workspace do not turn typed text into pasted text, or the reverse. A move it cannot match is labelled pasted with the copy not traced, or dropped in.
            </li>
            <li>
              <span className="font-medium text-slate-800 dark:text-slate-100">Active time</span> adds up gaps between events of two minutes or less. Reading, thinking and working on paper show up as pauses. A gap over 30 minutes starts a new sitting.
            </li>
            <li>
              <span className="font-medium text-slate-800 dark:text-slate-100">Nothing outside this window is recorded:</span> other tabs and programs, other devices, conversations. The record shows how the files came to be, not whether the work is {they === 'you' ? 'yours' : 'the student’s own'}.
            </li>
          </ul>
        </div>
      </div>
    </section>
  )
}

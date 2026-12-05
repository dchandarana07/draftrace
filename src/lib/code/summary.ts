/**
 * Roster-level numbers for one coding attempt. Every field is a count or a
 * time taken straight from the record; there is no score and no label.
 */
import { OriginTracker, addTotals, totalsFor, type OriginTotals } from './origin'
import { isProgramInputPaste, noteBy, type CodeEvent, type FileMap, type RunEndEvent } from './protocol'
import { ShapeCounter, type NoteCheck, type NoteChecksLimited, type ShapeFacts } from './recordChecks'

/** Gaps longer than this between events are not counted as working time. */
export const IDLE_GAP_MS = 2 * 60_000
/** A gap longer than this starts a new sitting. */
export const SITTING_GAP_MS = 30 * 60_000

export type AttemptSummary = {
  /** Non-whitespace characters in the final files, by where they came from. */
  origin: OriginTotals
  files: number
  lines: number
  events: number
  /** Pastes into the files of text that was not copied inside the workspace,
   *  counted by paste: edits of one paste (one `pasteId`, as a Replace box
   *  paste used by several replaces) count once. Text a program wrote into a
   *  file from input pasted into it while it ran (cause detail 'program
   *  input') is not a paste of its own here: those pastes are counted once
   *  each in programInputPastes. */
  externalPastes: number
  /** Characters (spaces included) that outside pastes put into the files.
   *  Unlike externalPastes, this and the two below include text a program
   *  wrote from pasted input, so that they count the same text the origin
   *  totals label pasted from outside. */
  externalPasteChars: number
  /** The most characters one outside paste put into the files (its edits
   *  together); each stretch a program wrote from pasted input counts as one. */
  largestExternalPaste: number
  /** Of the externally pasted characters, how many are still in the final files. */
  externalPasteSurviving: number
  /** External pastes the student attached a note to ('skipped' is not a note;
   *  a note the workspace wrote is not the student's). */
  notedPastes: number
  /** External pastes with no note from the student but one from the
   *  workspace (what it saw of where the text came from). Absent from
   *  summaries stored before notes said who wrote them. */
  workspaceNotedPastes?: number
  /** Pastes from outside the workspace into a running program's input (the
   *  terminal), as the workspace noted them ('program-input' meta events),
   *  leaving out those it saw come from its own instructions or the
   *  program's output. Text the program wrote from them into a file is in
   *  the character counts above when it was matched, not in externalPastes;
   *  this counts the pastes themselves. Absent from older summaries. */
  programInputPastes?: number
  /** Pastes from outside the workspace (`paste` events) whose text no edit in
   *  the record carries: the file was outside the record when it was pasted
   *  (too long, say) and the text did not come back as that paste. Their
   *  text may be in the files under another label. Absent from older summaries. */
  unlinkedExternalPastes?: number
  /** Edits whose shape the workspace never records under their label (a
   *  whole program as one key press, say): a fact about the event list, see
   *  src/lib/code/recordChecks.ts. Absent from older summaries. */
  unproducedShapes?: ShapeFacts
  /** Set when matching undo/redo to the edits they reverse, and repeated text
   *  to where it repeats, stopped at this event because the record needed
   *  more work than the analysis allows: later undos and repeats are labelled
   *  by their own cause. Absent when it did not stop. */
  analysisLimitedAt?: number
  /** Runs, not counting those the record says could not start (`runsNotStarted`). */
  runs: number
  /** Runs that ended with an error the program reported (run.end status 'error'). */
  runErrors: number
  /** Runs whose runner stopped working after the program started (status 'crashed').
   *  Absent from summaries stored before it was counted. */
  runCrashes?: number
  /** Runs the code runner never started (status 'not-started': it could not load),
   *  so nothing ran. Not in `runs`. Absent from summaries stored before it existed. */
  runsNotStarted?: number
  /** Result of the last test run, if any. */
  testsPassed: number | null
  testsFailed: number | null
  /** Tests that last test run set out to run (its `run.end` total), null when
   *  it did not say. Absent from summaries stored before runs carried it. */
  testsTotal?: number | null
  /** Whether that run is known to have run every test: true when passed +
   *  failed equals its total (or, without a total, it was not stopped), false
   *  when fewer ran (stopped, time up), null when the record cannot say. A
   *  run that is not complete is never a full pass, whatever its counts. */
  testsComplete?: boolean | null
  /** How that run ended (its `run.end` status). */
  testsStatus?: RunEndEvent['status'] | null
  /** Client-clock times; claims, shown as such. */
  firstTs: number | null
  lastTs: number | null
  activeMs: number
  sittings: number
  /** Times the student left the window (it lost focus or was hidden), until they came back. */
  awayCount: number
  /** False when the event list does not replay cleanly; `problemSeq` says where. */
  replayOk: boolean
  problemSeq: number | null

  /* Added by the server (server/lib/codeAttempts.ts), never by summarize().
   * Absent from summaries stored before they existed. */

  /** Where testsPassed/testsFailed come from: always the student's browser
   *  (its `run.end` event), never a run the server made. */
  testsReportedBy?: 'student-browser'
  /** Set when the last reported test result counted more tests than the
   *  assignment shows students (`visibleTests`, as configured when this
   *  summary was made); testsPassed/testsFailed are then null. */
  testsBeyondVisible?: { passed: number; failed: number; visibleTests: number }
  /** Events received by the server after the attempt's deadline or the
   *  assignment's close, by server receipt time. */
  late?: LateArrivals
  /** What `late` and the test bound were measured against, and when: at
   *  seal for a stored summary, now for a live one. */
  basis?: SummaryBasis
  /** The server's check of each fact the workspace noted about a paste (see
   *  checkNotes): how many held, did not, or could not be ruled out, and
   *  (`unchecked`, absent when 0) how many it did not check because the
   *  record needed more work than NOTE_CHECK_LIMITS allows. Computed at seal only. */
  workspaceNotes?: { held: number; notHeld: number; unknown: number; unchecked?: number }
  /** Each of those checks, as made at seal (the record page shows them; the
   *  roster leaves them out). Absent from summaries stored before they were kept. */
  noteChecks?: NoteCheck[]
  /** Set when not every workspace note was checked at seal. */
  noteChecksLimited?: NoteChecksLimited
}

export type SummaryBasis = {
  /** 'seal' when computed as the attempt was sealed, 'now' for a live summary. */
  asOf: 'seal' | 'now'
  /** Server time it was computed (ISO). */
  at: string
  /** The assignment's close and the attempt's deadline at that time (ISO). */
  lockAt: string | null
  deadlineAt: string | null
  /** Tests students were shown at that time. */
  visibleTests: number
}

export function summarize(starter: FileMap, events: readonly CodeEvent[]): AttemptSummary {
  const b = new SummaryBuilder(starter)
  b.add(events)
  return b.result()
}

/**
 * summarize(), fed in pieces: `add` the events in seq order, as many times as
 * needed, and read `result()` at any point. The server keeps one per attempt
 * in progress, so a roster refresh only reads the events that arrived since.
 */
export class SummaryBuilder {
  private readonly tracker: OriginTracker
  /** Every edit that put outside-pasted text into the files, program writes included (for characters). */
  private readonly externalPasteSeqs: number[] = []
  /** Outside pastes into the files, by paste: the pasteId, or the edit's seq for an edit without
   *  one; the seqs of their edits, and the characters they put in. Program writes are left out. */
  private readonly pasteGroups = new Map<string, { seqs: number[]; chars: number }>()
  private readonly noted = new Set<number>()
  private readonly workspaceNoted = new Set<number>()
  private externalPasteChars = 0
  private largestExternalPaste = 0
  private runs = 0
  private runErrors = 0
  private runCrashes = 0
  private runsNotStarted = 0
  /** Runs begun and not ended yet, so a 'not-started' end takes back only a run it ends. */
  private readonly openRuns = new Set<string>()
  private testsPassed: number | null = null
  private testsFailed: number | null = null
  private testsTotal: number | null = null
  private testsComplete: boolean | null = null
  private testsStatus: RunEndEvent['status'] | null = null
  private programInputPastes = 0
  private readonly externalPasteIds = new Set<string>()
  private readonly editPasteIds = new Set<string>()
  private readonly shapes = new ShapeCounter()
  private activeMs = 0
  private sittings = 0
  private awayCount = 0
  private away = false
  private problemSeq: number | null = null
  private prevTs: number | null = null
  private firstTs: number | null = null
  private count = 0
  /** seq of the last event added, 0 before any. */
  lastSeq = 0

  constructor(starter: FileMap) {
    this.tracker = new OriginTracker(starter)
  }

  add(events: readonly CodeEvent[]): void {
    const tracker = this.tracker
    for (const e of events) {
      if (this.count === 0) {
        this.sittings = 1
        this.firstTs = e.ts
      }
      this.count++
      this.lastSeq = e.seq
      if (this.problemSeq === null && tracker.apply(e) !== null) this.problemSeq = e.seq
      if (this.prevTs !== null) {
        const gap = e.ts - this.prevTs
        if (gap > 0 && gap <= IDLE_GAP_MS) this.activeMs += gap
        if (gap > SITTING_GAP_MS) this.sittings++
      }
      this.prevTs = e.ts
      this.shapes.add(e)
      switch (e.type) {
        case 'paste':
          if (e.origin === 'external' && this.externalPasteIds.size < 100_000) this.externalPasteIds.add(e.pasteId)
          break
        case 'edit':
          if (e.pasteId && this.editPasteIds.size < 100_000) this.editPasteIds.add(e.pasteId)
          if (e.cause.kind === 'paste.external') {
            const chars = e.changes.reduce((n, c) => n + c.t.length, 0)
            this.externalPasteSeqs.push(e.seq)
            this.externalPasteChars += chars
            if (isProgramInputPaste(e.cause)) {
              this.largestExternalPaste = Math.max(this.largestExternalPaste, chars)
            } else {
              const key = e.pasteId !== undefined ? `id:${e.pasteId}` : `seq:${e.seq}`
              const g = this.pasteGroups.get(key) ?? { seqs: [], chars: 0 }
              g.seqs.push(e.seq)
              g.chars += chars
              this.pasteGroups.set(key, g)
              this.largestExternalPaste = Math.max(this.largestExternalPaste, g.chars)
            }
          }
          break
        case 'run':
          this.runs++
          if (this.openRuns.size < 100_000) this.openRuns.add(e.runId)
          break
        case 'run.end': {
          const open = this.openRuns.delete(e.runId)
          if (e.status === 'error') this.runErrors++
          if (e.status === 'crashed') this.runCrashes++
          // Nothing ran: not a run, and no test counts (protocol.ts refuses counts on such an end).
          if (e.status === 'not-started') {
            if (open) { this.runs--; this.runsNotStarted++ }
            break
          }
          if (e.passed !== undefined || e.failed !== undefined) {
            this.testsPassed = e.passed ?? 0
            this.testsFailed = e.failed ?? 0
            const ran = this.testsPassed + this.testsFailed
            // A total smaller than the tests counted is not a count of anything: read as not said.
            this.testsTotal = typeof e.total === 'number' && e.total >= ran ? e.total : null
            this.testsComplete = this.testsTotal !== null ? ran === this.testsTotal : e.status === 'stopped' ? null : true
            this.testsStatus = e.status
          }
          break
        }
        case 'meta':
          // A new page load starts in the window (the closing tab's blur and hide end with it).
          if (e.info.kind === 'session') this.away = false
          if (e.info.kind === 'program-input' && e.info.origin === 'external' && (e.info.via === 'paste' || e.info.via === 'command') && e.info.fact === undefined) this.programInputPastes++
          break
        case 'note':
          if (e.ref === undefined || e.kind === 'skipped') break
          if (noteBy(e) === 'workspace') this.workspaceNoted.add(e.ref)
          else this.noted.add(e.ref)
          break
        case 'attention':
          // Switching tabs fires both a blur and a hide; that is one time away.
          if (e.state === 'blur' || e.state === 'hidden') {
            if (!this.away) this.awayCount++
            this.away = true
          } else this.away = false
          break
      }
    }
  }

  /** True once a note the workspace wrote itself (`by: 'workspace'`) about some event was added. */
  get hasWorkspaceNotes(): boolean {
    return this.workspaceNoted.size > 0
  }

  /** UTF-16 units held in the files now: a rough size, for cache budgets. */
  get weight(): number {
    return this.tracker.chars
  }

  result(): AttemptSummary {
    const tracker = this.tracker
    let origin: OriginTotals | null = null
    let lines = 0
    const pasteSeqs = new Set(this.externalPasteSeqs)
    let externalPasteSurviving = 0
    for (const [path, text] of Object.entries(tracker.files)) {
      for (const r of tracker.runsOf(path)) if (pasteSeqs.has(r.seq)) externalPasteSurviving += r.n
      const totals = totalsFor(text, tracker.runsOf(path))
      origin = origin ? addTotals(origin, totals) : totals
      if (text.length) lines += text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
    }

    return {
      origin: origin ?? totalsFor('', []),
      files: Object.keys(tracker.files).length,
      lines,
      events: this.count,
      externalPastes: this.pasteGroups.size,
      externalPasteChars: this.externalPasteChars,
      largestExternalPaste: this.largestExternalPaste,
      externalPasteSurviving,
      // A paste is noted when a note is about any of its edits.
      notedPastes: [...this.pasteGroups.values()].filter((g) => g.seqs.some((seq) => this.noted.has(seq))).length,
      workspaceNotedPastes: [...this.pasteGroups.values()].filter((g) => !g.seqs.some((seq) => this.noted.has(seq)) && g.seqs.some((seq) => this.workspaceNoted.has(seq))).length,
      runs: this.runs,
      runErrors: this.runErrors,
      runCrashes: this.runCrashes,
      runsNotStarted: this.runsNotStarted,
      testsPassed: this.testsPassed,
      testsFailed: this.testsFailed,
      testsTotal: this.testsTotal,
      testsComplete: this.testsComplete,
      testsStatus: this.testsStatus,
      programInputPastes: this.programInputPastes,
      unlinkedExternalPastes: [...this.externalPasteIds].filter((id) => !this.editPasteIds.has(id)).length,
      unproducedShapes: this.shapes.result(),
      ...(tracker.limitedAt !== null ? { analysisLimitedAt: tracker.limitedAt } : {}),
      firstTs: this.firstTs,
      lastTs: this.prevTs,
      activeMs: this.activeMs,
      sittings: this.sittings,
      awayCount: this.awayCount,
      replayOk: this.problemSeq === null,
      problemSeq: this.problemSeq,
    }
  }
}

/**
 * Events that reached the server after a time limit had passed, by the
 * server's own receipt time (never the event's `ts`, which the student's
 * computer claims). Such events were accepted inside the ingest grace; they
 * may have been written before the limit and delivered late (a closed laptop,
 * a lost connection), or written after it. The record states the fact only.
 */
export type LateArrival = {
  /** The limit compared against (the attempt's deadline, or the assignment's close as it was then). */
  limit: string
  /** Events received after `limit`. */
  events: number
  firstSeq: number
  /** Server time the first of them was received (ISO). */
  firstReceivedAt: string
}
export type LateArrivals = {
  /** Timed attempts: received after the attempt's own deadline. */
  afterDeadline: LateArrival | null
  /** Received after the assignment closed (its lockAt). */
  afterClose: LateArrival | null
}

/**
 * The last test result in a summary, bounded by what the assignment can
 * produce. The counts come from the student's browser (a `run.end` event), so
 * a result that counts more tests than the assignment shows the student is
 * not reported as a result: testsPassed/testsFailed become null and
 * `testsBeyondVisible` says why. Returns a new summary; events are untouched.
 */
export function boundTestClaims(s: AttemptSummary, visibleTests: number): AttemptSummary {
  const out: AttemptSummary = { ...s, testsReportedBy: 'student-browser' }
  if (s.testsPassed === null && s.testsFailed === null) return out
  // A run that set out to run more tests than students are shown is not a run of those tests either.
  const counted = Math.max((s.testsPassed ?? 0) + (s.testsFailed ?? 0), s.testsTotal ?? 0)
  if (counted > visibleTests) {
    out.testsPassed = null
    out.testsFailed = null
    out.testsBeyondVisible = { passed: s.testsPassed ?? 0, failed: s.testsFailed ?? 0, visibleTests }
  }
  return out
}

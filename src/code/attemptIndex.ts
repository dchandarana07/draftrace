/**
 * Everything the coding record pages show, computed in one pass over an
 * attempt's events: where each character came from, the insertions worth a
 * look, runs, notes, sittings, time away, and what the record itself says
 * about its limits. Plus checkpoints, so any moment can be rebuilt quickly.
 *
 * Rules this file keeps:
 *  - Labels are the captured causes, from OriginTracker (src/lib/code/origin.ts;
 *    `FastOriginTracker` in ./fastOrigin is only a re-export of it, so the page
 *    and the server label with one implementation). Nothing is inferred from
 *    size or timing. Size is used only to decide which small editor-made
 *    insertions are left out of a list (the page says so) and to size the
 *    timeline's insertion markers (src/code/ui/Timeline.tsx).
 *  - Headline numbers are summarize() (src/lib/code/summary.ts, re-exported as
 *    summarizeFast), the function the server runs at seal for the roster, so
 *    the roster and the opened record agree by construction (a summary stored
 *    at seal keeps the labelling rules of the code that computed it).
 *  - Client clocks are claims. Gaps are measured on them, but receipt times
 *    from the server are kept next to them and disagreements are counted.
 *
 * DOM-free.
 */
import { addTotals, totalsFor, type OriginKind, type OriginTotals, type Run } from '../lib/code/origin'
import { WORKSPACE_NOTE_PREFIX, nonSpaceChars, noteBy, type CauseKind, type CodeEvent, type EditEvent, type FileCreateEvent, type FileMap, type NoteEvent, type RunEndEvent } from '../lib/code/protocol'
import { sameFiles } from '../lib/code/replay'
import { IDLE_GAP_MS, SITTING_GAP_MS, type AttemptSummary } from '../lib/code/summary'
import { readRunOutput, type RunOutputView } from './runOutput'
import { postOffsets } from './lineModel'
import { FastOriginTracker } from './fastOrigin'
import { summarizeFast } from './fastSummary'

/** A checkpoint every this many events: a seek replays at most this many. */
export const CHECKPOINT_EVERY = 200
/** Completions and editor-command text shorter than this (non-space
 *  characters) are counted but not listed one by one. */
export const LIST_MIN_NONSPACE = 30
/** On the compressed time axis a pause (2-30 min) takes the width of this much working time. */
export const PAUSE_WIDTH_MS = 45_000
/** ... and a break between sittings (over 30 min) this much. */
export const BREAK_WIDTH_MS = 120_000
/** A client clock more than this ahead of the server's receipt time is counted. */
export const CLOCK_AHEAD_MS = 60_000

/** Origins whose new text is listed as an insertion. Typed text, editor
 *  additions while typing and moved text are not. */
const ALWAYS_LISTED: ReadonlySet<OriginKind> = new Set(['paste.external', 'paste.internal', 'drop', 'unknown', 'system'])
const LISTED_IF_LARGE: ReadonlySet<OriginKind> = new Set(['completion', 'tool'])

export type Insertion = {
  /** The (first) event. */
  seq: number
  /** Index into `events` of the first event. */
  idx: number
  /** Index of the last event; position `endIdx + 1` is the moment just after it. */
  endIdx: number
  /** Every event in this row. Consecutive edits with no captured cause (or
   *  written by the workspace) in one file are one row, so 40 untrusted key
   *  presses read as one entry, not 40. Pastes are never grouped. */
  seqs: number[]
  ts: number
  file: string
  cause: CauseKind
  detail?: string
  /** The origin label of the text this event introduced. */
  kind: OriginKind
  /** What was inserted, as recorded: one piece per place it went in (an
   *  edit can change several places; a grouped row can too). */
  pieces: Array<{ line: number; text: string }>
  /** All pieces joined with line breaks, for searching and copying. */
  text: string
  /** Characters this event introduced under its own label (raw UTF-16 units). */
  chars: number
  /** The same, without spaces, tabs and line breaks: the unit every count on the page uses. */
  nonSpace: number
  lines: number
  /** 1-based line where it went in. */
  line: number
  pasteId?: string
  /** The student's notes about it, oldest first (several are allowed). */
  notes: NoteEvent[]
  /** Characters from this event still in the final files. Can exceed
   *  `chars` when the text was later copied inside the workspace, because
   *  copies keep their first origin. */
  surviving: number
  /** `surviving`, without spaces. */
  survivingNonSpace: number
  /** Where those characters are in the final files: 1-based line ranges. */
  whereNow: Array<{ file: string; from: number; to: number }>
}

export type RunInfo = {
  runId: string
  idx: number
  seq: number
  ts: number
  entry: string
  language: string
  tests: boolean
  end: (Pick<RunEndEvent, 'status' | 'ms' | 'errorType' | 'errorLine' | 'errorFile' | 'passed' | 'failed' | 'total'> & { idx: number }) | null
  output: RunOutputView | null
  /** Text that reached the program's input in one piece while it ran (a paste into the
   *  terminal, or several characters at once): what the workspace noted, by event. */
  inputs: ProgramInputNote[]
}

/** A 'program-input' note (ide/src/session/runs.ts). `via`: 'paste' (a paste event into the
 *  terminal), 'command' (the terminal's paste command), 'at-once' (no paste was seen). */
export type ProgramInputNote = { idx: number; chars: number; origin: 'external' | 'internal'; via: 'paste' | 'command' | 'at-once'; fact?: 'instructions' | 'in-output' }

/** "12 min in all", and for stretches that ended with the page reloaded, that their end is not known. */
export function awayWords(away: readonly Away[], knownMs: number, fmt: (ms: number) => string = minutes): string {
  const reloaded = away.filter((a) => a.reloaded)
  if (!reloaded.length) return `${fmt(knownMs)} in all`
  const most = reloaded.reduce((t, a) => t + (a.reloaded?.atMostMs ?? 0) - a.ms, 0)
  const ended = `${reloaded.length === 1 ? (away.length === 1 ? 'it ended' : 'one ended') : `${reloaded.length} ended`} with the page reloaded, so how long ${reloaded.length === 1 ? 'it' : 'they'} lasted is not known exactly`
  return knownMs > 0 ? `at least ${fmt(knownMs)} in all; ${ended} (up to ${fmt(most)} more)` : `${ended} (up to ${fmt(most)})`
}
const minutes = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`)

export type Sitting = { startIdx: number; endIdx: number; startTs: number; endTs: number; activeMs: number; events: number }
export type Pause = { idx: number; ms: number }
/** A stretch with the window not focused or hidden. `endIdx` null: still so
 *  at the last event; `ms` then runs to the last event. `reloaded`: the
 *  workspace page was loaded again while away (`endIdx` is that page load), so
 *  when the student came back is not known exactly: `ms` is only what the
 *  earlier page saw (at least that long), `atMostMs` the time until the new
 *  page loaded. */
export type Away = { startIdx: number; endIdx: number | null; ms: number; reloaded?: { atMostMs: number } }

export type Limits = {
  /** Replaying the events from the starter gives exactly the files the server holds. */
  replayMatchesServer: boolean | null
  replayMatchesSubmission: boolean | null
  replayProblem: { seq: number; reason: string } | null
  /** Places where the client clock went backwards between consecutive events. */
  clockBackwards: number
  /** Events stamped by the client more than a minute after the server received them. */
  clockAhead: number
  /** Longest wait between an event's client time and its receipt (offline queues). */
  longestDelivery: number | null
  receivedFirst: number | null
  receivedLast: number | null
  /** 'meta' notices the capture layer wrote. */
  scriptedInputNotices: Array<{ idx: number; event: string }>
  scriptedInputAtLeast: number
  degraded: Array<{ idx: number; detail: string }>
  integrity: Array<{ idx: number; file: string }>
  settingsChanges: Array<{ idx: number; keys: string }>
  /** Page loads of the workspace, with the browser each reported. */
  sessions: Array<{ idx: number; userAgent: string }>
  /** Characters in the final files with an unknown cause, by the recorded detail. */
  unknownByDetail: Array<{ detail: string | null; nonSpace: number }>
  /** Of the final characters labelled 'system', how many the student's program wrote during a
   *  run (cause detail 'run'); the rest the workspace wrote itself. */
  programWrittenNonSpace: number
  /** Undos and redos the replay could not match within the history it keeps for their file
   *  (origin.ts HISTORY_WALK, HISTORY_MAX): the first one's seq, and how many. Their text is
   *  labelled unknown ("untraced undo"); the match, if any, lay further back. */
  beyondHistory: { first: number; count: number } | null
}

export type FileFinal = { path: string; totals: OriginTotals; lines: number; chars: number }

export type AttemptIndex = {
  starter: FileMap
  events: readonly CodeEvent[]
  /** Number of events applied cleanly; positions past it show the files as they stood there. */
  applied: number
  summary: AttemptSummary
  /** Tests the assignment shows students (IndexOptions.visibleTests); a
   *  reported test count above it is not a result. Infinity when not given. */
  visibleTests: number
  /** Whether `visibleTests` is the count at seal or now (IndexOptions.visibleTestsAsOf). */
  visibleTestsAsOf: 'seal' | 'now'
  /** Final non-space totals over all files, starter included as its own kind. */
  totals: OriginTotals
  files: FileFinal[]
  insertions: Insertion[]
  /** Small completions and editor-command insertions left out of `insertions`. */
  unlisted: { count: number; nonSpace: number }
  runs: RunInfo[]
  notes: NoteEvent[]
  /** Notes whose `ref` matched no insertion (reflections, general notes). */
  looseNotes: NoteEvent[]
  /** Outside pastes with a note from the student other than 'skipped', counted as summarize() does. */
  notedPastes: number
  /** Outside pastes with no note from the student but one the workspace wrote. */
  workspaceNotedPastes: number
  /** Notes without `by` (recorded before notes said who wrote them) whose
   *  text starts the way the workspace's own notes do. They count as the
   *  student's; the record cannot say more. */
  legacyWorkspaceWording: number
  /** Outside pastes: non-space characters pasted, and still in the final files. */
  pastedNonSpace: number
  pastedSurvivingNonSpace: number
  /** Length of the compressed time axis in ms (working time plus fixed widths for pauses and breaks). */
  axisMs: number
  sittings: Sitting[]
  pauses: Pause[]
  away: Away[]
  limits: Limits
  /** The server's check of a workspace note, by the note's seq: held, did not hold, could not
   *  be ruled out (null), or not checked within the server's work limit ('unchecked'). Absent
   *  when the server did not check it (older servers, or past its limit on notes). */
  noteChecks: ReadonlyMap<number, boolean | null | 'unchecked'>
  /** Position on the compressed time axis, 0..1, for each event. */
  x: Float64Array
  /** Per event: which origin its new text has and how many non-space
   *  characters it added; deletions as non-space characters removed. */
  addKind: Array<OriginKind | null>
  addCount: Int32Array
  delCount: Int32Array
  /** Full tracker state every CHECKPOINT_EVERY events (and at 0), for `Seeker`. Never mutate. */
  checkpoints: Array<{ k: number; tracker: FastOriginTracker }>
  final: FastOriginTracker
}

const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 13
/** The record's character count (protocol.ts nonSpaceChars, which the workspace uses too). */
export const nonSpace = nonSpaceChars
export const countLines = (s: string) => (s.length === 0 ? 0 : s.split('\n').length - (s.endsWith('\n') ? 1 : 0))

export type IndexOptions = {
  receivedAt?: readonly number[]
  runOutputs?: ReadonlyArray<{ runId: string; output: unknown }>
  /** The server's replayed copy (`record.files`), to check replay against. */
  serverFiles?: FileMap
  submissionFiles?: FileMap | null
  /** Tests the assignment shows students, to bound reported test counts (see src/code/testClaims.ts). */
  visibleTests?: number
  /** 'seal' when `visibleTests` is the count stored at seal (src/code/testClaims.ts recordTestBound). */
  visibleTestsAsOf?: 'seal' | 'now'
  /** The server's check of each workspace note (record.workspaceNoteChecks). */
  noteChecks?: ReadonlyArray<{ seq: number; held: boolean | null; unchecked?: boolean }>
  /** Set when the server did not check every workspace note (record.workspaceNoteChecksLimited). */
  noteChecksLimited?: unknown
}

export function buildIndex(starter: FileMap, events: readonly CodeEvent[], opts: IndexOptions = {}): AttemptIndex {
  const n = events.length
  const summary = summarizeFast(starter, events)
  const tracker = new FastOriginTracker(starter)
  const checkpoints: AttemptIndex['checkpoints'] = [{ k: 0, tracker: tracker.clone() }]
  const addKind: Array<OriginKind | null> = new Array(n).fill(null)
  const addCount = new Int32Array(n)
  const delCount = new Int32Array(n)
  const candidates: Array<Omit<Insertion, 'notes' | 'surviving' | 'survivingNonSpace' | 'whereNow'>> = []
  /** Where each row's last piece ended, to join text typed in one run. */
  const prevEnd = new WeakMap<object, number>()
  /** Per row: its pieces' countLines summed, and its last piece's line breaks, length and last
   *  character, so a grouped row grows by what is added (not rebuilt from all its pieces). */
  const rowLines = new WeakMap<object, { sum: number; breaks: number; length: number; endsNl: boolean }>()
  const pieceLines = (breaks: number, length: number, endsNl: boolean) => (length === 0 ? 0 : breaks + 1 - (endsNl ? 1 : 0))
  const breaksIn = (s: string) => {
    let n = 0
    for (let k = 0; k < s.length; k++) if (s.charCodeAt(k) === 10) n++
    return n
  }
  let lastFileIdx = -1
  const unlisted = { count: 0, nonSpace: 0 }
  const notes: NoteEvent[] = []
  const runsById = new Map<string, RunInfo>()
  const runs: RunInfo[] = []
  const limits: Limits = {
    replayMatchesServer: null,
    replayMatchesSubmission: null,
    replayProblem: null,
    clockBackwards: 0,
    clockAhead: 0,
    longestDelivery: null,
    receivedFirst: null,
    receivedLast: null,
    scriptedInputNotices: [],
    scriptedInputAtLeast: 0,
    degraded: [],
    integrity: [],
    settingsChanges: [],
    sessions: [],
    unknownByDetail: [],
    programWrittenNonSpace: 0,
    beyondHistory: null,
  }
  /** Unknown-cause insertions by seq, to group final unknown text by detail. */
  const unknownDetail = new Map<number, string | null>()
  /** seqs of events whose text the student's program wrote (system, detail 'run'). */
  const programSeqs = new Set<number>()
  let applied = 0
  let focused = true
  let visible = true
  const away: Away[] = []
  /** Ends the open stretch away, if any, at event `last` (a page load's last event). One that
   *  took no time is the window closing itself, and is not a time away. */
  const endAway = (last: number) => {
    const a = away[away.length - 1]
    if (!a || a.endIdx !== null || last < a.startIdx) return
    a.endIdx = last
    a.ms = Math.max(0, events[last].ts - events[a.startIdx].ts)
    if (a.ms < 1_000) away.pop()
  }

  for (let i = 0; i < n; i++) {
    const e = events[i]
    if (limits.replayProblem === null) {
      const reason = tracker.apply(e)
      if (reason) limits.replayProblem = { seq: e.seq, reason }
      else {
        applied++
        if (e.type === 'edit' || e.type === 'file.create') account(e, i)
        if (e.type === 'edit' || e.type === 'file.create' || e.type === 'file.delete' || e.type === 'file.rename') lastFileIdx = i
      }
    }
    if (applied === i + 1 && (i + 1) % CHECKPOINT_EVERY === 0) checkpoints.push({ k: i + 1, tracker: tracker.clone() })

    switch (e.type) {
      case 'note':
        notes.push(e)
        break
      case 'run': {
        const r: RunInfo = { runId: e.runId, idx: i, seq: e.seq, ts: e.ts, entry: e.entry, language: e.language, tests: e.tests === true, end: null, output: null, inputs: [] }
        runsById.set(e.runId, r)
        runs.push(r)
        break
      }
      case 'run.end': {
        const r = runsById.get(e.runId)
        if (r && !r.end) {
          r.end = { idx: i, status: e.status, ms: e.ms, errorType: e.errorType, errorLine: e.errorLine, errorFile: e.errorFile, passed: e.passed, failed: e.failed, total: e.total }
        }
        break
      }
      case 'attention': {
        const wasAway = !focused || !visible
        if (e.state === 'blur') focused = false
        else if (e.state === 'focus') focused = true
        else if (e.state === 'hidden') visible = false
        else visible = true
        const isAway = !focused || !visible
        if (!wasAway && isAway) away.push({ startIdx: i, endIdx: null, ms: 0 })
        else if (wasAway && !isAway) {
          const a = away[away.length - 1]
          if (a && a.endIdx === null) {
            a.endIdx = i
            a.ms = Math.max(0, e.ts - events[a.startIdx].ts)
          }
        }
        break
      }
      case 'meta': {
        const kind = e.info.kind
        if (kind === 'session') {
          // A new page load while a stretch away is open. The record cannot tell a tab closed
          // where the student was (closing reports blur and hidden) from one left in the
          // background and loaded again later (reloaded, or discarded by the browser and
          // restored). So: a new load within a couple of minutes is a reload, not time away;
          // one after a break between sittings ends the stretch where the earlier page ended
          // (time with the workspace closed is not time away); in between, the stretch is
          // kept and says the page was reloaded and its end is not known exactly. A new page
          // starts focused and visible; capture reports it when it does not.
          const a = away[away.length - 1]
          const gap = a && a.endIdx === null && i > 0 ? e.ts - events[a.startIdx].ts : 0
          if (a && a.endIdx === null && i > 0 && gap > IDLE_GAP_MS && gap <= SITTING_GAP_MS) {
            a.endIdx = i
            a.ms = Math.max(0, events[i - 1].ts - events[a.startIdx].ts)
            a.reloaded = { atMostMs: Math.max(a.ms, gap) }
          } else endAway(i - 1)
          focused = true
          visible = true
        }
        if (kind === 'program-input') {
          const r = runsById.get(String(e.info.runId ?? ''))
          const via = e.info.via === 'paste' || e.info.via === 'command' ? e.info.via : 'at-once'
          const fact = e.info.fact === 'instructions' || e.info.fact === 'in-output' ? e.info.fact : undefined
          if (r) r.inputs.push({ idx: i, chars: typeof e.info.chars === 'number' ? e.info.chars : 0, origin: e.info.origin === 'internal' ? 'internal' : 'external', via, ...(fact ? { fact } : {}) })
        }
        if (kind === 'scripted-input') {
          // Each notice counts the untrusted events since the previous one
          // (including that one's own); the latest is counted by the next.
          if (limits.scriptedInputNotices.length === 0) limits.scriptedInputAtLeast = 1
          limits.scriptedInputNotices.push({ idx: i, event: String(e.info.event ?? '') })
          if (typeof e.info.earlier === 'number') limits.scriptedInputAtLeast += e.info.earlier
        } else if (kind === 'capture-degraded') limits.degraded.push({ idx: i, detail: String(e.info.detail ?? '') })
        else if (kind === 'capture-integrity') limits.integrity.push({ idx: i, file: String(e.info.file ?? '') })
        else if (kind === 'settings') limits.settingsChanges.push({ idx: i, keys: String(e.info.keys ?? '') })
        else if (kind === 'session') limits.sessions.push({ idx: i, userAgent: String(e.info.userAgent ?? '') })
        break
      }
    }
  }

  /** Records what one applied file-changing event added, and whether it is listed. */
  function account(e: EditEvent | FileCreateEvent, i: number): void {
    const file = e.file
    const cause = e.cause.kind
    if (e.type === 'edit') {
      let removed = 0
      for (const c of e.changes) removed += nonSpace(c.r)
      delCount[i] = removed
    }
    // Typed text never inherits: its own text is exactly what it inserted.
    if (cause === 'type' || cause === 'type.ime' || cause === 'auto') {
      addKind[i] = cause === 'auto' ? 'auto' : 'typed'
      addCount[i] = e.type === 'edit' ? e.changes.reduce((s, c) => s + nonSpace(c.t), 0) : nonSpace(e.content)
      return
    }
    if (cause === 'delete' || cause === 'cut') return
    const own = tracker.lastOwn
    if (!own) return
    // The line is read from the tracker's pieces: it costs the pieces before the offset, not the file.
    const pieces: Array<{ o: number; line: number; text: string }> =
      e.type === 'edit'
        ? (() => {
            const post = postOffsets(e.changes)
            return own.changes.map((k) => ({ o: post[k], line: tracker.lineAt(file, post[k]), text: e.changes[k].t }))
          })()
        : [{ o: 0, line: 1, text: e.content }]
    const ownText = pieces.map((p) => p.text).join('')
    const ownNonSpace = nonSpace(ownText)
    addKind[i] = own.kind
    addCount[i] = ownNonSpace
    // An undo or redo whose text could not be traced is labelled unknown, but
    // its cause was captured; say which.
    const detail = own.kind === 'unknown' && (cause === 'undo' || cause === 'redo') ? `untraced ${cause}` : own.kind === 'unknown' && cause === 'paste.internal' ? 'untraced paste' : e.cause.detail
    if (own.kind === 'unknown') unknownDetail.set(e.seq, detail ?? null)
    if (own.kind === 'system' && cause === 'system' && e.cause.detail === 'run') programSeqs.add(e.seq)
    const listed = ALWAYS_LISTED.has(own.kind) || (LISTED_IF_LARGE.has(own.kind) && ownNonSpace >= LIST_MIN_NONSPACE)
    if (!listed) {
      if (LISTED_IF_LARGE.has(own.kind)) {
        unlisted.count++
        unlisted.nonSpace += ownNonSpace
      }
      return
    }
    // A workspace write that only touched whitespace is not worth a row.
    if (own.kind === 'system' && ownNonSpace === 0) return
    const prev = candidates[candidates.length - 1]
    if (
      prev && (own.kind === 'unknown' || own.kind === 'system') && prev.kind === own.kind && prev.file === file &&
      prev.detail === detail && prev.endIdx === lastFileIdx && e.ts - events[prev.endIdx].ts <= 10_000
    ) {
      prev.endIdx = i
      prev.seqs.push(e.seq)
      // prev.text stays all pieces joined with line breaks, and prev.lines their lines (at least 1),
      // kept up as pieces are added: a row of many events costs what each adds.
      const st = rowLines.get(prev) as { sum: number; breaks: number; length: number; endsNl: boolean }
      for (const p of pieces) {
        const last = prev.pieces[prev.pieces.length - 1]
        const b = breaksIn(p.text)
        const endsNl = p.text.length > 0 && p.text.charCodeAt(p.text.length - 1) === 10
        // Text that continues where the previous piece ended reads as one block.
        if (last && prevEnd.get(prev) === p.o) {
          last.text += p.text
          prev.text += p.text
          st.sum -= pieceLines(st.breaks, st.length, st.endsNl)
          st.breaks += b
          st.length += p.text.length
          if (p.text.length > 0) st.endsNl = endsNl
          st.sum += pieceLines(st.breaks, st.length, st.endsNl)
        } else {
          prev.text += prev.pieces.length ? `\n${p.text}` : p.text
          prev.pieces.push({ line: p.line, text: p.text })
          st.breaks = b
          st.length = p.text.length
          st.endsNl = endsNl
          st.sum += pieceLines(b, p.text.length, endsNl)
        }
        prevEnd.set(prev, p.o + p.text.length)
      }
      prev.chars += own.raw
      prev.nonSpace += ownNonSpace
      prev.lines = Math.max(1, st.sum)
      return
    }
    const row = {
      seq: e.seq,
      idx: i,
      endIdx: i,
      seqs: [e.seq],
      ts: e.ts,
      file,
      cause,
      detail,
      kind: own.kind,
      pieces: pieces.map((p) => ({ line: p.line, text: p.text })),
      text: pieces.map((p) => p.text).join('\n'),
      chars: own.raw,
      nonSpace: ownNonSpace,
      lines: Math.max(1, pieces.reduce((n, p) => n + countLines(p.text), 0)),
      line: pieces[0]?.line ?? 1,
      pasteId: e.type === 'edit' ? e.pasteId : undefined,
    }
    candidates.push(row)
    const lastText = row.pieces.length ? row.pieces[row.pieces.length - 1].text : ''
    rowLines.set(row, {
      sum: row.pieces.reduce((n, p) => n + countLines(p.text), 0),
      breaks: breaksIn(lastText),
      length: lastText.length,
      endsNl: lastText.length > 0 && lastText.charCodeAt(lastText.length - 1) === 10,
    })
    const lastPiece = pieces[pieces.length - 1]
    if (lastPiece) prevEnd.set(row, lastPiece.o + lastPiece.text.length)
  }

  // Final state: totals per file, surviving characters per event, and where
  // each listed insertion's characters are now.
  /** seq of every listed event → index of its row in `candidates`. */
  const rowOf = new Map<number, number>()
  candidates.forEach((c, k) => c.seqs.forEach((q) => rowOf.set(q, k)))
  const surviving = new Map<number, number>()
  const survivingNs = new Map<number, number>()
  /** Keyed by row index. */
  const whereNow = new Map<number, Array<{ file: string; from: number; to: number }>>()
  const unknownNow = new Map<string | null, number>()
  const files: FileFinal[] = []
  let totals: OriginTotals | null = null
  for (const path of Object.keys(tracker.files).sort()) {
    const text = tracker.files[path]
    const fileRuns = tracker.runsOf(path)
    const t = totalsFor(text, fileRuns)
    totals = totals ? addTotals(totals, t) : t
    files.push({ path, totals: t, lines: countLines(text), chars: text.length })
    let pos = 0
    let line = 1
    for (const r of fileRuns) {
      surviving.set(r.seq, (surviving.get(r.seq) ?? 0) + r.n)
      const startLine = line
      let ns = 0
      for (let j = pos; j < pos + r.n; j++) {
        const c = text.charCodeAt(j)
        if (c === 10) line++
        if (!isSpace(c)) ns++
      }
      if (ns > 0) survivingNs.set(r.seq, (survivingNs.get(r.seq) ?? 0) + ns)
      if (r.kind === 'system' && programSeqs.has(r.seq)) limits.programWrittenNonSpace += ns
      if (r.kind === 'unknown' && ns > 0) {
        const d = unknownDetail.get(r.seq) ?? null
        unknownNow.set(d, (unknownNow.get(d) ?? 0) + ns)
      }
      const row = rowOf.get(r.seq)
      if (row !== undefined && ns > 0) {
        // A run that ends right after a line break does not reach the next line.
        const endLine = text.charCodeAt(pos + r.n - 1) === 10 ? line - 1 : line
        const list = whereNow.get(row) ?? []
        const last = list[list.length - 1]
        if (last && last.file === path && startLine <= last.to + 1) last.to = Math.max(last.to, endLine)
        else list.push({ file: path, from: startLine, to: Math.max(startLine, endLine) })
        whereNow.set(row, list)
      }
      pos += r.n
    }
  }
  limits.unknownByDetail = [...unknownNow.entries()]
    .map(([detail, ns]) => ({ detail, nonSpace: ns }))
    .sort((a, b) => b.nonSpace - a.nonSpace)

  // Notes: `ref` is the seq of the edit the note is about, as summarize()
  // reads it. (A note pointing at the 'paste' event is kept as a loose note
  // that names the event; see the report's open question on this contract.)
  /** Keyed by row index. */
  const notesFor = new Map<number, NoteEvent[]>()
  const looseNotes: NoteEvent[] = []
  for (const note of notes) {
    const target = note.ref !== undefined ? rowOf.get(note.ref) : undefined
    if (target === undefined) looseNotes.push(note)
    else notesFor.set(target, [...(notesFor.get(target) ?? []), note])
  }
  // One paste can reach the files in several edits (one paste into the Replace box, used by several
  // replaces); it is one paste, counted and noted once (summarize), so each of its rows shows its notes.
  const rowsOfPaste = new Map<string, number[]>()
  candidates.forEach((c, k) => { if (c.pasteId) rowsOfPaste.set(c.pasteId, [...(rowsOfPaste.get(c.pasteId) ?? []), k]) })
  for (const rows of rowsOfPaste.values()) {
    if (rows.length < 2) continue
    const all = rows.flatMap((k) => notesFor.get(k) ?? []).sort((a, b) => a.seq - b.seq)
    if (all.length) for (const k of rows) notesFor.set(k, all)
  }

  const insertions: Insertion[] = candidates.map((c, k) => ({
    ...c,
    notes: notesFor.get(k) ?? [],
    surviving: c.seqs.reduce((sum, q) => sum + (surviving.get(q) ?? 0), 0),
    survivingNonSpace: c.seqs.reduce((sum, q) => sum + (survivingNs.get(q) ?? 0), 0),
    whereNow: whereNow.get(k) ?? [],
  }))

  // Run outputs, by runId.
  const outputs = new Map<string, unknown>()
  for (const o of opts.runOutputs ?? []) outputs.set(o.runId, o.output)
  for (const r of runs) r.output = readRunOutput(outputs.get(r.runId))

  // Time: sittings, pauses, the compressed axis and clock checks.
  const sittings: Sitting[] = []
  const pauses: Pause[] = []
  const x = new Float64Array(n)
  let acc = 0
  let cur: Sitting | null = null
  for (let i = 0; i < n; i++) {
    const ts = events[i].ts
    if (i === 0 || !cur) {
      cur = { startIdx: 0, endIdx: 0, startTs: ts, endTs: ts, activeMs: 0, events: 1 }
      sittings.push(cur)
    } else {
      const gap = ts - events[i - 1].ts
      if (gap < 0) limits.clockBackwards++
      if (gap > SITTING_GAP_MS) {
        acc += BREAK_WIDTH_MS
        cur = { startIdx: i, endIdx: i, startTs: ts, endTs: ts, activeMs: 0, events: 1 }
        sittings.push(cur)
      } else {
        if (gap > IDLE_GAP_MS) {
          acc += PAUSE_WIDTH_MS
          pauses.push({ idx: i, ms: gap })
        } else if (gap > 0) {
          acc += gap
          cur.activeMs += gap
        }
        cur.endIdx = i
        cur.endTs = Math.max(cur.endTs, ts)
        cur.events++
      }
    }
    x[i] = acc
  }
  if (acc > 0) for (let i = 0; i < n; i++) x[i] /= acc
  else for (let i = 0; i < n; i++) x[i] = n > 1 ? i / (n - 1) : 0

  const recv = opts.receivedAt
  if (recv && recv.length === n && n > 0) {
    limits.receivedFirst = recv[0]
    limits.receivedLast = recv[n - 1]
    let longest = 0
    for (let i = 0; i < n; i++) {
      const d = recv[i] - events[i].ts
      if (-d > CLOCK_AHEAD_MS) limits.clockAhead++
      if (d > longest) longest = d
    }
    limits.longestDelivery = longest
  }

  // A stretch away that never ended runs to the last event (endIdx stays null: still away there).
  // One that took no time is the window closing at the end, not a time away.
  const open = away[away.length - 1]
  if (open && open.endIdx === null && n > 0) {
    open.ms = Math.max(0, events[n - 1].ts - events[open.startIdx].ts)
    if (open.ms < 1_000) away.pop()
  }

  const pasteRows = insertions.filter((r) => r.kind === 'paste.external')
  const pastedNonSpace = events.reduce(
    (sum, e) => sum + (e.type === 'edit' && e.cause.kind === 'paste.external' ? e.changes.reduce((t, c) => t + nonSpace(c.t), 0) : 0),
    0,
  )

  limits.beyondHistory = tracker.beyondHistory
  if (opts.serverFiles) limits.replayMatchesServer = limits.replayProblem === null && sameFiles(tracker.files, opts.serverFiles)
  if (opts.submissionFiles) limits.replayMatchesSubmission = limits.replayProblem === null && sameFiles(tracker.files, opts.submissionFiles)

  return {
    starter,
    events,
    applied,
    summary,
    visibleTests: opts.visibleTests ?? Number.POSITIVE_INFINITY,
    visibleTestsAsOf: opts.visibleTestsAsOf ?? 'now',
    totals: totals ?? totalsFor('', []),
    files,
    insertions,
    unlisted,
    notedPastes: summary.notedPastes,
    workspaceNotedPastes: summary.workspaceNotedPastes ?? 0,
    legacyWorkspaceWording: notes.filter((x) => x.by === undefined && (x.text ?? '').startsWith(WORKSPACE_NOTE_PREFIX)).length,
    pastedNonSpace,
    pastedSurvivingNonSpace: pasteRows.reduce((t, r) => t + r.survivingNonSpace, 0),
    axisMs: acc,
    runs,
    notes,
    looseNotes,
    noteChecks: noteCheckMap(notes, opts),
    sittings,
    pauses,
    away,
    limits,
    x,
    addKind,
    addCount,
    delCount,
    checkpoints,
    final: tracker,
  }
}

/** The server's checks by note seq. When the server says it did not check every note, a workspace
 *  note it gave no answer for (past its limit on notes) is 'unchecked', never silent. */
function noteCheckMap(notes: readonly NoteEvent[], opts: IndexOptions): Map<number, boolean | null | 'unchecked'> {
  const m = new Map<number, boolean | null | 'unchecked'>((opts.noteChecks ?? []).map((c) => [c.seq, c.unchecked ? 'unchecked' as const : c.held]))
  if (opts.noteChecksLimited) for (const n of notes) if (noteBy(n) === 'workspace' && n.fact && n.ref !== undefined && !m.has(n.seq)) m.set(n.seq, 'unchecked')
  return m
}

/** The files and their origins at one moment. `position` is the number of
 *  events applied: 0 is the starter, `events.length` the end. */
export type Snapshot = {
  position: number
  files: FileMap
  runs: ReadonlyMap<string, readonly Run[]>
}

/** Rebuilds any moment from the nearest checkpoint, and walks forward from
 *  the last answer when it can, so scrubbing and playing stay cheap. */
export class Seeker {
  private cursor: FastOriginTracker | null = null
  private cursorPos = -1

  constructor(private readonly index: AttemptIndex) {}

  at(position: number): Snapshot {
    const { index } = this
    const p = Math.max(0, Math.min(Math.round(position), index.applied))
    if (!(this.cursor && this.cursorPos <= p && p - this.cursorPos <= CHECKPOINT_EVERY)) {
      let cp = index.checkpoints[0]
      for (const c of index.checkpoints) {
        if (c.k <= p) cp = c
        else break
      }
      this.cursor = cp.tracker.clone()
      this.cursorPos = cp.k
    }
    const t = this.cursor
    while (this.cursorPos < p) {
      t.apply(index.events[this.cursorPos])
      this.cursorPos++
    }
    const runs = new Map<string, readonly Run[]>()
    // Copies: the cursor's arrays change in place on the next forward seek.
    for (const path of Object.keys(t.files)) runs.set(path, t.runsOf(path).slice())
    return { position: p, files: { ...t.files }, runs }
  }
}

/** Nearest position for a point on the compressed time axis. */
export function positionAtX(index: AttemptIndex, x: number): number {
  const xs = index.x
  const n = xs.length
  if (n === 0) return 0
  if (x <= xs[0]) return x <= 0 ? 0 : 1
  let lo = 0
  let hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (xs[mid] <= x) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

/** x of a position: 0 for the starter, otherwise the x of the last applied event. */
export const xOfPosition = (index: AttemptIndex, position: number): number =>
  position <= 0 ? 0 : index.x[Math.min(position, index.x.length) - 1] ?? 0

/** Runs that are in `index.runs` and finished by `position`. */
export function runsBefore(index: AttemptIndex, position: number): RunInfo[] {
  return index.runs.filter((r) => r.idx < position)
}

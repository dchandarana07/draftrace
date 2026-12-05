/**
 * Checks the server makes of a record against what it knows itself. Each
 * result is a fact about the record ("this event has a shape the workspace
 * does not produce", "this text does not occur in the instructions"); none
 * relabels or refuses anything, and none is a judgement about the student.
 *
 * DOM-free: the server uses it for the record and the roster summary.
 */
import { LIMITS, changesFiles, noteBy, storedPath, type Change, type CodeEvent, type EditEvent, type FileMap, type WorkspaceFact } from './protocol'
import { indexOfText, searchCost } from './replay'

/* ─────────────── edit shapes the workspace does not produce ─────────────── */

type Segmenter = { segment(s: string): Iterable<unknown> }
const SegmenterCtor = typeof Intl !== 'undefined'
  ? (Intl as unknown as { Segmenter?: new (locale: undefined, o: { granularity: 'grapheme' }) => Segmenter }).Segmenter
  : undefined
const segmenter = SegmenterCtor ? new SegmenterCtor(undefined, { granularity: 'grapheme' }) : null

/** User-perceived characters in `s`, up to `cap`. */
function graphemes(s: string, cap = 3): number {
  let n = 0
  if (segmenter) {
    for (const _ of segmenter.segment(s)) if (++n >= cap) return n
    return n
  }
  for (const _ of s) if (++n >= cap) return n
  return n
}

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u
/** Longest text one honest key press puts in (Enter on a deeply indented line, say). */
const KEY_TEXT_MAX = 512

/**
 * Why one change of an edit has a shape the workspace (src/lib/code/fromCapture.ts,
 * ide/src/capture) never records under its cause, or null when it could have.
 *
 *  - type: a key press puts in one character, or a line break with the
 *    indentation (and a comment's leading "*" or "//") the editor adds, or an
 *    opening bracket or quote with its closing one: at most one character
 *    besides spaces, or a few punctuation marks. Text an input method
 *    committed (an older workspace labelled it type) carries `raw.composition`.
 *  - type.ime: what an input method composes stays on one line.
 *  - auto: the editor adds closing brackets and quotes, and indentation.
 *
 * Other causes have no fixed shape and are not checked.
 */
export function changeShapeProblem(cause: EditEvent['cause']['kind'], t: string, raw?: unknown): string | null {
  if (t === '') return null
  switch (cause) {
    case 'type': {
      if (t.length > KEY_TEXT_MAX) return 'more text than one key press enters'
      const core = t.length === 1 ? t : t.replace(/\s+/g, '')
      if (core.length <= 1 || (core.length <= 4 && !LETTER_OR_DIGIT.test(core)) || graphemes(core) <= 1) return null
      if (raw && typeof raw === 'object' && (raw as { composition?: unknown }).composition) return null
      return 'several characters from one key press'
    }
    case 'type.ime':
      return /[\r\n]/.test(t) || t.length > 1_000 ? 'input-method text across lines' : null
    case 'auto': {
      const core = t.replace(/\s+/g, '')
      return core.length === 0 || (core.length <= 4 && !LETTER_OR_DIGIT.test(core)) ? null : 'more than the editor adds around a key press'
    }
    default:
      return null
  }
}

/** Why `e` has a shape the workspace does not produce, or null. */
export function eventShapeProblem(e: CodeEvent): string | null {
  if (e.type !== 'edit') return null
  for (const c of e.changes) {
    const p = changeShapeProblem(e.cause.kind, c.t, e.raw)
    if (p) return p
  }
  return null
}

/** Events with a shape the workspace does not produce: how many, the first, and the first few seqs. */
export type ShapeFacts = { events: number; firstSeq: number | null; seqs: number[] }

/** Collects eventShapeProblem over events fed in seq order. */
export class ShapeCounter {
  events = 0
  firstSeq: number | null = null
  readonly seqs: number[] = []
  add(e: CodeEvent): void {
    if (!eventShapeProblem(e)) return
    this.events++
    this.firstSeq ??= e.seq
    if (this.seqs.length < 50) this.seqs.push(e.seq)
  }
  result(): ShapeFacts {
    return { events: this.events, firstSeq: this.firstSeq, seqs: [...this.seqs] }
  }
}

/* ─────────────── what the workspace noted about a paste, checked ─────────────── */

/**
 * One workspace note (`by: 'workspace'`) with the server's own check of its
 * fact. `held` is:
 *  - true when the server finds it so: the pasted text occurs in the
 *    assignment's title, instructions or visible tests (spacing ignored;
 *    `instructions`), was in the files just before the paste (`in-files`), or
 *    occurs in the stored output of a run before the paste (`in-output`);
 *  - false only when the server can rule it out: the note points at no pasted
 *    text (no such edit, nothing pasted, or an event after the note), or the
 *    text was not in the files before the paste (`in-files`, on a record that
 *    replays cleanly);
 *  - null when it did not find it but cannot rule it out. The instructions
 *    dialog shows more than the server holds (headings, help text, labels,
 *    instructions since edited), and the terminal more than the stored output
 *    (test lines, echoed input, output past what was kept), so for those two
 *    facts "not found" is never "did not hold".
 * `unchecked` is set (with `held` null) when the server did not check the fact
 * because the record needed more work than NOTE_CHECK_LIMITS allows.
 */
export type NoteCheck = { seq: number; ref: number; fact: WorkspaceFact; held: boolean | null; unchecked?: true }

export type NoteCheckContext = {
  /** Title, instructions and the visible tests, as students are shown them. */
  reference: string
  /** Stored output text per run, and whether it is the whole output. */
  outputs?: ReadonlyMap<string, { text: string; complete: boolean }>
}

/**
 * What one record's note checks may cost. A workspace writes at most one note
 * per paste, so an honest record stays far below each; a record a browser
 * crafted (thousands of notes, each pointing at a long paste, after a long
 * history) could otherwise hold the server's one thread for minutes. Counted
 * in notes and characters, not time, so every check of a record gives the
 * same answer.
 *  - notes: workspace notes checked; later ones get no check at all.
 *  - replay: characters copied while replaying the files for 'in-files'.
 *  - search: characters read while looking for pasted text.
 */
export const NOTE_CHECK_LIMITS = { notes: 5_000, replay: 500_000_000, search: 100_000_000 }

/**
 * Work, in the same units as the limits (characters read or copied, plus a
 * little per event looked at), after which noteCheckSteps offers to pause.
 * The limits bound the whole check; this bounds what runs without a pause,
 * so a server can let other requests in between (lib/codeAttempts.ts). An
 * honest long record needs hundreds of millions of units (300,000 edits to a
 * 190,000-character file: about 315 million), far more than one stretch of
 * the server's thread should take, so it is the pauses, not lower limits,
 * that keep the thread free. One step can still exceed it by the cost of
 * one event or one file read, each bounded by the protocol's LIMITS.
 */
export const NOTE_CHECK_SLICE = 250_000
/** Units charged for looking at one event, on top of what it costs to apply. */
const EVENT_WORK = 16

/** Counts a check's work and where it paused: for a server deciding when to yield, and for tests. */
export class NoteCheckMeter {
  /** Units since the last pause. */
  since = 0
  /** Units in all. */
  total = 0
  /** Pauses offered. */
  pauses = 0
  /** Most units between two pauses (or before the first, or after the last). */
  maxStretch = 0
  constructor(readonly slice = NOTE_CHECK_SLICE) {}
  add(n: number): void {
    this.since += n
    this.total += n
  }
  get due(): boolean {
    return this.since >= this.slice
  }
  pause(): void {
    if (this.since > this.maxStretch) this.maxStretch = this.since
    this.since = 0
    this.pauses++
  }
  /** Closes the last stretch. */
  end(): void {
    if (this.since > this.maxStretch) this.maxStretch = this.since
  }
}

/** Set when not every workspace note was checked: how many there are, how many were checked, and the first one that was not. */
export type NoteChecksLimited = { notes: number; checked: number; firstUncheckedSeq: number }

export type NoteCheckResult = { checks: NoteCheck[]; limited: NoteChecksLimited | null }

const squash = (s: string) => s.replace(/\s+/g, ' ').trim()

/** Characters per piece of a file in ChunkedFiles. */
const CHUNK = 1024

/**
 * Files held as pieces of at most CHUNK characters, for replaying a long
 * record: an edit costs the pieces it touches, not the whole file, so a
 * replay is linear in what the events change. Applies events exactly as
 * replay.ts applyEvent does (the same refusals), and charges every character
 * it reads or copies to `budget.left`; returns 'out' (having changed nothing)
 * when an event would cost more than is left.
 */
class ChunkedFiles {
  private readonly files = new Map<string, string[]>()

  constructor(start: FileMap) {
    for (const k of Object.keys(start)) this.files.set(k, split(start[k]))
  }

  /**
   * Whether `t` occurs in any file, or undefined when reading them all costs
   * more than is left. Charged in full first, as before; a pause is offered
   * after each file read.
   */
  *includes(t: string, budget: { left: number }, meter: NoteCheckMeter): Generator<void, boolean | undefined, void> {
    let cost = 0
    let pieces = 0
    for (const file of this.files.values()) {
      let size = 0
      for (const p of file) size += p.length
      pieces += file.length
      cost += size + searchCost(size, t.length)
    }
    meter.add(pieces)
    if (cost > budget.left) return undefined
    budget.left -= cost
    for (const file of this.files.values()) {
      const text = file.join('')
      meter.add(text.length + searchCost(text.length, t.length))
      if (indexOfText(text, t) !== -1) return true
      if (meter.due) {
        meter.pause()
        yield
      }
    }
    return false
  }

  apply(e: CodeEvent, budget: { left: number }): string | 'out' | null {
    if (!changesFiles(e)) return null
    switch (e.type) {
      case 'edit': {
        const pieces = this.files.get(e.file)
        if (!pieces) return 'edit to a file that does not exist'
        return editPieces(pieces, e.changes, budget)
      }
      case 'file.create':
        if (this.files.has(e.file)) return 'file already exists'
        if (this.files.size >= LIMITS.files) return 'too many files'
        if (e.content.length > budget.left) return 'out'
        budget.left -= e.content.length
        this.files.set(e.file, split(e.content))
        return null
      case 'file.delete': {
        const pieces = this.files.get(e.file)
        if (!pieces) return 'delete of a file that does not exist'
        if (e.content.length > budget.left) return 'out'
        budget.left -= e.content.length
        if (pieces.join('') !== e.content) return 'deleted content does not match file'
        this.files.delete(e.file)
        return null
      }
      case 'file.rename': {
        const pieces = this.files.get(e.file)
        if (!pieces) return 'rename of a file that does not exist'
        if (this.files.has(e.to) || !storedPath(e.to)) return 'rename target unavailable'
        this.files.set(e.to, pieces)
        this.files.delete(e.file)
        return null
      }
    }
  }
}

function split(text: string): string[] {
  if (text.length <= CHUNK) return [text]
  // Even pieces: typing into a full piece makes two of about half, not a full one and a sliver,
  // so honest typing does not break a file into thousands of tiny pieces.
  const count = Math.ceil(text.length / CHUNK)
  const size = Math.ceil(text.length / count)
  const out: string[] = []
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
  return out
}

/** applyChanges (replay.ts) on a file held in pieces, in place. */
function editPieces(pieces: string[], changes: readonly Change[], budget: { left: number }): string | 'out' | null {
  let length = 0
  for (const p of pieces) length += p.length
  // Highest offset first, so earlier offsets stay valid; stable for equal offsets.
  const order = changes.map((c, i) => ({ c, i })).sort((a, b) => b.c.o - a.c.o || b.i - a.i)
  // Check everything first, so a refused edit changes nothing.
  let floor = Infinity
  let cost = (order.length > 1 ? 2 * pieces.length : 0) + Math.ceil(pieces.length / 8) * order.length
  let grown = length
  for (const { c } of order) {
    const end = c.o + c.r.length
    if (end > length) return 'range past end of file'
    if (end > floor) return 'overlapping ranges'
    floor = c.o
    cost += c.r.length + c.t.length + CHUNK
    grown += c.t.length - c.r.length
  }
  if (cost > budget.left) return 'out'
  budget.left -= cost
  if (grown > LIMITS.fileChars) return 'file too large'
  // One change (nearly every edit) is applied in place once its removed text is checked;
  // several are applied to a copy, so a mismatch in any of them changes nothing.
  const work = order.length === 1 ? pieces : pieces.slice()
  for (const { c } of order) {
    const end = c.o + c.r.length
    // The pieces that hold [o, end), and where the first starts.
    let at = 0
    let first = 0
    while (first < work.length - 1 && at + work[first].length <= c.o) {
      at += work[first].length
      first++
    }
    let last = first
    let stop = at + work[first].length
    while (last < work.length - 1 && stop < end) {
      last++
      stop += work[last].length
    }
    let region = first === last ? work[first] : work.slice(first, last + 1).join('')
    if (region.slice(c.o - at, end - at) !== c.r) return 'removed text does not match file'
    region = region.slice(0, c.o - at) + c.t + region.slice(end - at)
    // A small piece takes in the next one, so pieces do not keep getting smaller.
    let upTo = last
    if (region.length < CHUNK / 2 && upTo < work.length - 1) {
      upTo++
      region += work[upTo]
    }
    if (region.length <= CHUNK && upTo === first) work[first] = region
    else work.splice(first, upTo - first + 1, ...split(region))
  }
  if (work !== pieces) {
    pieces.length = 0
    for (const p of work) pieces.push(p)
  }
  return null
}

type WorkspaceNote = Extract<CodeEvent, { type: 'note' }> & { fact: WorkspaceFact; ref: number }

/**
 * The server's check of every workspace note in `events`, within `limits`.
 * Linear in the events: one pass to find the notes, the edits they point at
 * and the runs; each distinct pasted text is searched for once; one replay
 * (only as far as the last 'in-files' note needs). A check the limits leave no
 * room for is `unchecked`, never false.
 *
 * The same check, done in steps: the generator offers a pause (yields) each
 * time `meter` has counted about NOTE_CHECK_SLICE units since the last one,
 * and returns the result. Where it pauses never changes the answer, which
 * depends on the limits alone; checkNotes runs it without pausing.
 */
export function* noteCheckSteps(
  starter: FileMap,
  events: readonly CodeEvent[],
  ctx: NoteCheckContext,
  limits = NOTE_CHECK_LIMITS,
  meter = new NoteCheckMeter(),
): Generator<void, NoteCheckResult, void> {
  const notes: WorkspaceNote[] = []
  let total = 0
  let firstOver: number | null = null
  const runs: Array<{ seq: number; runId: string }> = []
  for (const e of events) {
    if (e.type === 'run') runs.push({ seq: e.seq, runId: e.runId })
    else if (e.type === 'note' && noteBy(e) === 'workspace' && !!e.fact && e.ref !== undefined) {
      total++
      if (notes.length < limits.notes) notes.push(e as WorkspaceNote)
      else firstOver ??= e.seq
    }
    meter.add(EVENT_WORK)
    if (meter.due) {
      meter.pause()
      yield
    }
  }
  if (total === 0) {
    meter.end()
    return { checks: [], limited: null }
  }

  // The events the notes point at, found in one pass.
  const refs = new Set<number>()
  for (const n of notes) refs.add(n.ref)
  meter.add(notes.length)
  const targets = new Map<number, CodeEvent>()
  for (const e of events) {
    if (refs.has(e.seq)) targets.set(e.seq, e)
    meter.add(EVENT_WORK)
    if (meter.due) {
      meter.pause()
      yield
    }
  }

  let search = limits.search
  const spend = (n: number) => {
    if (search < n) {
      search = -1
      return false
    }
    search -= n
    meter.add(n)
    return true
  }
  /** The text an edit put in, as the workspace read it for its note; undefined when out of budget. */
  const texts = new Map<number, string>()
  const textOf = (ref: number, e: EditEvent): string | undefined => {
    const known = texts.get(ref)
    if (known !== undefined) return known
    let n = 0
    for (const c of e.changes) n += c.t.length
    // Nothing put in is known to be nothing without reading anything.
    if (n === 0) {
      texts.set(ref, '')
      return ''
    }
    if (!spend(n)) return undefined
    const t = e.changes.map((c) => c.t).join('').trim()
    texts.set(ref, t)
    return t
  }
  /** A note that points at pasted text: its target edit, else null (the note is ruled out). */
  const pasteOf = (n: WorkspaceNote): EditEvent | null => {
    const target = targets.get(n.ref)
    return target && target.type === 'edit' && n.ref < n.seq ? target : null
  }

  // in-files: one replay, up to the last paste such a note points at, within the replay budget.
  const inFiles = new Map<number, boolean | null | 'unchecked'>()
  let last = 0
  for (const n of notes) if (n.fact === 'in-files' && pasteOf(n) && n.ref > last) last = n.ref
  if (last > 0) {
    const wanted = new Set<number>()
    for (const n of notes) if (n.fact === 'in-files' && pasteOf(n)) wanted.add(n.ref)
    const files = new ChunkedFiles(starter)
    const budget = { left: limits.replay }
    let broken = false
    let stopped = false
    for (const e of events) {
      if (e.seq > last) break
      meter.add(EVENT_WORK)
      if (wanted.has(e.seq)) {
        const t = textOf(e.seq, e as EditEvent)
        // Nothing pasted is never "in the files", whatever the replay: false, as documented.
        if (t === '') inFiles.set(e.seq, false)
        else if (stopped || t === undefined) inFiles.set(e.seq, 'unchecked')
        else if (broken) inFiles.set(e.seq, null)
        else {
          const found = yield* files.includes(t, budget, meter)
          inFiles.set(e.seq, found === undefined ? 'unchecked' : found)
          if (found === undefined) stopped = true
        }
      }
      if (!broken && !stopped) {
        const before = budget.left
        const r = files.apply(e, budget)
        meter.add(before - budget.left)
        if (r === 'out') stopped = true
        else if (r) broken = true
      }
      if (meter.due) {
        meter.pause()
        yield
      }
    }
  }

  // instructions: the reference squashed once; each distinct text looked for once.
  let reference: string | null = null
  const inReference = new Map<string, boolean>()
  // in-output: for each distinct text, the first run (in record order) whose stored output holds it.
  const firstRun = new Map<string, number>()

  const out: NoteCheck[] = []
  let unchecked = 0
  let firstUnchecked: number | null = null
  const skip = (n: WorkspaceNote) => {
    unchecked++
    firstUnchecked ??= n.seq
    out.push({ seq: n.seq, ref: n.ref, fact: n.fact, held: null, unchecked: true })
  }
  for (const n of notes) {
    if (meter.due) {
      meter.pause()
      yield
    }
    meter.add(EVENT_WORK)
    const target = pasteOf(n)
    if (!target) {
      out.push({ seq: n.seq, ref: n.ref, fact: n.fact, held: false })
      continue
    }
    if (n.fact === 'in-files') {
      const r = inFiles.get(n.ref)
      if (r === 'unchecked' || r === undefined) skip(n)
      else out.push({ seq: n.seq, ref: n.ref, fact: n.fact, held: r })
      continue
    }
    const text = textOf(n.ref, target)
    if (text === undefined) {
      skip(n)
      continue
    }
    if (!text) {
      out.push({ seq: n.seq, ref: n.ref, fact: n.fact, held: false })
      continue
    }
    if (n.fact === 'instructions') {
      const s = squash(text)
      let hit = inReference.get(s)
      if (hit === undefined) {
        if (reference === null) {
          reference = squash(ctx.reference)
          meter.add(ctx.reference.length)
        }
        if (!spend(searchCost(reference.length, s.length))) {
          skip(n)
          continue
        }
        hit = indexOfText(reference, s) !== -1
        inReference.set(s, hit)
      }
      out.push({ seq: n.seq, ref: n.ref, fact: n.fact, held: hit ? true : null })
      continue
    }
    // in-output: output of a run that started before the paste.
    let first = firstRun.get(text)
    if (first === undefined) {
      first = Number.POSITIVE_INFINITY
      let done = true
      for (const r of runs) {
        const o = ctx.outputs?.get(r.runId)
        if (!o) continue
        if (!spend(searchCost(o.text.length, text.length))) {
          done = false
          break
        }
        if (indexOfText(o.text, text) !== -1) {
          first = r.seq
          break
        }
        if (meter.due) {
          meter.pause()
          yield
        }
      }
      // Out of budget before a run with the text was found: what was not read may hold it.
      if (!done) {
        skip(n)
        continue
      }
      firstRun.set(text, first)
    }
    out.push({ seq: n.seq, ref: n.ref, fact: n.fact, held: first < n.ref ? true : null })
  }
  meter.end()
  const notChecked = unchecked + (total - notes.length)
  const limited: NoteChecksLimited | null = notChecked > 0
    ? { notes: total, checked: total - notChecked, firstUncheckedSeq: Math.min(firstUnchecked ?? Number.POSITIVE_INFINITY, firstOver ?? Number.POSITIVE_INFINITY) }
    : null
  return { checks: out, limited }
}

/** noteCheckSteps run to the end without pausing. */
export function checkNotes(starter: FileMap, events: readonly CodeEvent[], ctx: NoteCheckContext, limits = NOTE_CHECK_LIMITS, meter?: NoteCheckMeter): NoteCheckResult {
  const steps = noteCheckSteps(starter, events, ctx, limits, meter)
  for (;;) {
    const r = steps.next()
    if (r.done) return r.value
  }
}

/** checkNotes' checks alone (see there). */
export function checkWorkspaceNotes(starter: FileMap, events: readonly CodeEvent[], ctx: NoteCheckContext, limits = NOTE_CHECK_LIMITS): NoteCheck[] {
  return checkNotes(starter, events, ctx, limits).checks
}

/** Counts of NoteCheck results, for a summary: `unchecked` only when some were not checked. */
export function noteCheckCounts(checks: readonly NoteCheck[], limited?: NoteChecksLimited | null): { held: number; notHeld: number; unknown: number; unchecked?: number } {
  let held = 0
  let notHeld = 0
  let unknown = 0
  for (const c of checks) {
    if (c.unchecked) continue
    if (c.held === true) held++
    else if (c.held === false) notHeld++
    else unknown++
  }
  const unchecked = limited ? limited.notes - limited.checked : checks.filter((c) => c.unchecked).length
  return { held, notHeld, unknown, ...(unchecked > 0 ? { unchecked } : {}) }
}

/**
 * Tracks where every character of every file came from while replaying an
 * attempt: the starter, a key press, an editor addition, a paste and so on.
 * The label is the cause captured when the text entered the file; nothing
 * here guesses from size or timing.
 *
 * Text that is moved keeps its first origin: undo/redo, moving a line,
 * cut-and-paste and pasting an in-workspace copy all inherit from the text
 * they bring back, so rearranging code never turns typed text into "pasted".
 *
 * Undo and redo are matched to the edits they reverse, not to text: each file
 * keeps the edits applied to it, newest first, and an undo is the smallest
 * run of newest edits whose reversal gives exactly the text after the undo
 * (the editor undoes a burst of key presses as one step). The restored text
 * gets the origins those edits removed; a redo re-applies what they inserted.
 * An undo or redo that matches nothing is untraced: it never borrows the
 * origin of some other removal of the same text.
 *
 * Each key press is its own event, so a file holds about one run per typed
 * character. A file's text and runs are held in pieces (src/lib/code/pieces.ts):
 * an edit costs the pieces it touches, wherever it lands in however large a
 * file, and clone() copies only the lists of pieces. `files` and `runsOf` are
 * views built when read, never per event. test/helpers/referenceOrigin.ts is
 * the simple version this one is tested against, and
 * test/helpers/legacyOrigin.ts the single-string one it replaced (same labels,
 * same runs, same budget use, event for event).
 *
 * DOM-free: the server summarises with it at seal, the record page replays with it.
 */
import { indexOfText, searchCost } from './replay'
import { LIMITS, type Cause, type CauseKind, type Change, type CodeEvent, type FileMap } from './protocol'
import { PieceText, RunBlocks, Stretch, type Run } from './pieces'

export type OriginKind =
  | 'starter'
  | 'typed'
  | 'auto'
  | 'completion'
  | 'tool'
  | 'paste.external'
  | 'paste.internal' // internal paste whose source text could not be traced
  | 'drop'
  | 'system'
  | 'unknown'

export type { Run } from './pieces'

const INHERITING: ReadonlySet<CauseKind> = new Set(['undo', 'redo', 'tool', 'paste.internal', 'drop', 'cut', 'delete'])
const GRAVEYARD_MAX = 400
/** How many of a file's newest edits an undo or redo is matched against. */
export const HISTORY_WALK = 500
/** A file keeps its newest HISTORY_KEEP edits once it has more than HISTORY_MAX. */
export const HISTORY_MAX = 1000
export const HISTORY_KEEP = 500

/**
 * Work (characters compared or copied) that matching undo and redo to the
 * edits they reverse, and looking up repeated text, may take: per event and
 * for the whole record. Honest work stays far below both (each undo touches a
 * few lines; a long session spends a few million in all); a crafted event
 * list could otherwise hold the server's single thread for seconds per event.
 * When either runs out the event is labelled by its own cause, as if nothing
 * matched, and `limitedAt` says from which event that can have happened.
 * Counted in characters, not time, so every replay of a record gives the
 * same labels.
 */
export const ANALYSIS_LIMITS = { perEvent: 2 * LIMITS.workspaceBytes, total: 400_000_000 }

/** A prototype-free copy of a file map: a file may be named "constructor",
 *  "toString" or "__proto__", and lookups must not find Object's members. */
export function fileMap(from?: FileMap): FileMap {
  const out = Object.create(null) as FileMap
  if (from) for (const k of Object.keys(from)) out[k] = from[k]
  return out
}

/** Whether inserted text should be looked for in the files as they are. A
 *  command only counts for a whole line or a long stretch, so a short
 *  replacement word is not matched to a chance occurrence elsewhere. */
export function repeats(cause: CauseKind, t: string): boolean {
  if (cause === 'paste.internal') return t.length >= 4
  return (cause === 'tool' || cause === 'drop') && (t.length >= 16 || (t.length >= 4 && t.includes('\n')))
}

/** Whether a file.create's text may take the labels of the same text removed earlier (see apply):
 *  the causes under which an edit's text does, and the adapter's restore and save-back of a file
 *  (src/lib/code/fromCapture.ts: the same name held exactly this text before it was removed). */
function createMoves(cause: Cause): boolean {
  if (cause.kind === 'undo' || cause.kind === 'redo') return false
  return INHERITING.has(cause.kind) || (cause.kind === 'system' && (cause.detail === 'restore' || cause.detail === 'save'))
}

export function kindFor(cause: CauseKind): OriginKind {
  switch (cause) {
    case 'type':
    case 'type.ime':
      return 'typed'
    case 'auto':
      return 'auto'
    case 'completion':
    case 'snippet':
      return 'completion'
    case 'paste.external':
      return 'paste.external'
    case 'paste.internal':
      return 'paste.internal'
    case 'drop':
      return 'drop'
    case 'system':
      return 'system'
    case 'tool':
      return 'tool'
    default:
      return 'unknown'
  }
}

/** What the last applied event introduced under its own label: the
 *  indexes (into the event's `changes`) of the changes whose text is new. */
export type OwnInsert = { kind: OriginKind; raw: number; changes: number[] } | null

/** One applied edit as undo and redo need it: its changes, and the runs each
 *  change removed and inserted. Never mutated. */
type Step = { readonly changes: readonly Change[]; readonly removed: readonly (readonly Run[])[]; readonly inserted: readonly (readonly Run[])[] }
/** Newest first; shared between clones, so never mutated. */
type Stack = { readonly step: Step; readonly below: Stack; readonly depth: number } | null

function pushStep(stack: Stack, step: Step): Stack {
  const top: Stack = { step, below: stack, depth: (stack?.depth ?? 0) + 1 }
  if (top.depth <= HISTORY_MAX) return top
  const keep: Step[] = []
  for (let s: Stack = top; s && keep.length < HISTORY_KEEP; s = s.below) keep.push(s.step)
  let out = null as Stack
  for (let i = keep.length - 1; i >= 0; i--) out = { step: keep[i], below: out, depth: (out?.depth ?? 0) + 1 }
  return out
}

/** Where each change's text starts in the file after the event. Two changes at
 *  one offset keep their order (see applyChanges). */
export function postOffsets(changes: readonly Change[]): number[] {
  const order = changes.map((_, i) => i).sort((a, b) => changes[a].o - changes[b].o || a - b)
  const out = new Array<number>(changes.length)
  let shift = 0
  for (const i of order) {
    out[i] = changes[i].o + shift
    shift += changes[i].t.length - changes[i].r.length
  }
  return out
}

/** The changes that take the file after `step` back to the file before it. */
function inverseOf(step: Step): Change[] {
  const post = postOffsets(step.changes)
  return step.changes.map((c, i) => ({ o: post[i], r: c.t, t: c.r }))
}


/** Splices each change, highest offset first, inserting `runs[i]` for change i. */
function spliceAll(list: RunBlocks, changes: readonly Change[], runs: readonly (readonly Run[])[]): void {
  const order = changes.length === 1 ? [0] : changes.map((_, i) => i).sort((a, b) => changes[b].o - changes[a].o || b - a)
  for (const i of order) list.splice(changes[i].o, changes[i].r.length, runs[i])
}

/** Applies checked changes to `text` in place, highest offset first (as applyChanges does). */
function spliceText(text: PieceText, changes: readonly Change[]): void {
  const order = changes.length === 1 ? [0] : changes.map((_, i) => i).sort((a, b) => changes[b].o - changes[a].o || b - a)
  for (const i of order) text.splice(changes[i].o, changes[i].r.length, changes[i].t)
}

/** Why `changes` cannot be applied to `text`, or null: replay.ts applyChanges's
 *  checks, in its order and with its reasons, without building the new text. */
function changesProblem(text: PieceText, changes: readonly Change[]): string | null {
  for (const c of changes) {
    // Ingest refuses these (eventProblem); never guessed at here.
    if (!Number.isSafeInteger(c.o) || c.o < 0 || typeof c.r !== 'string' || typeof c.t !== 'string') return 'bad change'
  }
  const order = changes.length === 1 ? [{ c: changes[0], i: 0 }] : changes.map((c, i) => ({ c, i })).sort((a, b) => b.c.o - a.c.o || b.i - a.i)
  let floor = Infinity
  let length = text.length
  for (const { c } of order) {
    const end = c.o + c.r.length
    if (end > text.length) return 'range past end of file'
    if (end > floor) return 'overlapping ranges'
    if (!text.matches(c.o, c.r)) return 'removed text does not match file'
    floor = c.o
    length += c.t.length - c.r.length
  }
  return length > LIMITS.fileChars ? 'file too large' : null
}

/** `text` with checked changes applied, its offsets less `base`: linear in text and changes. */
function applyWithin(text: string, changes: readonly Change[], base: number): string {
  const order = changes.map((_, i) => i).sort((a, b) => changes[a].o - changes[b].o || a - b)
  let out = ''
  let at = 0
  for (const i of order) {
    const c = changes[i]
    out += text.slice(at, c.o - base) + c.t
    at = c.o - base + c.r.length
  }
  return out + text.slice(at)
}

export class OriginTracker {
  /** Each file's text, by name. Prototype-free, so names keep the order a FileMap gives them. */
  private texts: Record<string, PieceText>
  private lists: Map<string, RunBlocks>
  private graveyard: Map<string, Run[]>
  private copies: Map<string, Stretch>
  private pasteCopy: Map<string, string>
  /** Per file: edits applied to it (newest first), and edits undone, for redo. */
  private past: Map<string, Stack>
  private future: Map<string, Stack>
  /** Files whose oldest applied edits were dropped (HISTORY_MAX): an undo that finds no match
   *  in what is kept may have had one there. */
  private trimmed: Set<string>
  /** Set by apply(): the text the last event added with its own (not inherited) label. */
  lastOwn: OwnInsert = null
  /** First event at which undo matching or repeat lookup stopped short (see ANALYSIS_LIMITS). */
  limitedAt: number | null = null
  /** Undos and redos left unmatched where the edits they could reverse go further back than the
   *  history kept for their file (HISTORY_WALK, HISTORY_MAX): the first one's seq, and how many. */
  beyondHistory: { first: number; count: number } | null = null
  /** Work spent so far (see ANALYSIS_LIMITS). */
  private work = 0
  private view: FileMap | null = null

  constructor(starter: FileMap, from?: OriginTracker) {
    this.texts = Object.create(null) as Record<string, PieceText>
    if (from) {
      for (const k of Object.keys(from.texts)) this.texts[k] = from.texts[k].clone()
      this.lists = new Map([...from.lists].map(([p, l]) => [p, l.clone()]))
      this.graveyard = new Map(from.graveyard)
      this.copies = new Map(from.copies)
      this.pasteCopy = new Map(from.pasteCopy)
      this.past = new Map(from.past)
      this.future = new Map(from.future)
      this.trimmed = new Set(from.trimmed)
      this.limitedAt = from.limitedAt
      this.beyondHistory = from.beyondHistory
      this.work = from.work
      this.view = from.view
      return
    }
    for (const k of Object.keys(starter)) this.texts[k] = PieceText.of(starter[k])
    this.lists = new Map()
    this.graveyard = new Map()
    this.copies = new Map()
    this.pasteCopy = new Map()
    this.past = new Map()
    this.future = new Map()
    this.trimmed = new Set()
    for (const [path, text] of Object.entries(starter)) {
      this.lists.set(path, RunBlocks.of(text.length ? [{ n: text.length, kind: 'starter', seq: 0 }] : []))
    }
  }

  /** The files as they stand: built when read after a change (it costs their size), so never read per event. Frozen. */
  get files(): FileMap {
    if (this.view === null) {
      const out = Object.create(null) as FileMap
      for (const k of Object.keys(this.texts)) out[k] = this.texts[k].toString()
      this.view = Object.freeze(out)
    }
    return this.view
  }

  /** File names, in the order `files` lists them. */
  get paths(): string[] {
    return Object.keys(this.texts)
  }

  /** UTF-16 units in all files. */
  get chars(): number {
    let n = 0
    for (const k of Object.keys(this.texts)) n += this.texts[k].length
    return n
  }

  /** 1-based line of `offset` in file `path` (1 for a file that does not exist). */
  lineAt(path: string, offset: number): number {
    return this.texts[path]?.lineAt(offset) ?? 1
  }

  clone(): OriginTracker {
    return new OriginTracker({}, this)
  }

  /** The file's runs as one array. Built when read after a change; never mutate it. */
  runsOf(path: string): readonly Run[] {
    return this.lists.get(path)?.runs ?? []
  }

  private remember(text: string, runs: Run[]): void {
    if (text.length === 0) return
    this.graveyard.delete(text)
    this.graveyard.set(text, runs)
    if (this.graveyard.size > GRAVEYARD_MAX) this.graveyard.delete(this.graveyard.keys().next().value as string)
  }

  apply(e: CodeEvent): string | null {
    this.lastOwn = null
    switch (e.type) {
      case 'copy': {
        const text = this.texts[e.file]
        const list = this.lists.get(e.file)
        if (text !== undefined && list && e.o !== undefined && e.o + e.chars <= text.length) {
          this.copies.set(e.copyId, new Stretch(text, list, e.o, e.chars))
        }
        return null
      }
      case 'paste':
        if (e.copyId) this.pasteCopy.set(e.pasteId, e.copyId)
        return null
      case 'edit':
        return this.applyEdit(e.file, e.changes, e.cause.kind, e.seq, e.pasteId)
      case 'file.create': {
        if (this.texts[e.file] !== undefined) return 'file already exists'
        this.texts[e.file] = PieceText.of(e.content)
        this.view = null
        // A file created with text that was removed earlier keeps that text's labels only where an
        // edit would: when its cause says it is a move inside the workspace (as for an edit's text,
        // undo and redo excepted), or a restore or save-back of a file the workspace saw removed,
        // and only for 4 or more characters. Otherwise it keeps its own cause, so text of unknown
        // origin never takes another removal's label because it happens to match.
        const recalled = e.content.length >= 4 && createMoves(e.cause) ? this.graveyard.get(e.content) : undefined
        if (!e.content.length) this.lists.set(e.file, RunBlocks.of([]))
        else if (recalled) this.lists.set(e.file, RunBlocks.of(recalled))
        else {
          // A restore or save-back whose text cannot be traced to its removal is not the workspace's
          // own writing: how the text got there is not known.
          const kind = e.cause.kind === 'system' && (e.cause.detail === 'restore' || e.cause.detail === 'save') ? 'unknown' : kindFor(e.cause.kind)
          this.lists.set(e.file, RunBlocks.of([{ n: e.content.length, kind, seq: e.seq }]))
          this.lastOwn = { kind, raw: e.content.length, changes: [] }
        }
        return null
      }
      case 'file.delete': {
        const text = this.texts[e.file]
        if (text === undefined || !text.equals(e.content)) return 'deleted content does not match file'
        this.remember(e.content, [...this.runsOf(e.file)])
        delete this.texts[e.file]
        this.view = null
        this.lists.delete(e.file)
        this.past.delete(e.file)
        this.future.delete(e.file)
        this.trimmed.delete(e.file)
        return null
      }
      case 'file.rename': {
        if (this.texts[e.file] === undefined || this.texts[e.to] !== undefined) return 'rename does not fit files'
        // The file's pieces move to the new name; nothing is copied.
        this.texts[e.to] = this.texts[e.file]
        this.lists.set(e.to, this.lists.get(e.file) ?? RunBlocks.of([]))
        delete this.texts[e.file]
        this.view = null
        this.lists.delete(e.file)
        for (const m of [this.past, this.future]) {
          const s = m.get(e.file)
          m.delete(e.file)
          if (s) m.set(e.to, s)
        }
        if (this.trimmed.delete(e.file)) this.trimmed.add(e.to)
        return null
      }
      default:
        return null
    }
  }

  private applyEdit(file: string, changes: readonly Change[], cause: CauseKind, seq: number, pasteId?: string): string | null {
    const text = this.texts[file]
    if (text === undefined) return 'edit to a file that does not exist'
    const problem = changesProblem(text, changes)
    if (problem !== null) return problem
    let list = this.lists.get(file)
    if (!list) {
      list = RunBlocks.of([])
      this.lists.set(file, list)
    }
    // What this event may still spend on matching (see ANALYSIS_LIMITS).
    const budget = { left: Math.min(ANALYSIS_LIMITS.perEvent, ANALYSIS_LIMITS.total - this.work), out: false, beyond: false }
    const settle = () => {
      this.work += Math.min(ANALYSIS_LIMITS.perEvent, ANALYSIS_LIMITS.total - this.work) - budget.left
      if (budget.out) this.limitedAt ??= seq
    }
    if ((cause === 'undo' || cause === 'redo') && this.reverse(file, list, text, cause, changes, budget)) {
      settle()
      return null
    }
    // Not matched within the history kept for the file: said on the record when it brought text back
    // (that text is labelled unknown; an undo that only removes text changes no label), and not
    // when the budget ran out, which limitedAt says.
    if (budget.beyond && !budget.out && changes.some((c) => c.t.length > 0)) this.beyondHistory = { first: this.beyondHistory?.first ?? seq, count: (this.beyondHistory?.count ?? 0) + 1 }

    // Remember everything this event removes first, so a move inside one
    // event (move line, drag) can inherit from its own removal.
    const removedHere = new Map<string, Run[]>()
    const removed: Run[][] = changes.map((c) => {
      if (!c.r) return []
      const runs = list.slice(c.o, c.r.length)
      removedHere.set(c.r, runs)
      this.remember(c.r, runs)
      return runs
    })

    const copy = pasteId ? this.copies.get(this.pasteCopy.get(pasteId) ?? '') : undefined
    // Text an editor command or an untraced in-workspace paste puts in that
    // is already in the files (duplicate line, copy from another file) keeps
    // the label of the text it repeats. Looked up before anything is spliced.
    // The same text is looked up once per event, and only while the budget lasts.
    // This reads whole files, so it is the one part of an edit that costs the
    // files' size: the budget is charged first, and a file is read only once paid for.
    const repeated = new Map<number, Run[]>()
    const looked = new Map<string, { path: string; at: number } | null>()
    /** Changes whose lookup the budget cut short: where their text came from was not looked for in full. */
    let cutShort = false
    changes.forEach((c, i) => {
      if (!repeats(cause, c.t)) return
      let hit = looked.get(c.t)
      if (hit === undefined && budget.out) cutShort = true
      if (hit === undefined) {
        hit = null
        for (const path of [file, ...Object.keys(this.texts).filter((p) => p !== file)]) {
          const other = this.texts[path]
          if (budget.left < searchCost(other.length, c.t.length)) {
            budget.out = true
            break
          }
          budget.left -= searchCost(other.length, c.t.length)
          const at = indexOfText(other.toString(), c.t)
          if (at !== -1) {
            hit = { path, at }
            break
          }
        }
        if (!budget.out || hit) looked.set(c.t, hit)
        else cutShort = true
      }
      if (hit) repeated.set(i, (this.lists.get(hit.path) as RunBlocks).slice(hit.at, c.t.length))
    })
    settle()
    let ownRaw = 0
    const ownChanges: number[] = []
    // A paste copied inside the workspace whose source could not be looked for in full (the
    // analysis budget ran out) may be text from anywhere: unknown, not "copied inside".
    const ownKind = cause === 'paste.internal' && cutShort ? 'unknown' : kindFor(cause)
    const inserted = (c: Change, i: number): Run[] => {
      if (!c.t) return []
      if (INHERITING.has(cause)) {
        // Moves match earlier removals of 4+ characters, so a formatter's "#"
        // or space is not mistaken for old text. An undo or redo that did not
        // match the edits it reverses (above) takes nothing from other removals.
        const fromEarlier = cause !== 'undo' && cause !== 'redo' && c.t.length >= 4 ? this.graveyard.get(c.t) : undefined
        const known = (copy && copy.textIs(c.t) ? copy.runs : undefined) ?? removedHere.get(c.t) ?? fromEarlier ?? repeated.get(i)
        if (known) return known
      }
      ownRaw += c.t.length
      ownChanges.push(i)
      return [{ n: c.t.length, kind: ownKind, seq }]
    }

    const insertedRuns = changes.map((c, i) => inserted(c, i))
    spliceAll(list, changes, insertedRuns)
    spliceText(text, changes)
    this.view = null
    this.pushPast(file, this.past.get(file) ?? null, { changes, removed, inserted: insertedRuns })
    this.future.delete(file)
    if (ownRaw > 0) this.lastOwn = { kind: ownKind, raw: ownRaw, changes: ownChanges.sort((a, b) => a - b) }
    return null
  }

  /** `stack` with `step` on top, as the file's applied edits; notes when that dropped the oldest. */
  private pushPast(file: string, stack: Stack, step: Step): Stack {
    const next = pushStep(stack, step)
    if ((next?.depth ?? 0) <= (stack?.depth ?? 0)) this.trimmed.add(file)
    this.past.set(file, next)
    return next
  }

  /**
   * An undo (redo) is the smallest run of the file's newest applied (undone)
   * edits whose reversal (re-application) turns `text` into exactly `next`,
   * the text with the event's own changes (`own`, already checked) applied.
   * On a match the file's runs become what they were at that point and the
   * edits move to the other stack; returns false when nothing matches, or
   * when the budget runs out first (`budget.out`). `budget.beyond` is set when
   * nothing matched and the file has edits older than those looked at (more
   * than HISTORY_WALK, or for an undo dropped by HISTORY_MAX): a match may lie there.
   *
   * Neither the candidate text nor `next` is ever built in full: the
   * candidate is `text` outside a window [lo, hi) that holds every change
   * reversed so far, and it is compared with `next` only where either differs
   * from `text`. Undoing a few nearby edits of a large file therefore costs
   * the size of those edits, not of the file.
   */
  private reverse(
    file: string, list: RunBlocks, text: PieceText, cause: 'undo' | 'redo',
    own: readonly Change[], budget: { left: number; out: boolean; beyond: boolean },
  ): boolean {
    const from = cause === 'undo' ? this.past : this.future
    const to = cause === 'undo' ? this.future : this.past
    let target = 0
    for (const c of own) target += c.t.length - c.r.length
    // Where `next` differs from `text`, in text's offsets: the event's own changes.
    let uLo = text.length
    let uHi = 0
    for (const c of own) {
      uLo = Math.min(uLo, c.o)
      uHi = Math.max(uHi, c.o + c.r.length)
    }
    if (uHi < uLo) uHi = uLo
    /** next[uLo, uHi + target): the own changes applied to text[uLo, uHi). */
    let changed: string | null = null
    const nextChanged = () => (changed ??= applyWithin(text.slice(uLo, uHi), own, uLo))
    /** next.slice(L, H + target), for L <= uLo and H >= uHi. */
    const nextWindow = (L: number, H: number) => text.slice(L, uLo) + nextChanged() + text.slice(uHi, H)
    // The candidate: text[0, lo) + win + text[hi, end). Empty window: lo = hi = -1.
    let lo = -1
    let hi = -1
    let win = ''
    let len = text.length
    const spend = (n: number) => {
      budget.left -= n
      if (budget.left < 0) budget.out = true
      return !budget.out
    }
    /** Applies one edit's changes (offsets into the candidate) as applyChanges would; false when they do not fit. */
    const applyStep = (changes: readonly Change[]): boolean => {
      const order = changes.map((c, i) => ({ c, i })).sort((a, b) => b.c.o - a.c.o || b.i - a.i)
      let floor = Infinity
      for (const { c } of order) {
        const end = c.o + c.r.length
        if (end > len || end > floor) return false
        if (lo === -1) {
          lo = c.o
          hi = c.o
        }
        if (c.o < lo) {
          if (!spend(lo - c.o)) return false
          win = text.slice(c.o, lo) + win
          lo = c.o
        }
        if (end > lo + win.length) {
          const need = end - (lo + win.length)
          if (!spend(need)) return false
          win += text.slice(hi, hi + need)
          hi += need
        }
        const rel = c.o - lo
        if (!win.startsWith(c.r, rel)) return false
        if (!spend(win.length + c.t.length)) return false
        win = win.slice(0, rel) + c.t + win.slice(rel + c.r.length)
        len += c.t.length - c.r.length
        floor = c.o
      }
      return len <= LIMITS.fileChars
    }
    /** True when the candidate equals `next` (same length is known). */
    const equalsNext = (): boolean => {
      if (lo === -1) return target === 0 && text.slice(uLo, uHi) === nextChanged()
      const L = Math.min(lo, uLo)
      const H = Math.max(hi, uHi)
      if (!spend(2 * (H - L) + win.length)) return false
      return text.slice(L, lo) + win + text.slice(hi, H) === nextWindow(L, H)
    }

    const steps: Step[] = []
    let stack = from.get(file) ?? null
    let delta = 0
    let done = 0
    let found = false
    for (let i = 0; i < HISTORY_WALK && stack; i++, stack = stack.below) {
      const step = stack.step
      steps.push(step)
      for (const c of step.changes) delta += cause === 'undo' ? c.r.length - c.t.length : c.t.length - c.r.length
      if (delta !== target) continue
      // Lengths agree: check the text, reversing only as far as needed.
      for (; done < steps.length; done++) {
        if (!applyStep(cause === 'undo' ? inverseOf(steps[done]) : steps[done].changes)) return false
      }
      if (equalsNext()) {
        found = true
        break
      }
      if (budget.out) return false
    }
    if (!found) {
      // Edits older than those looked at: past HISTORY_WALK, or (for an undo) dropped from the file's history.
      budget.beyond = stack !== null || (cause === 'undo' && this.trimmed.has(file))
      return false
    }
    let fromStack = from.get(file) ?? null
    let toStack = to.get(file) ?? null
    for (const step of steps) {
      if (cause === 'undo') spliceAll(list, inverseOf(step), step.removed)
      else spliceAll(list, step.changes, step.inserted)
      fromStack = (fromStack as NonNullable<Stack>).below
      toStack = cause === 'undo' ? { step, below: toStack, depth: (toStack?.depth ?? 0) + 1 } : this.pushPast(file, toStack, step)
    }
    from.set(file, fromStack)
    to.set(file, toStack)
    spliceText(text, own)
    this.view = null
    return true
  }
}

/** Per-character labels of one file, for tests and debugging: "kind:seq" per character. */
export function expand(runs: readonly Run[]): string[] {
  const out: string[] = []
  for (const r of runs) for (let i = 0; i < r.n; i++) out.push(`${r.kind}:${r.seq}`)
  return out
}

export type OriginTotals = Record<OriginKind, number>

const emptyTotals = (): OriginTotals => ({
  starter: 0, typed: 0, auto: 0, completion: 0, tool: 0,
  'paste.external': 0, 'paste.internal': 0, drop: 0, system: 0, unknown: 0,
})

/** Non-whitespace characters per origin in one file. Whitespace is left out
 *  because indentation and blank lines are mostly editor-made. */
export function totalsFor(text: string, runs: readonly Run[]): OriginTotals {
  const totals = emptyTotals()
  let pos = 0
  for (const r of runs) {
    let n = 0
    for (let i = pos; i < pos + r.n; i++) {
      const c = text.charCodeAt(i)
      if (c !== 32 && c !== 9 && c !== 10 && c !== 13) n++
    }
    totals[r.kind] += n
    pos += r.n
  }
  return totals
}

export function addTotals(a: OriginTotals, b: OriginTotals): OriginTotals {
  const out = emptyTotals()
  for (const k of Object.keys(out) as OriginKind[]) out[k] = a[k] + b[k]
  return out
}

/** For one inserting event, how many of its characters are still in the
 *  files, unchanged in place. */
export function survivingChars(tracker: OriginTracker, seq: number): number {
  let n = 0
  for (const path of tracker.paths) {
    for (const r of tracker.runsOf(path)) if (r.seq === seq) n += r.n
  }
  return n
}

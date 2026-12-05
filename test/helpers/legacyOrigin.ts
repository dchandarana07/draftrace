/**
 * FROZEN REFERENCE (do not edit): src/lib/code/origin.ts as it was before files
 * and runs were held in pieces. The production tracker is differential-tested against it
 * (test/codeReplayDifferential.test.ts): same labels, same runs, same budget use, same refusals.
 * Only the imports changed: the limits are the production ones.
 */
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
 * character. Runs are spliced in place with a cursor hint (typing near the
 * last edit does not rescan the file), and a stored run object is never
 * mutated, so clone() is a shallow copy. test/helpers/referenceOrigin.ts is
 * the simple version this one is tested against.
 *
 * DOM-free: the server summarises with it at seal, the record page replays with it.
 */
import { applyChanges, indexOfText, searchCost } from '../../src/lib/code/replay'
import { LIMITS, type CauseKind, type Change, type CodeEvent, type FileMap } from '../../src/lib/code/protocol'
// The limits are the production ones, so a test that lowers them lowers them for both trackers.
import { ANALYSIS_LIMITS, HISTORY_KEEP, HISTORY_MAX, HISTORY_WALK } from '../../src/lib/code/origin'
export { ANALYSIS_LIMITS, HISTORY_KEEP, HISTORY_MAX, HISTORY_WALK }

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

/** A run of `n` consecutive characters that entered the file in event `seq`
 *  (0 for the starter) with origin `kind`. */
export type Run = { n: number; kind: OriginKind; seq: number }

const INHERITING: ReadonlySet<CauseKind> = new Set(['undo', 'redo', 'tool', 'paste.internal', 'drop', 'cut', 'delete'])
const GRAVEYARD_MAX = 400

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

const same = (a: Run, b: Run) => a.kind === b.kind && a.seq === b.seq

/** Appends `r` to `out`, merging with the last run when it continues it. Never mutates `r` or a stored run. */
function push(out: Run[], r: Run): void {
  if (r.n <= 0) return
  const last = out[out.length - 1]
  if (last && same(last, r)) out[out.length - 1] = { n: last.n + r.n, kind: r.kind, seq: r.seq }
  else out.push(r)
}

/** One file's runs, with a hint of where the last lookup ended. */
class RunList {
  runs: Run[]
  private hintIdx = 0
  private hintStart = 0

  constructor(runs: Run[]) {
    this.runs = runs
  }

  /** Index of the run containing offset `pos` and that run's start; `runs.length` and the total at the end. */
  private locate(pos: number): { i: number; start: number } {
    const runs = this.runs
    let i = this.hintIdx
    let start = this.hintStart
    if (i > runs.length) {
      i = 0
      start = 0
    }
    if (pos < start) {
      while (i > 0 && pos < start) {
        i--
        start -= runs[i].n
      }
    } else {
      while (i < runs.length && pos >= start + runs[i].n) {
        start += runs[i].n
        i++
      }
    }
    this.hintIdx = i
    this.hintStart = start
    return { i, start }
  }

  /** Makes `pos` a run boundary; returns the index of the run starting there. */
  private split(pos: number): number {
    const { i, start } = this.locate(pos)
    if (i >= this.runs.length || start === pos) return i
    const r = this.runs[i]
    const left = pos - start
    this.runs.splice(i, 1, { n: left, kind: r.kind, seq: r.seq }, { n: r.n - left, kind: r.kind, seq: r.seq })
    this.hintIdx = i + 1
    this.hintStart = pos
    return i + 1
  }

  /** Copy of the runs covering [from, from + len). */
  slice(from: number, len: number): Run[] {
    const out: Run[] = []
    if (len <= 0) return out
    let { i, start } = this.locate(from)
    const end = from + len
    while (i < this.runs.length && start < end) {
      const r = this.runs[i]
      const a = Math.max(start, from)
      const b = Math.min(start + r.n, end)
      if (b > a) push(out, { n: b - a, kind: r.kind, seq: r.seq })
      start += r.n
      i++
    }
    return out
  }

  /** Replaces [at, at + removeLen) with `insert`, in place. */
  splice(at: number, removeLen: number, insert: readonly Run[]): void {
    const a = this.split(at)
    const b = removeLen > 0 ? this.split(at + removeLen) : a
    const ins = insert.filter((r) => r.n > 0)
    this.runs.splice(a, b - a, ...ins)
    // Merge across the two seams so equal neighbours stay one run. The run
    // at index `a` starts at `at`; that is the next hint.
    let hintIdx = a
    let hintStart = at
    const right = a + ins.length
    if (ins.length && right < this.runs.length && same(this.runs[right - 1], this.runs[right])) {
      const l = this.runs[right - 1]
      this.runs.splice(right - 1, 2, { n: l.n + this.runs[right].n, kind: l.kind, seq: l.seq })
    }
    if (a > 0 && a < this.runs.length && same(this.runs[a - 1], this.runs[a])) {
      const l = this.runs[a - 1]
      this.runs.splice(a - 1, 2, { n: l.n + this.runs[a].n, kind: l.kind, seq: l.seq })
      hintIdx = a - 1
      hintStart = at - l.n
    }
    this.hintIdx = hintIdx
    this.hintStart = hintStart
  }

  copy(): RunList {
    return new RunList(this.runs.slice())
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
function spliceAll(list: RunList, changes: readonly Change[], runs: readonly (readonly Run[])[]): void {
  const order = changes.map((_, i) => i).sort((a, b) => changes[b].o - changes[a].o || b - a)
  for (const i of order) list.splice(changes[i].o, changes[i].r.length, runs[i])
}

export class OriginTracker {
  readonly files: FileMap
  private lists: Map<string, RunList>
  private graveyard: Map<string, Run[]>
  private copies: Map<string, { text: string; runs: Run[] }>
  private pasteCopy: Map<string, string>
  /** Per file: edits applied to it (newest first), and edits undone, for redo. */
  private past: Map<string, Stack>
  private future: Map<string, Stack>
  /** Set by apply(): the text the last event added with its own (not inherited) label. */
  lastOwn: OwnInsert = null
  /** First event at which undo matching or repeat lookup stopped short (see ANALYSIS_LIMITS). */
  limitedAt: number | null = null
  /** Work spent so far (see ANALYSIS_LIMITS). */
  private work = 0

  constructor(starter: FileMap, from?: OriginTracker) {
    if (from) {
      this.files = fileMap(from.files)
      this.lists = new Map([...from.lists].map(([p, l]) => [p, l.copy()]))
      this.graveyard = new Map(from.graveyard)
      this.copies = new Map(from.copies)
      this.pasteCopy = new Map(from.pasteCopy)
      this.past = new Map(from.past)
      this.future = new Map(from.future)
      this.limitedAt = from.limitedAt
      this.work = from.work
      return
    }
    this.files = fileMap(starter)
    this.lists = new Map()
    this.graveyard = new Map()
    this.copies = new Map()
    this.pasteCopy = new Map()
    this.past = new Map()
    this.future = new Map()
    for (const [path, text] of Object.entries(starter)) {
      this.lists.set(path, new RunList(text.length ? [{ n: text.length, kind: 'starter', seq: 0 }] : []))
    }
  }

  clone(): OriginTracker {
    return new OriginTracker({}, this)
  }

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
        const text = this.files[e.file]
        const list = this.lists.get(e.file)
        if (text !== undefined && list && e.o !== undefined && e.o + e.chars <= text.length) {
          this.copies.set(e.copyId, { text: text.slice(e.o, e.o + e.chars), runs: list.slice(e.o, e.chars) })
        }
        return null
      }
      case 'paste':
        if (e.copyId) this.pasteCopy.set(e.pasteId, e.copyId)
        return null
      case 'edit':
        return this.applyEdit(e.file, e.changes, e.cause.kind, e.seq, e.pasteId)
      case 'file.create': {
        if (this.files[e.file] !== undefined) return 'file already exists'
        this.files[e.file] = e.content
        const recalled = this.graveyard.get(e.content)
        if (!e.content.length) this.lists.set(e.file, new RunList([]))
        else if (recalled) this.lists.set(e.file, new RunList(recalled.slice()))
        else {
          const kind = kindFor(e.cause.kind)
          this.lists.set(e.file, new RunList([{ n: e.content.length, kind, seq: e.seq }]))
          this.lastOwn = { kind, raw: e.content.length, changes: [] }
        }
        return null
      }
      case 'file.delete': {
        if (this.files[e.file] !== e.content) return 'deleted content does not match file'
        this.remember(e.content, [...this.runsOf(e.file)])
        delete this.files[e.file]
        this.lists.delete(e.file)
        this.past.delete(e.file)
        this.future.delete(e.file)
        return null
      }
      case 'file.rename': {
        if (this.files[e.file] === undefined || this.files[e.to] !== undefined) return 'rename does not fit files'
        this.files[e.to] = this.files[e.file]
        this.lists.set(e.to, new RunList([...this.runsOf(e.file)]))
        delete this.files[e.file]
        this.lists.delete(e.file)
        for (const m of [this.past, this.future]) {
          const s = m.get(e.file)
          m.delete(e.file)
          if (s) m.set(e.to, s)
        }
        return null
      }
      default:
        return null
    }
  }

  private applyEdit(file: string, changes: readonly Change[], cause: CauseKind, seq: number, pasteId?: string): string | null {
    const text = this.files[file]
    if (text === undefined) return 'edit to a file that does not exist'
    const next = applyChanges(text, changes)
    if (typeof next !== 'string') return next.reason
    let list = this.lists.get(file)
    if (!list) {
      list = new RunList([])
      this.lists.set(file, list)
    }
    // What this event may still spend on matching (see ANALYSIS_LIMITS).
    const budget = { left: Math.min(ANALYSIS_LIMITS.perEvent, ANALYSIS_LIMITS.total - this.work), out: false }
    const settle = () => {
      this.work += Math.min(ANALYSIS_LIMITS.perEvent, ANALYSIS_LIMITS.total - this.work) - budget.left
      if (budget.out) this.limitedAt ??= seq
    }
    if ((cause === 'undo' || cause === 'redo') && this.reverse(file, list, text, next, cause, changes, budget)) {
      settle()
      return null
    }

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
        for (const path of [file, ...Object.keys(this.files).filter((p) => p !== file)]) {
          const other = this.files[path]
          if (budget.left < searchCost(other.length, c.t.length)) {
            budget.out = true
            break
          }
          budget.left -= searchCost(other.length, c.t.length)
          const at = indexOfText(path === file ? text : other, c.t)
          if (at !== -1) {
            hit = { path, at }
            break
          }
        }
        if (!budget.out || hit) looked.set(c.t, hit)
        else cutShort = true
      }
      if (hit) repeated.set(i, hit.path === file ? list.slice(hit.at, c.t.length) : (this.lists.get(hit.path) as RunList).slice(hit.at, c.t.length))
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
        const known = (copy && copy.text === c.t ? copy.runs : undefined) ?? removedHere.get(c.t) ?? fromEarlier ?? repeated.get(i)
        if (known) return known
      }
      ownRaw += c.t.length
      ownChanges.push(i)
      return [{ n: c.t.length, kind: ownKind, seq }]
    }

    const insertedRuns = changes.map((c, i) => inserted(c, i))
    spliceAll(list, changes, insertedRuns)
    this.files[file] = next
    this.past.set(file, pushStep(this.past.get(file) ?? null, { changes, removed, inserted: insertedRuns }))
    this.future.delete(file)
    if (ownRaw > 0) this.lastOwn = { kind: ownKind, raw: ownRaw, changes: ownChanges.sort((a, b) => a - b) }
    return null
  }

  /**
   * An undo (redo) is the smallest run of the file's newest applied (undone)
   * edits whose reversal (re-application) turns `text` into exactly `next`.
   * On a match the file's runs become what they were at that point and the
   * edits move to the other stack; returns false when nothing matches, or
   * when the budget runs out first (`budget.out`).
   *
   * The candidate text is never built in full: it is `text` outside a window
   * [lo, hi) that holds every change reversed so far, and it is compared with
   * `next` only where either differs from `text`. Undoing a few nearby edits
   * of a large file therefore costs the size of those edits, not of the file.
   */
  private reverse(
    file: string, list: RunList, text: string, next: string, cause: 'undo' | 'redo',
    own: readonly Change[], budget: { left: number; out: boolean },
  ): boolean {
    const from = cause === 'undo' ? this.past : this.future
    const to = cause === 'undo' ? this.future : this.past
    const target = next.length - text.length
    // Where `next` differs from `text`, in text's offsets: the event's own changes.
    let uLo = text.length
    let uHi = 0
    for (const c of own) {
      uLo = Math.min(uLo, c.o)
      uHi = Math.max(uHi, c.o + c.r.length)
    }
    if (uHi < uLo) uHi = uLo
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
      if (lo === -1) return text === next
      const L = Math.min(lo, uLo)
      const H = Math.max(hi, uHi)
      if (!spend(2 * (H - L) + win.length)) return false
      return text.slice(L, lo) + win + text.slice(hi, H) === next.slice(L, H + target)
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
    if (!found) return false
    let fromStack = from.get(file) ?? null
    let toStack = to.get(file) ?? null
    for (const step of steps) {
      if (cause === 'undo') spliceAll(list, inverseOf(step), step.removed)
      else spliceAll(list, step.changes, step.inserted)
      fromStack = (fromStack as NonNullable<Stack>).below
      toStack = cause === 'undo' ? { step, below: toStack, depth: (toStack?.depth ?? 0) + 1 } : pushStep(toStack, step)
    }
    from.set(file, fromStack)
    to.set(file, toStack)
    this.files[file] = next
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
  for (const path of Object.keys(tracker.files)) {
    for (const r of tracker.runsOf(path)) if (r.seq === seq) n += r.n
  }
  return n
}

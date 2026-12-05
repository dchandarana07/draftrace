/**
 * The first, simple implementation of origin tracking: it rebuilds every run
 * of a file on every edit, which is easy to read and quadratic on long
 * attempts. Kept only so tests can compare the production tracker
 * (src/lib/code/origin.ts) with it character by character.
 */
import { applyChanges } from '../../src/lib/code/replay'
import type { CauseKind, Change, CodeEvent, FileMap } from '../../src/lib/code/protocol'

import { HISTORY_KEEP, HISTORY_MAX, HISTORY_WALK, repeats, type OriginKind, type Run } from '../../src/lib/code/origin'

/** The file as it was before and after one applied edit. */
type Snapshot = { textBefore: string; runsBefore: Run[]; textAfter: string; runsAfter: Run[] }

const INHERITING: ReadonlySet<CauseKind> = new Set(['undo', 'redo', 'tool', 'paste.internal', 'drop', 'cut', 'delete'])

function kindFor(cause: CauseKind): OriginKind {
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
    // An undo, redo or deletion that inserts text we cannot trace back.
    default:
      return 'unknown'
  }
}

function push(runs: Run[], r: Run): void {
  if (r.n <= 0) return
  const last = runs[runs.length - 1]
  if (last && last.kind === r.kind && last.seq === r.seq) last.n += r.n
  else runs.push({ ...r })
}

/** Runs covering [from, from+len) of `runs`. */
function sliceRuns(runs: readonly Run[], from: number, len: number): Run[] {
  const out: Run[] = []
  let pos = 0
  const end = from + len
  for (const r of runs) {
    const rEnd = pos + r.n
    if (rEnd > from && pos < end) push(out, { ...r, n: Math.min(rEnd, end) - Math.max(pos, from) })
    pos = rEnd
    if (pos >= end) break
  }
  return out
}

function spliceRuns(runs: readonly Run[], at: number, removeLen: number, insert: readonly Run[]): Run[] {
  const total = runs.reduce((n, r) => n + r.n, 0)
  const out: Run[] = []
  for (const r of sliceRuns(runs, 0, at)) push(out, r)
  for (const r of insert) push(out, r)
  for (const r of sliceRuns(runs, at + removeLen, total - at - removeLen)) push(out, r)
  return out
}

/** Removed text remembered so a later undo, move or cut-paste can restore its
 *  origins. Keyed by exact text; the most recent removal wins. */
class Graveyard {
  private byText = new Map<string, Run[]>()
  private static readonly MAX = 400

  remember(text: string, runs: Run[]): void {
    if (text.length === 0) return
    this.byText.delete(text)
    this.byText.set(text, runs)
    if (this.byText.size > Graveyard.MAX) this.byText.delete(this.byText.keys().next().value as string)
  }

  recall(text: string): Run[] | undefined {
    return this.byText.get(text)
  }
}

export class ReferenceOriginTracker {
  readonly files: FileMap
  private runs = new Map<string, Run[]>()
  /** Per file: whole-file snapshots around every applied edit (newest last),
   *  and around the edits undone since (newest undone last). */
  private past = new Map<string, Snapshot[]>()
  private future = new Map<string, Snapshot[]>()
  private graveyard = new Graveyard()
  /** copyId → origins of the copied text at copy time. */
  private copies = new Map<string, { text: string; runs: Run[] }>()
  /** pasteId → copyId, from 'paste' events that precede their edit. */
  private pasteCopy = new Map<string, string>()

  constructor(starter: FileMap) {
    this.files = Object.assign(Object.create(null) as FileMap, starter)
    for (const [path, text] of Object.entries(starter)) {
      this.runs.set(path, text.length ? [{ n: text.length, kind: 'starter', seq: 0 }] : [])
    }
  }

  runsOf(path: string): readonly Run[] {
    return this.runs.get(path) ?? []
  }

  /** Applies one event. Returns a reason when it does not fit the files; the
   *  tracker is then unchanged. */
  apply(e: CodeEvent): string | null {
    switch (e.type) {
      case 'copy': {
        const text = this.files[e.file]
        if (text !== undefined && e.o !== undefined && e.o + e.chars <= text.length) {
          this.copies.set(e.copyId, {
            text: text.slice(e.o, e.o + e.chars),
            runs: sliceRuns(this.runsOf(e.file), e.o, e.chars),
          })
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
        const recalled = this.graveyard.recall(e.content)
        this.runs.set(e.file, e.content.length
          ? recalled ?? [{ n: e.content.length, kind: kindFor(e.cause.kind), seq: e.seq }]
          : [])
        return null
      }
      case 'file.delete': {
        if (this.files[e.file] !== e.content) return 'deleted content does not match file'
        this.graveyard.remember(e.content, [...this.runsOf(e.file)])
        delete this.files[e.file]
        this.runs.delete(e.file)
        this.past.delete(e.file)
        this.future.delete(e.file)
        return null
      }
      case 'file.rename': {
        if (this.files[e.file] === undefined || this.files[e.to] !== undefined) return 'rename does not fit files'
        this.files[e.to] = this.files[e.file]
        this.runs.set(e.to, [...this.runsOf(e.file)])
        delete this.files[e.file]
        this.runs.delete(e.file)
        for (const m of [this.past, this.future]) {
          const h = m.get(e.file)
          m.delete(e.file)
          if (h) m.set(e.to, h)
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

    const before = this.runsOf(file)
    if (cause === 'undo' || cause === 'redo') {
      // The edits an undo reverses are the newest applied ones whose earlier
      // state is exactly the text after it; a redo, the newest undone ones
      // whose later state is. Nothing matched: untraced.
      const from = (cause === 'undo' ? this.past : this.future).get(file) ?? []
      for (let k = 1; k <= Math.min(HISTORY_WALK, from.length); k++) {
        const s = from[from.length - k]
        if ((cause === 'undo' ? s.textBefore : s.textAfter) !== next) continue
        for (let j = 0; j < k; j++) {
          const moved = from.pop() as Snapshot
          if (cause === 'undo') this.future.set(file, (this.future.get(file) ?? []).concat([moved]))
          else this.pushPast(file, moved)
        }
        this.files[file] = next
        this.runs.set(file, [...(cause === 'undo' ? s.runsBefore : s.runsAfter)])
        return null
      }
    }
    // Remember everything this event removes first, so a move inside one
    // event (move line, drag) can inherit from its own removal.
    const removedHere = new Map<string, Run[]>()
    for (const c of changes) {
      if (!c.r) continue
      const runs = sliceRuns(before, c.o, c.r.length)
      removedHere.set(c.r, runs)
      this.graveyard.remember(c.r, runs)
    }

    const copy = pasteId ? this.copies.get(this.pasteCopy.get(pasteId) ?? '') : undefined
    const repeated = (c: Change): Run[] | undefined => {
      if (!repeats(cause, c.t)) return undefined
      const at = text.indexOf(c.t)
      if (at !== -1) return sliceRuns(before, at, c.t.length)
      for (const [path, other] of Object.entries(this.files)) {
        const j = path === file ? -1 : other.indexOf(c.t)
        if (j !== -1) return sliceRuns(this.runsOf(path), j, c.t.length)
      }
      return undefined
    }
    const inserted = (c: Change): Run[] => {
      if (!c.t) return []
      if (INHERITING.has(cause)) {
        // Moves match earlier removals of 4+ characters, so a formatter's "#"
        // or space is not mistaken for old text. An untraced undo or redo
        // takes nothing from other removals.
        const fromEarlier = cause !== 'undo' && cause !== 'redo' && c.t.length >= 4 ? this.graveyard.recall(c.t) : undefined
        const known = (copy && copy.text === c.t ? copy.runs : undefined) ?? removedHere.get(c.t) ?? fromEarlier ?? repeated(c)
        if (known) return known.map((r) => ({ ...r }))
      }
      return [{ n: c.t.length, kind: kindFor(cause), seq }]
    }

    // Splice highest offset first so earlier offsets stay valid.
    const order = changes.map((c, i) => ({ c, i })).sort((a, b) => b.c.o - a.c.o || b.i - a.i)
    let runs: Run[] = [...before]
    for (const { c } of order) runs = spliceRuns(runs, c.o, c.r.length, inserted(c))
    this.pushPast(file, { textBefore: text, runsBefore: [...before], textAfter: next, runsAfter: runs })
    this.future.delete(file)
    this.files[file] = next
    this.runs.set(file, runs)
    return null
  }

  private pushPast(file: string, s: Snapshot): void {
    const h = this.past.get(file) ?? []
    h.push(s)
    if (h.length > HISTORY_MAX) h.splice(0, h.length - HISTORY_KEEP)
    this.past.set(file, h)
  }
}


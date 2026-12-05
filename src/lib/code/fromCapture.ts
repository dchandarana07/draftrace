/**
 * Turns the workbench's capture stream (ide/src/capture) into coding events
 * the server will accept.
 *
 * The workbench has two copies of a file: the document open in an editor and
 * the saved file. The record has one: the text the student sees, which is the
 * open document when there is one and the saved file otherwise. This class
 * keeps that single copy (`files`) and guarantees that every event it returns
 * has already been applied to it with the same replay code the server runs,
 * so a batch built from its output always fits the server's files.
 *
 * Editor edits pass through with the editor's own ranges and a cause mapped
 * from what was captured. Everything else that changes a file (a document
 * reloaded from disk, unsaved changes discarded, a file written without an
 * editor) is recorded as the difference it made, labelled 'system' or
 * 'unknown', never as typing.
 *
 * DOM-free.
 */
import type { CaptureEvent, EditReason, TextChange } from '../../../ide/src/capture/types'
import { LIMITS, storedPath, utf8Length, validPath, workspaceBytes, type Cause, type Change, type CodeEvent, type FileMap, type Unsequenced } from './protocol'
import { applyEvent, diffAsChange } from './replay'
import { fileMap } from './origin'

type Out = Unsequenced<CodeEvent>
type EditCapture = Extract<CaptureEvent, { type: 'edit' }>

const AUTO_CLOSE: Record<string, string> = { '(': ')', '[': ']', '{': '}', '"': '"', "'": "'", '`': '`' }
/** Cursor commands that only remove text. */
const DELETE_COMMAND = /^(delete|editor\.action\.delete)/i
/** Cursor commands that add whitespace around a key press. */
const WHITESPACE_COMMAND = /^(tab|outdent|lineBreakInsert|editor\.action\.(indentLines|outdentLines|insertLine(After|Before)))$/
/** At most one 'untrusted input' note per this many ms. */
const UNTRUSTED_NOTE_MS = 10_000
const WHITESPACE = /^[ \t]*$/
/** The workbench's ConfigurationTarget values for defaults and in-memory values. */
const CONFIG_DEFAULT = 7
const CONFIG_MEMORY = 8
/** Text that reaches the record from a file it could not hold (too long, too many files, a
 *  name it cannot store): what happened to it meanwhile was not recorded. */
const UNRECORDED: Cause = { kind: 'unknown', detail: 'unrecorded file' }

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k)
const idSafe = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)

/** The cause of an editor edit, from the editor's reason and capture's own checks. */
export function causeOf(e: EditCapture): Cause {
  if (e.undoRedo) return { kind: e.undoRedo }
  const r: EditReason = e.reason
  if (e.isEolChange || r.source === 'eolChange') return { kind: 'system', detail: 'eol' }
  if (r.source === 'reloadFromDisk') return { kind: 'system', detail: 'reload' }
  if (r.source === 'cursor') {
    const by = r.detailedSource ?? ''
    switch (r.kind) {
      case 'type':
        if (by !== 'keyboard') return { kind: 'unknown', detail: `type:${by}`.slice(0, 200) }
        // Several characters from one input event, however the editor split them up.
        if (e.burst) return { kind: 'unknown', detail: 'several characters entered at once' }
        // Text an input method committed (keys it took are on record) is judged by
        // those keys first, whatever shape the commit had: more characters than
        // keys came from the input method, not from key presses.
        if (e.composition && (e.typed === 'exact' || e.typed === 'text-input')) return composedCause(e)
        if (e.typed === 'exact' || e.typed === 'auto-close' || e.typed === 'indent' || e.typed === 'reindent') return { kind: 'type' }
        // Part of what an input method entered while the student typed into it,
        // or one character with no key (an accent menu, an emoji). More than one
        // character at once without such keys is a burst (above): dictation, a
        // text replacement or a script, which look the same from here.
        if (e.typed === 'text-input') return composedCause(e)
        return { kind: 'unknown', detail: e.typed === 'mismatch' ? 'typing label, different text entered' : 'typing label, no key press' }
      case 'compositionType':
      case 'compositionEnd':
        // Firefox and Safari deliver dictation and text replacements as a composition no key was pressed in.
        return e.burst ? { kind: 'unknown', detail: 'several characters entered at once' } : composedCause(e)
      case 'paste':
        if (e.paste?.trusted === false) return { kind: 'unknown', detail: 'scripted paste' }
        return { kind: e.paste?.origin === 'internal' || e.paste?.origin === 'internal-by-text' ? 'paste.internal' : 'paste.external' }
      case 'cut':
        return { kind: 'cut' }
      case 'executeCommand':
      case 'executeCommands':
        if (by === 'editor.contrib.dragAndDrop') return { kind: 'drop' }
        if (DELETE_COMMAND.test(by) && e.changes.every((c) => c.text === '')) return { kind: 'delete', detail: by }
        if (WHITESPACE_COMMAND.test(by) && e.changes.every((c) => c.text.trim() === '')) return { kind: 'auto', detail: by }
        return { kind: 'tool', detail: by.slice(0, 200) || undefined }
      default:
        return { kind: 'unknown', detail: `cursor:${r.kind ?? ''}`.slice(0, 200) }
    }
  }
  if (r.source === 'suggest') return { kind: 'completion' }
  if (r.source === 'snippet') return { kind: 'snippet' }
  if (r.source === 'unknown' && r.name === 'formatEditsCommand') return { kind: 'tool', detail: 'format' }
  // Whatever removed text added none, so there is nothing to label.
  if (r.source === 'unknown' && r.name && e.changes.every((c) => c.text === '')) return { kind: 'delete', detail: r.name.slice(0, 200) }
  const detail = [r.source, r.name].filter(Boolean).join(':').slice(0, 200)
  return { kind: 'unknown', detail: detail || undefined }
}

/**
 * Text an input method put in while the student typed into it. It is typing when the keys the
 * input method took account for the characters (an input method spells what is keyed: several
 * keys per character, one for a dead key or a syllable). More characters than keys came from
 * the input method itself (a predicted phrase, a dictionary entry, whatever drives the
 * composition): an accepted suggestion, not key presses.
 */
function composedCause(e: EditCapture): Cause {
  if (e.composition && e.composition.chars > e.composition.keys) return { kind: 'completion', detail: 'input method' }
  return { kind: 'type.ime' }
}

/** True when changes are ordered from the end of the file to the start and do
 *  not touch, which is how the editor reports them and what lets the offsets
 *  be read as offsets into the file before the event. */
function descending(changes: readonly TextChange[]): boolean {
  for (let i = 1; i < changes.length; i++) {
    if (changes[i].offset + changes[i].length > changes[i - 1].offset || changes[i].offset === changes[i - 1].offset) return false
  }
  return true
}

function applySequential(text: string, changes: readonly TextChange[]): string {
  for (const c of changes) text = text.slice(0, c.offset) + c.text + text.slice(c.offset + c.length)
  return text
}

/** Splits what a key press produced into the part the student entered and the
 *  part the editor added (the closing bracket or quote). Returns null when the
 *  edit is not of that shape. `auto` offsets refer to the file after `typed`. */
function splitAutoClose(changes: readonly TextChange[], data: string | undefined): { typed: Change[]; auto: Change[] } | null {
  const close = data === undefined || !has(AUTO_CLOSE, data) ? undefined : AUTO_CLOSE[data]
  if (data === undefined || close === undefined) return null
  const parts = changes.map((c) => {
    if (c.text === data + close) return { c, typed: data, auto: close }
    if (c.text === data) return { c, typed: data, auto: '' }
    if (c.text === close) return { c, typed: '', auto: close }
    return null
  })
  if (parts.some((p) => p === null)) return null
  const typed: Change[] = []
  const auto: Change[] = []
  for (const p of parts as NonNullable<(typeof parts)[number]>[]) {
    if (p.typed !== '' || p.c.removed !== '') typed.push({ o: p.c.offset, r: p.c.removed, t: p.typed })
    if (p.auto !== '') {
      // Shift by what the typed parts of changes earlier in the file added.
      let shift = 0
      for (const q of parts as NonNullable<(typeof parts)[number]>[]) if (q.c.offset < p.c.offset) shift += q.typed.length - q.c.removed.length
      auto.push({ o: p.c.offset + p.typed.length + shift, r: '', t: p.auto })
    }
  }
  return auto.length && typed.length ? { typed, auto } : null
}

/**
 * Splits a key press the editor re-indented around (typed: 'reindent') into the key, as typed,
 * and the indentation the editor rewrote before it on that line, as added by the editor.
 * `auto` offsets refer to the file after `typed`. Changes of another shape pass as typed.
 */
function splitReindent(changes: readonly TextChange[], data: string | undefined): { typed: Change[]; auto: Change[] } | null {
  if (!data) return null
  const typed: Array<{ c: Change; from: number }> = []
  const pending: Array<{ at: number; r: string; t: string; from: number }> = []
  changes.forEach((c, i) => {
    const indent = c.text !== data && c.text.endsWith(data) ? c.text.slice(0, c.text.length - data.length) : null
    if (indent !== null && WHITESPACE.test(indent) && WHITESPACE.test(c.removed)) {
      typed.push({ c: { o: c.offset + c.removed.length, r: '', t: data }, from: i })
      if (indent !== c.removed) pending.push({ at: c.offset, r: c.removed, t: indent, from: i })
    } else if (c.length > 0 || c.text !== '') {
      typed.push({ c: { o: c.offset, r: c.removed, t: c.text }, from: i })
    }
  })
  if (!pending.length) return null
  // Shift each indentation by what the typed parts of other changes earlier in the file added.
  const auto = pending.map((p) => {
    let shift = 0
    for (const q of typed) if (q.from !== p.from && q.c.o < p.at) shift += q.c.t.length - q.c.r.length
    return { o: p.at + shift, r: p.r, t: p.t }
  })
  return { typed: typed.map((q) => q.c), auto }
}

/** Matching stretches (at least `min` long) of `a` and `b`, in order, found longest first. */
function matchingBlocks(a: string, b: string, min: number): Array<{ a: number; b: number; n: number }> {
  if (a.length < min || b.length < min || a.length * b.length > 250_000) return []
  let best = { a: 0, b: 0, n: 0 }
  let prev = new Uint16Array(b.length + 1)
  for (let i = 1; i <= a.length; i++) {
    const row = new Uint16Array(b.length + 1)
    for (let j = 1; j <= b.length; j++) {
      if (a.charCodeAt(i - 1) !== b.charCodeAt(j - 1)) continue
      row[j] = prev[j - 1] + 1
      if (row[j] > best.n) best = { a: i - row[j], b: j - row[j], n: row[j] }
    }
    prev = row
  }
  // A block never starts on the second half of a surrogate pair or ends on the
  // first: the changes between blocks would carry half a character each.
  const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff
  const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff
  if (best.n > 0 && isLow(a.charCodeAt(best.a))) best = { a: best.a + 1, b: best.b + 1, n: best.n - 1 }
  if (best.n > 0 && isHigh(a.charCodeAt(best.a + best.n - 1))) best = { ...best, n: best.n - 1 }
  if (best.n < min) return []
  const left = matchingBlocks(a.slice(0, best.a), b.slice(0, best.b), min)
  const right = matchingBlocks(a.slice(best.a + best.n), b.slice(best.b + best.n), min)
  return [...left, best, ...right.map((m) => ({ a: m.a + best.a + best.n, b: m.b + best.b + best.n, n: m.n }))]
}

/**
 * An editor command or a replace that rewrites a range often puts much of it back unchanged
 * (a regex replace adding a space, a formatter adding spaces around "="). Splits each change so
 * that text it puts back where it was is in no change: that text keeps its origin, and only
 * what is new is the command's. Kept: the common start and end of what was removed and
 * inserted, and any stretch of 4 or more characters of the removed text the change re-emits.
 * Returns the changes unchanged when splitting would not fit the record.
 */
/**
 * A change that only puts the same lines back in another order (Sort Lines, and any command
 * that reorders whole lines) as one change per line that moved: each removes the line that was
 * there and puts in the one that goes there. Every line it puts in is one this event removed,
 * so it keeps that line's origin (OriginTracker matches a move inside one event by its text).
 * Null when the change is not a reordering of its lines. Offsets are the file before the event;
 * the pieces are in the editor's order, end of file first, and never touch.
 */
function reorderedLines(c: Change): Change[] | null {
  if (c.r === c.t || c.r.length !== c.t.length || !c.r.includes('\n')) return null
  const before = c.r.split('\n')
  const after = c.t.split('\n')
  if (before.length !== after.length || before.length > LIMITS.editChanges) return null
  const a = [...before].sort()
  const b = [...after].sort()
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return null
  const pieces: Change[] = []
  let at = c.o
  for (let i = 0; i < before.length; i++) {
    if (before[i] !== after[i]) pieces.push({ o: at, r: before[i], t: after[i] })
    at += before[i].length + 1
  }
  // Two empty lines never differ, so no piece is empty; pieces are separated by line breaks.
  return pieces.reverse()
}

function keepUnchanged(changes: readonly Change[]): Change[] {
  const out: Change[] = []
  for (const c of changes) {
    if (!c.r || !c.t) {
      out.push(c)
      continue
    }
    const reordered = reorderedLines(c)
    if (reordered) {
      out.push(...reordered)
      continue
    }
    let p = 0
    const max = Math.min(c.r.length, c.t.length)
    while (p < max && c.r.charCodeAt(p) === c.t.charCodeAt(p)) p++
    let q = 0
    while (q < max - p && c.r.charCodeAt(c.r.length - 1 - q) === c.t.charCodeAt(c.t.length - 1 - q)) q++
    // Do not split a surrogate pair.
    const low = (s: string, i: number) => { const k = s.charCodeAt(i); return k >= 0xdc00 && k <= 0xdfff }
    while (p > 0 && (low(c.r, p) || low(c.t, p))) p--
    while (q > 0 && (low(c.r, c.r.length - q) || low(c.t, c.t.length - q))) q--
    const r = c.r.slice(p, c.r.length - q)
    const t = c.t.slice(p, c.t.length - q)
    const pieces: Change[] = []
    if (r.replace(/\s/g, '') === t.replace(/\s/g, '')) {
      // Only spacing changed (a formatter): every other character is put back.
      let i = 0
      let j = 0
      while (i < r.length || j < t.length) {
        if (i < r.length && j < t.length && r[i] === t[j]) {
          i++
          j++
          continue
        }
        const i0 = i
        const j0 = j
        while (i < r.length && /\s/.test(r[i]) && !(j < t.length && r[i] === t[j])) i++
        while (j < t.length && /\s/.test(t[j]) && !(i < r.length && r[i] === t[j])) j++
        if (i === i0 && j === j0) {
          // Both sides have spacing that does not line up character for character.
          while (i < r.length && /\s/.test(r[i])) i++
          while (j < t.length && /\s/.test(t[j])) j++
        }
        if (i === i0 && j === j0) {
          // Cannot happen when only spacing differs; never loop.
          pieces.length = 0
          pieces.push({ o: c.o + p, r, t })
          break
        }
        pieces.push({ o: c.o + p + i0, r: r.slice(i0, i), t: t.slice(j0, j) })
      }
    } else {
      let ra = 0
      let tb = 0
      for (const m of [...matchingBlocks(r, t, 4), { a: r.length, b: t.length, n: 0 }]) {
        if (m.a > ra || m.b > tb) pieces.push({ o: c.o + p + ra, r: r.slice(ra, m.a), t: t.slice(tb, m.b) })
        ra = m.a + m.n
        tb = m.b + m.n
      }
    }
    // The editor reports changes end of file first; keep that order.
    out.push(...pieces.reverse())
  }
  return out.length <= LIMITS.editChanges ? out : [...changes]
}

/** Length of the longest run of characters two short strings share. */
function sharedRun(a: string, b: string): number {
  a = a.slice(0, 2000)
  b = b.slice(0, 2000)
  let best = 0
  let prev = new Uint16Array(b.length + 1)
  for (let i = 1; i <= a.length; i++) {
    const row = new Uint16Array(b.length + 1)
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        row[j] = prev[j - 1] + 1
        if (row[j] > best) best = row[j]
      }
    }
    prev = row
  }
  return best
}

/** A line-ending switch as one small change per line break, so the rest of
 *  each line keeps its origin. */
function eolChanges(before: string, after: string): Change[] | null {
  const toCrlf = after.length > before.length
  const changes: Change[] = []
  for (let i = before.length - 1; i >= 0; i--) {
    if (before[i] !== '\n') continue
    const crlf = i > 0 && before[i - 1] === '\r'
    if (toCrlf && !crlf) changes.push({ o: i, r: '', t: '\r' })
    else if (!toCrlf && crlf) changes.push({ o: i - 1, r: '\r', t: '' })
  }
  if (changes.length === 0 || changes.length > LIMITS.editChanges) return null
  return changes
}

/**
 * When `before` and `after` differ only in line endings (\r\n against \n), one change per line
 * break that differs; null otherwise, or when there are more than an edit may carry.
 */
export function lineEndingChanges(before: string, after: string): Change[] | null {
  if (before === after || before.replace(/\r\n/g, '\n') !== after.replace(/\r\n/g, '\n')) return null
  const changes: Change[] = []
  let i = 0
  let j = 0
  while (i < before.length || j < after.length) {
    if (before[i] === after[j]) {
      i++
      j++
    } else if (before[i] === '\r' && before[i + 1] === '\n' && after[j] === '\n') {
      changes.push({ o: i, r: '\r', t: '' })
      i++
    } else if (after[j] === '\r' && after[j + 1] === '\n' && before[i] === '\n') {
      changes.push({ o: i, r: '', t: '\r' })
      j++
    } else return null
    if (changes.length > LIMITS.editChanges) return null
  }
  return changes.length ? changes.reverse() : null
}

/** A stretch of pasted text in a document, by offsets in its current text. */
type PastedSpan = { start: number; end: number; pasteId: string; origin: 'internal' | 'external' }

export class CaptureAdapter {
  /** The record's copy of the workspace, identical to what the server holds
   *  once every returned event has been accepted. */
  readonly files: FileMap
  /** Things that should not happen; kept for diagnostics, never thrown. */
  readonly problems: string[] = []

  private disk = new Map<string, string>()
  /** Text of documents open in an editor. */
  private docs = new Map<string, string>()
  /** Documents whose file was deleted or renamed away while still open. */
  private stale = new Map<string, string>()
  /** Text last seen at a path before it was deleted or renamed away. */
  private former = new Map<string, string>()
  /** Paths whose workbench text the record cannot hold as it is (too long, too many files, a
   *  name it cannot store). The record keeps its last copy, if it has one, until it can again. */
  private outside = new Set<string>()
  /** Pasted text in documents the record is out of step with (see `outside`), as ranges of the
   *  document's text, so that when the file rejoins the record that text still arrives as a paste. */
  private pastedOutside = new Map<string, PastedSpan[]>()
  /** UTF-8 bytes of `files` together; the server refuses a workspace past LIMITS.workspaceBytes. */
  private bytes = 0
  private pasteIds = new Map<number, string>()
  /** Pastes into the find, replace and search boxes, by capture seq: their
   *  text can reach a file through a replace. */
  private inputPastes = new Map<number, { text: string; pasteId?: string }>()
  private pasteCounter = 0
  private focused = true
  private visible = true
  private untrusted = { count: 0, since: 0 }
  private out: Out[] = []
  private ts = 0

  /**
   * @param start the attempt's files as the server holds them
   * @param sid short id unique to this page load; makes paste and copy ids unique across reloads
   */
  constructor(start: FileMap, private readonly sid: string) {
    this.files = fileMap(start)
    this.bytes = workspaceBytes(this.files)
    for (const [p, t] of Object.entries(start)) this.disk.set(p, t)
  }

  /** Feeds one capture event; returns the coding events it stands for, in
   *  order, already applied to `files`. */
  push(e: CaptureEvent): Out[] {
    this.out = []
    this.ts = e.t
    switch (e.type) {
      case 'session.start':
        this.emit({ type: 'meta', ts: this.ts, info: { kind: 'session', library: e.library.slice(0, 200), userAgent: e.userAgent.slice(0, 400) } })
        break
      case 'doc.open':
        if (e.path.startsWith('untitled:')) break
        this.stale.delete(e.path)
        this.pastedOutside.delete(e.path)
        this.docs.set(e.path, e.text)
        this.sync(e.path, { kind: 'system', detail: 'load' })
        break
      case 'doc.close':
        this.stale.delete(e.path)
        this.pastedOutside.delete(e.path)
        if (this.docs.delete(e.path)) this.sync(e.path, { kind: 'system', detail: 'discard' })
        break
      case 'edit':
        this.edit(e)
        break
      case 'fs.write': {
        const before = this.disk.get(e.path)
        this.disk.set(e.path, e.text)
        if (this.stale.get(e.path) === e.text) {
          this.docs.set(e.path, e.text)
          this.stale.delete(e.path)
        }
        const restored = before === undefined && e.text !== '' && this.former.get(e.path) === e.text
        // A document still open under this name, saved back after its file was renamed or deleted.
        const saved = before === undefined && this.docs.get(e.path) === e.text
        this.sync(e.path, before === undefined
          ? e.text === '' ? { kind: 'tool', detail: 'new file' }
            : restored ? { kind: 'system', detail: 'restore' }
            : saved ? { kind: 'system', detail: 'save' }
            : { kind: 'unknown', detail: 'file created with content' }
          : { kind: 'unknown', detail: 'file written without an editor' })
        break
      }
      case 'fs.rename':
        for (const [from, to] of e.movedFiles) this.rename(from, to)
        break
      case 'fs.delete':
        for (const p of e.removedFiles) {
          const doc = this.docs.get(p)
          if (doc !== undefined) {
            this.stale.set(p, doc)
            this.docs.delete(p)
          }
          if (has(this.files, p)) this.former.set(p, this.files[p])
          this.disk.delete(p)
          this.sync(p, { kind: 'system' })
        }
        break
      case 'clipboard.copy': {
        if (!e.path || !has(this.files, e.path)) break
        // On Windows the clipboard gets CRLF line breaks; the file and a later paste have the file's own.
        const copied = e.crlf ? e.text.replace(/\r\n/g, '\n') : e.text
        const o = this.copyOffset(e, copied, this.files[e.path])
        this.emit({
          type: 'copy', ts: this.ts, file: e.path, copyId: this.copyId(e.copyId), chars: copied.length,
          ...(o !== undefined ? { o } : {}), ...(e.op === 'cut' ? { cut: true } : {}),
        })
        break
      }
      case 'clipboard.paste': {
        if (!e.path && (e.target === 'find-widget' || e.target === 'search')) {
          this.inputPastes.set(e.seq, { text: e.text })
          if (this.inputPastes.size > 50) this.inputPastes.delete(this.inputPastes.keys().next().value as number)
        }
        if (!e.path || !has(this.files, e.path)) break
        const pasteId = `${this.sid}-p${++this.pasteCounter}`
        this.pasteIds.set(e.seq, pasteId)
        const internal = e.origin === 'internal' || e.origin === 'internal-by-text'
        this.emit({
          type: 'paste', ts: this.ts, file: e.path, pasteId, origin: internal ? 'internal' : 'external', chars: e.text.length,
          ...(internal && e.copyId ? { copyId: this.copyId(e.copyId) } : {}),
        })
        break
      }
      case 'focus':
        if (e.visible !== this.visible) this.emit({ type: 'attention', ts: this.ts, state: e.visible ? 'visible' : 'hidden' })
        if (e.focused !== this.focused) this.emit({ type: 'attention', ts: this.ts, state: e.focused ? 'focus' : 'blur' })
        this.visible = e.visible
        this.focused = e.focused
        break
      case 'dom.untrusted':
        // Browser extensions can dispatch these constantly; note them without flooding the record.
        if (this.untrusted.count === 0 || e.t - this.untrusted.since >= UNTRUSTED_NOTE_MS) {
          this.emit({ type: 'meta', ts: this.ts, info: { kind: 'scripted-input', event: e.eventType.slice(0, 64), earlier: this.untrusted.count } })
          this.untrusted = { count: 0, since: e.t }
        }
        this.untrusted.count++
        break
      case 'config.change':
        // A default the workbench registers as it loads a feature (window.newWindowProfile) or an
        // in-memory value is not a setting the student changed.
        if (e.source === CONFIG_DEFAULT || e.source === CONFIG_MEMORY) break
        this.emit({ type: 'meta', ts: this.ts, info: { kind: 'settings', keys: e.keys.join(' ').slice(0, 500) } })
        break
      case 'capture.degraded':
        this.emit({ type: 'meta', ts: this.ts, info: { kind: 'capture-degraded', detail: e.detail.slice(0, 500) } })
        break
      case 'capture.integrityError':
        this.emit({ type: 'meta', ts: this.ts, info: { kind: 'capture-integrity', file: e.path.slice(0, 200) } })
        break
      default:
        break
    }
    return this.out
  }

  /** The text the record should hold for `path`: undefined for no file, null for a file the
   *  record cannot hold (with why). */
  private wanted(path: string): string | undefined | { why: string } {
    if (!this.disk.has(path)) return undefined
    const text = this.docs.get(path) ?? (this.disk.get(path) as string)
    const held = has(this.files, path)
    // A file the record holds keeps the name it has; a new one needs a name the record accepts.
    if (held ? !storedPath(path) : !validPath(path)) return { why: 'a name the record cannot store' }
    if (text.length > LIMITS.fileChars) return { why: 'longer than the record can hold' }
    if (!held && Object.keys(this.files).length >= LIMITS.files) return { why: 'more files than the record can hold' }
    const growth = utf8Length(text) - (held ? utf8Length(this.files[path]) : 0)
    if (growth > 0 && this.bytes + growth > LIMITS.workspaceBytes) return { why: 'the workspace is larger than the record can hold' }
    return text
  }

  /** Makes `files[path]` equal the workbench's text, recording the difference. */
  private sync(path: string, cause: Cause): void {
    const want = this.wanted(path)
    const have = has(this.files, path) ? this.files[path] : undefined
    if (want !== undefined && typeof want !== 'string') {
      // Keep the record's copy as it is; say once that this file is not being recorded.
      if (!this.outside.has(path)) {
        this.outside.add(path)
        this.emit({ type: 'meta', ts: this.ts, info: { kind: 'capture-degraded', detail: `not recorded while ${want.why}: ${path}`.slice(0, 500) } })
      }
      return
    }
    // Whatever text arrives from a file that was outside the record was not recorded getting there.
    const was = this.outside.delete(path)
    const spans = this.pastedOutside.get(path)
    this.pastedOutside.delete(path)
    if (want === have) return
    // Except a file that comes back with exactly the text the record last held at this path (a
    // typed file renamed to a name the record cannot store, then back): that is a restore.
    if (was && want !== undefined) cause = have === undefined && want !== '' && !spans?.length && this.former.get(path) === want ? { kind: 'system', detail: 'restore' } : UNRECORDED
    // Text pasted while the file was out of step arrives as the paste it was, not as unknown text.
    if (typeof want === 'string' && spans?.length && this.docs.get(path) === want && this.rejoinWithPastes(path, have, want, spans, cause)) return
    if (have === undefined) this.emit({ type: 'file.create', ts: this.ts, file: path, content: want as string, cause })
    else if (want === undefined) this.emit({ type: 'file.delete', ts: this.ts, file: path, content: have })
    // A difference in line endings only (a starter with mixed line breaks opened in the editor)
    // is one small change per line break, so the rest of each line keeps its origin.
    else this.emit({ type: 'edit', ts: this.ts, file: path, changes: lineEndingChanges(have, want) ?? diffAsChange(have, want), cause })
  }

  /**
   * Brings the record's copy of `path` (`have`, or no file) to `want` in two steps: first the
   * text that was not pasted, labelled `cause`, then each paste's surviving text, labelled as
   * that paste and linked to its paste record. Returns false (having emitted nothing that does
   * not fit) when that cannot be done; the caller then records the difference as one change.
   */
  private rejoinWithPastes(path: string, have: string | undefined, want: string, spans: readonly PastedSpan[], cause: Cause): boolean {
    const sorted = [...spans].sort((a, b) => a.start - b.start)
    let stripped = ''
    let at = 0
    for (const s of sorted) {
      if (s.start < at || s.end > want.length || s.end <= s.start) return false
      stripped += want.slice(at, s.start)
      at = s.end
    }
    stripped += want.slice(at)
    const files = fileMap(this.files)
    const plan: Out[] = []
    if (have === undefined) plan.push({ type: 'file.create', ts: this.ts, file: path, content: stripped, cause })
    // Text of the record's copy that is still there keeps its origin.
    else if (have !== stripped) plan.push({ type: 'edit', ts: this.ts, file: path, changes: lineEndingChanges(have, stripped) ?? keepUnchanged(diffAsChange(have, stripped)), cause })
    // Insert the pastes one paste record at a time, earliest in the file first.
    const pending = sorted.map((s) => ({ ...s, done: false }))
    for (const id of [...new Set(sorted.map((s) => s.pasteId))]) {
      const changes: Change[] = []
      for (const s of pending) {
        if (s.pasteId !== id) continue
        // Offset in the text as it is before this edit: what precedes it, less the pastes not in yet.
        let o = s.start
        for (const q of pending) if (!q.done && q.start < s.start) o -= q.end - q.start
        changes.push({ o, r: '', t: want.slice(s.start, s.end) })
      }
      for (const s of pending) if (s.pasteId === id) s.done = true
      const first = sorted.find((s) => s.pasteId === id) as PastedSpan
      plan.push({ type: 'edit', ts: this.ts, file: path, changes: changes.reverse(), cause: { kind: first.origin === 'internal' ? 'paste.internal' : 'paste.external', detail: 'unrecorded file' }, pasteId: id })
    }
    // Check the whole plan on a copy first, so a plan that does not fit leaves no trace.
    for (const ev of plan) if (applyEvent(files, { ...ev, seq: 1 } as CodeEvent)) return false
    if (files[path] !== want) return false
    for (const ev of plan) if (!this.emit(ev)) return false
    return true
  }

  /** Records the ranges a paste edit put into a document the record is out of step with. */
  private notePasted(path: string, changes: readonly TextChange[], pasteId: string, origin: 'internal' | 'external'): void {
    const list = this.pastedOutside.get(path) ?? []
    // Each change's text starts, in the document after the edit, where it starts before it plus
    // what the changes earlier in the document added.
    for (const c of changes) {
      if (!c.text) continue
      let start = c.offset
      for (const d of changes) if (d.offset < c.offset) start += d.text.length - d.length
      list.push({ start, end: start + c.text.length, pasteId, origin })
    }
    if (list.length) this.pastedOutside.set(path, list)
  }

  /** Moves the pasted ranges of an out-of-step document through an edit's changes (or forgets
   *  them when the edit's ranges cannot be followed). */
  private shiftPasted(path: string, e: EditCapture): void {
    const list = this.pastedOutside.get(path)
    if (!list) return
    if (e.isFlush || !descending(e.changes)) {
      this.pastedOutside.delete(path)
      return
    }
    let spans = list
    // Highest offset first: lower offsets still refer to the same text.
    for (const c of e.changes) {
      const end = c.offset + c.length
      const delta = c.text.length - c.length
      const next: PastedSpan[] = []
      for (const s of spans) {
        if (s.end <= c.offset) next.push(s)
        else if (s.start >= end) next.push({ ...s, start: s.start + delta, end: s.end + delta })
        else {
          if (s.start < c.offset) next.push({ ...s, end: c.offset })
          if (s.end > end) next.push({ ...s, start: end + delta, end: s.end + delta })
        }
      }
      spans = next
    }
    if (spans.length) this.pastedOutside.set(path, spans)
    else this.pastedOutside.delete(path)
  }

  private rename(from: string, to: string): void {
    const text = this.disk.get(from)
    if (text === undefined) return
    // A file the record did not hold (or held out of step) carries that with it.
    const unrecorded = this.outside.delete(from) || !has(this.files, from)
    if (has(this.files, from)) this.former.set(from, this.files[from])
    // An overwritten target goes first: the record cannot rename onto a file.
    if (this.disk.has(to)) {
      this.disk.delete(to)
      this.docs.delete(to)
      this.outside.delete(to)
      this.sync(to, { kind: 'system' })
    }
    this.disk.delete(from)
    this.disk.set(to, text)
    const doc = this.docs.get(from)
    const spans = this.pastedOutside.get(from)
    this.pastedOutside.delete(from)
    this.pastedOutside.delete(to)
    if (doc !== undefined) {
      // The editor reopens the document at the new path with the same text.
      this.docs.delete(from)
      this.docs.set(to, doc)
      this.stale.set(from, doc)
      if (spans) this.pastedOutside.set(to, spans)
    }
    if (has(this.files, from) && validPath(to)) this.emit({ type: 'file.rename', ts: this.ts, file: from, to })
    else this.sync(from, { kind: 'system' })
    if (unrecorded) this.outside.add(to)
    this.sync(to, { kind: 'system', detail: 'rename' })
  }

  private edit(e: EditCapture): void {
    const path = e.path
    if (path.startsWith('untitled:')) return
    const fromInput = this.replacePaste(e)
    const cause = fromInput?.cause ?? causeOf(e)
    if (!this.docs.has(path)) {
      // An editor still open on a file that was deleted or renamed away.
      const text = this.stale.get(path)
      if (text === undefined) {
        this.problems.push(`seq ${e.seq}: edit to a document that is not open (${path})`)
        return
      }
      const next = applySequential(text, e.changes)
      if (!this.disk.has(path)) {
        this.stale.set(path, next)
        return
      }
      this.stale.delete(path)
      this.docs.set(path, next)
      this.sync(path, cause.kind === 'system' ? cause : { kind: 'unknown', detail: 'editor reattached to file' })
      return
    }
    const before = this.docs.get(path) as string
    const after = applySequential(before, e.changes)
    this.docs.set(path, after)
    if (!has(this.files, path) || this.files[path] !== before) {
      // The record lost step with this file earlier (too large, bad name); try to rejoin. Text
      // pasted meanwhile is remembered, so that it rejoins as a paste.
      this.shiftPasted(path, e)
      const pasted = this.pasteOf(e, cause, fromInput, path)
      if (pasted && descending(e.changes) && !e.isFlush) this.notePasted(path, e.changes, pasted.id, pasted.origin)
      this.sync(path, { kind: 'unknown', detail: 'resync' })
      return
    }
    const raw = this.rawOf(e)
    const send = (changes: Change[], c: Cause, extra: { pasteId?: string } = {}): boolean => {
      if (changes.length === 0) return true
      return this.emit({ type: 'edit', ts: this.ts, file: path, changes, cause: c, raw, ...extra })
    }
    let ok: boolean
    let pasted: { id: string; origin: 'internal' | 'external' } | null = null
    if (cause.kind === 'system' && cause.detail === 'eol') {
      const changes = eolChanges(before, after)
      ok = changes !== null && send(changes, cause) && this.files[path] === after
    } else if (e.isFlush || cause.kind === 'system' || !descending(e.changes)) {
      // Whole-document replacements carry no useful ranges; record what actually changed.
      ok = send(diffAsChange(before, after), e.isFlush && cause.kind !== 'system' ? { kind: 'unknown', detail: 'document replaced' } : cause)
    } else {
      let changes = e.changes
        .filter((c) => c.length > 0 || c.text !== '')
        .map((c) => ({ o: c.offset, r: c.removed, t: c.text }))
      // Text an editor command or a replace puts back unchanged keeps its origin.
      if (cause.kind === 'tool' || fromInput) changes = keepUnchanged(changes)
      const split = cause.kind === 'type' && e.typed === 'auto-close' ? splitAutoClose(e.changes, e.input?.data) : null
      const reindent = cause.kind === 'type' && e.typed === 'reindent' ? splitReindent(e.changes, e.input?.data) : null
      if (split) {
        ok = send(split.typed, cause) && send(split.auto, { kind: 'auto', detail: 'closing pair' })
      } else if (reindent) {
        ok = send(reindent.typed, cause) && send(reindent.auto, { kind: 'auto', detail: 'indentation' })
      } else if (fromInput || cause.kind === 'paste.internal' || cause.kind === 'paste.external') {
        pasted = this.pasteOf(e, cause, fromInput, path, changes)
        ok = send(changes, cause, { pasteId: pasted?.id })
      } else {
        ok = send(changes, cause)
      }
    }
    if (!ok || this.files[path] !== after) {
      this.sync(path, { kind: 'unknown', detail: 'resync' })
      // A paste the record could not take (it made the file too long, say) is remembered while
      // the file is out of step, so the text that is left of it rejoins the record as a paste.
      if (pasted && this.outside.has(path)) this.notePasted(path, e.changes, pasted.id, pasted.origin)
    }
  }

  /** The paste record of a paste edit (created when there is none yet), or null for any other edit. */
  private pasteOf(e: EditCapture, cause: Cause, fromInput: { seq: number } | null, path: string, changes?: readonly Change[]): { id: string; origin: 'internal' | 'external' } | null {
    // A paste record names its file; a name the record cannot store gets none.
    if ((cause.kind !== 'paste.internal' && cause.kind !== 'paste.external') || !storedPath(path)) return null
    const origin = cause.kind === 'paste.internal' ? 'internal' : 'external'
    if (fromInput) return { id: this.inputPasteId(fromInput.seq, path, origin === 'internal'), origin }
    const inserted = changes ?? e.changes.map((c) => ({ o: c.offset, r: c.removed, t: c.text }))
    return { id: this.pasteIdFor(e, cause.kind, inserted), origin }
  }

  /** The id of the paste record for a paste edit, creating the record when the
   *  browser fired no paste event (palette and context-menu paste). */
  private pasteIdFor(e: EditCapture, kind: 'paste.internal' | 'paste.external', changes: readonly Change[]): string {
    const known = e.paste?.pasteSeq !== undefined ? this.pasteIds.get(e.paste.pasteSeq) : undefined
    if (known) {
      this.pasteIds.delete(e.paste?.pasteSeq as number)
      return known
    }
    const pasteId = `${this.sid}-p${++this.pasteCounter}`
    this.emit({
      type: 'paste', ts: this.ts, file: e.path, pasteId, origin: kind === 'paste.internal' ? 'internal' : 'external',
      chars: changes.reduce((n, c) => n + c.t.length, 0),
      ...(kind === 'paste.internal' && e.paste?.copyId ? { copyId: this.copyId(e.paste.copyId) } : {}),
    })
    return pasteId
  }

  /**
   * A replace whose replacement text was pasted into the Replace box is a
   * paste that took a detour. Capture lists every paste into the box since it
   * was last empty; the edit counts as one when what it inserts still shares
   * most of its text with one of them (the student may have edited the box).
   */
  private replacePaste(e: EditCapture): { cause: Cause; seq: number } | null {
    if (e.undoRedo || !e.replace || !e.inputPaste?.length) return null
    const text = e.replace.text
    for (const p of [...e.inputPaste].reverse()) {
      const pasted = this.inputPastes.get(p.pasteSeq)?.text
      if (pasted === undefined || text.length === 0) continue
      if (sharedRun(text, pasted) < Math.max(4, Math.ceil(text.length / 2)) && text !== pasted) continue
      const internal = p.origin === 'internal' || p.origin === 'internal-by-text'
      return { cause: { kind: internal ? 'paste.internal' : 'paste.external', detail: 'find and replace' }, seq: p.pasteSeq }
    }
    return null
  }

  /** One paste record per paste into the Replace box, however many replaces use it. */
  private inputPasteId(seq: number, file: string, internal: boolean): string {
    const entry = this.inputPastes.get(seq) as { text: string; pasteId?: string }
    if (!entry.pasteId) {
      entry.pasteId = `${this.sid}-p${++this.pasteCounter}`
      this.emit({ type: 'paste', ts: this.ts, file, pasteId: entry.pasteId, origin: internal ? 'internal' : 'external', chars: entry.text.length })
    }
    return entry.pasteId
  }

  private copyId(id: string): string {
    return idSafe(id.startsWith('local-') ? `${this.sid}-${id}` : id)
  }

  /** Where the copied text sat in the file, when it was one stretch of it.
   *  Capture reports the position; it is used only if the text is really there. */
  private copyOffset(e: Extract<CaptureEvent, { type: 'clipboard.copy' }>, copied: string, text: string): number | undefined {
    if (e.sourceMismatch || copied === '') return undefined
    if (typeof e.offset === 'number') return text.slice(e.offset, e.offset + copied.length) === copied ? e.offset : undefined
    // A copy from several cursors has no single position unless its text happens to occur exactly once.
    const first = text.indexOf(copied)
    return first !== -1 && text.indexOf(copied, first + 1) === -1 ? first : undefined
  }

  /** What the editor and the browser said about an edit, kept so the label can be re-derived. */
  private rawOf(e: EditCapture): unknown {
    return {
      reason: e.reason,
      ...(e.typed ? { typed: e.typed } : {}),
      ...(e.input ? { input: { type: e.input.type, detail: e.input.detail, ageMs: e.input.ageMs, sameTask: e.input.sameTask } } : {}),
      ...(e.command ? { command: e.command.id } : {}),
      ...(e.paste ? { paste: e.paste.origin } : {}),
      ...(e.burst ? { burst: true } : {}),
      ...(e.composition ? { composition: { keys: e.composition.keys, chars: e.composition.chars } } : {}),
      ...(e.replace ? { replace: e.replace.target } : {}),
    }
  }

  /** Applies `ev` to `files` and queues it; a refused event is dropped and noted. */
  private emit(ev: Out): boolean {
    // The server refuses an event that grows the workspace past what the runner accepts.
    const growth = ev.type === 'edit' ? ev.changes.reduce((n, c) => n + utf8Length(c.t) - utf8Length(c.r), 0)
      : ev.type === 'file.create' ? utf8Length(ev.content) : ev.type === 'file.delete' ? -utf8Length(ev.content) : 0
    if (growth > 0 && this.bytes + growth > LIMITS.workspaceBytes) {
      this.problems.push(`${ev.type}: workspace too large`)
      return false
    }
    const reason = applyEvent(this.files, { ...ev, seq: 1 } as CodeEvent)
    if (reason) {
      this.problems.push(`${ev.type}: ${reason}`)
      return false
    }
    this.bytes += growth
    this.out.push(ev)
    return true
  }
}

/**
 * Builds realistic coding attempts for the preview page and tests by driving
 * the real capture adapter (src/lib/code/fromCapture.ts) the way the
 * workbench does: key presses with their input evidence, auto-closed
 * brackets, Enter with indentation, pastes with their clipboard events,
 * accepted suggestions, undo, copy and paste inside the workspace. Runs,
 * notes and window focus are added as the IDE adds them. Every event goes
 * through the same code the server runs, so a fixture that builds is a
 * record the server would have accepted.
 *
 * Deterministic: a seeded generator drives every random choice.
 */
import type { CaptureEvent, EditReason, InputEvidence, TextChange, TypedMatch, PasteLink } from '../../../ide/src/capture/types'
import { CaptureAdapter } from '../../lib/code/fromCapture'
import { eventProblem, WORKSPACE_FACTS, type Cause, type CodeEvent, type FileMap, type NoteEvent, type RunEndEvent, type Unsequenced, type WorkspaceFact } from '../../lib/code/protocol'
import type { LateArrival, LateArrivals } from '../../lib/code/summary'
import { RUN_OUTPUT_LIMITS } from '../../lib/code/runUpload'
import type { AttemptRecord, CodeLanguage, CodeTest } from '../types'

const KEY: EditReason = { source: 'cursor', kind: 'type', detailedSource: 'keyboard' }
const PASTE: EditReason = { source: 'cursor', kind: 'paste', detailedSource: 'keyboard' }
const DELETE_LEFT: EditReason = { source: 'cursor', kind: 'executeCommands', detailedSource: 'deleteLeft' }
const SUGGEST: EditReason = { source: 'suggest' }
const FORMAT: EditReason = { source: 'unknown', name: 'formatEditsCommand' }
const PAIRS: Record<string, string> = { '(': ')', '[': ']', '{': '}', '"': '"' }

type Loose = { type: CaptureEvent['type'] } & Record<string, unknown>

export function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export type SimOptions = {
  seed?: number
  /** Client clock at the first event. */
  start?: number
  /** Mean ms between key presses. */
  keyMs?: number
}

export class Sim {
  readonly events: CodeEvent[] = []
  readonly receivedAt: number[] = []
  readonly runOutputs: Array<{ runId: string; output: unknown }> = []
  /** Editor's view of each open document. */
  private docs: Record<string, string> = {}
  private cursor: Record<string, number> = {}
  /** Closers the editor inserted that the next key press may type over. */
  private pending: Record<string, number[]> = {}
  private adapter: CaptureAdapter
  private cseq = 0
  private runCounter = 0
  private copyCounter = 0
  private loads = 1
  t: number
  readonly random: () => number
  private keyMs: number
  /** Server receipt clock offset and the next batch boundary. */
  private recvDelay = 600
  private offlineUntil = 0
  /** Shift applied to the client clock (a wrong or changed system clock). */
  private clockShift = 0

  constructor(readonly starter: FileMap, opts: SimOptions = {}) {
    this.random = rng(opts.seed ?? 1)
    this.t = opts.start ?? Date.UTC(2026, 10, 10, 14, 0, 0)
    this.keyMs = opts.keyMs ?? 170
    this.adapter = new CaptureAdapter(starter, 'pv')
    this.capture({ type: 'session.start', root: '/workspace', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) Chrome/131.0', library: 'code-oss' })
    for (const p of Object.keys(starter)) this.open(p)
  }

  /* ─────────── plumbing ─────────── */

  private emitOut(evs: Array<Unsequenced<CodeEvent>>): CodeEvent[] {
    const out: CodeEvent[] = []
    for (const ev of evs) {
      const full = { ...ev, seq: this.events.length + 1, ts: ev.ts + this.clockShift } as CodeEvent
      const problem = eventProblem(full)
      if (problem) throw new Error(`fixture built a bad event (${problem}): ${JSON.stringify(full).slice(0, 200)}`)
      this.events.push(full)
      const real = ev.ts
      const recv = this.offlineUntil > real ? this.offlineUntil + 400 : real + this.recvDelay
      this.receivedAt.push(Math.max(recv, this.receivedAt[this.receivedAt.length - 1] ?? 0))
      out.push(full)
    }
    return out
  }

  private capture(e: Loose): CodeEvent[] {
    const got = this.adapter.push({ ...e, seq: ++this.cseq, t: this.t } as CaptureEvent)
    if (this.adapter.problems.length) throw new Error(`capture adapter problem: ${this.adapter.problems.join('; ')}`)
    return this.emitOut(got)
  }

  private direct(ev: Unsequenced<CodeEvent>): CodeEvent {
    return this.emitOut([ev])[0]
  }

  /** Advances the client clock. */
  wait(ms: number): this {
    this.t += Math.max(0, Math.round(ms))
    return this
  }

  private jitter(mean: number): number {
    const r = this.random()
    // Mostly near the mean, now and then a longer hesitation.
    return r < 0.04 ? mean * (4 + this.random() * 12) : mean * (0.45 + r * 1.1)
  }

  /** Files as the record holds them now. */
  get files(): FileMap {
    return { ...this.adapter.files }
  }

  text(path: string): string {
    return this.docs[path] ?? ''
  }

  private edit(path: string, changes: Array<[number, number, string]>, reason: EditReason, more: Record<string, unknown> = {}): CodeEvent[] {
    let text = this.docs[path]
    const full: TextChange[] = changes.map(([offset, length, inserted]) => {
      const c = { offset, length, range: [1, 1, 1, 1] as [number, number, number, number], text: inserted, removed: text.slice(offset, offset + length) }
      text = text.slice(0, offset) + inserted + text.slice(offset + length)
      return c
    })
    this.docs[path] = text
    return this.capture({ type: 'edit', path, versionId: 2, reason, isFlush: false, isEolChange: false, eol: '\n', changes: full, input: null, ...more })
  }

  private input(data?: string, detail?: string): InputEvidence {
    return { type: data !== undefined ? 'beforeinput' : 'keydown', data, detail, ageMs: 0, sameTask: true }
  }

  /* ─────────── what a student does ─────────── */

  open(path: string): this {
    this.docs[path] = this.adapter.files[path] ?? ''
    this.cursor[path] ??= this.docs[path].length
    this.pending[path] = []
    this.capture({ type: 'doc.open', path, text: this.docs[path], eol: '\n', versionId: 1 })
    return this
  }

  /** Creates an empty file the way the explorer does, then opens it. */
  newFile(path: string): this {
    this.capture({ type: 'fs.write', path, created: true, size: 0, text: '' })
    this.cursor[path] = 0
    return this.open(path)
  }

  rename(from: string, to: string): this {
    this.capture({ type: 'fs.rename', from, to, isDirectory: false, movedFiles: [[from, to]] })
    this.docs[to] = this.docs[from]
    this.cursor[to] = this.cursor[from]
    this.pending[to] = []
    delete this.docs[from]
    return this
  }

  focusFile(path: string): this {
    this.direct({ type: 'active', ts: this.t, file: path })
    return this
  }

  moveTo(path: string, offset: number): this {
    this.cursor[path] = Math.max(0, Math.min(offset, this.docs[path].length))
    this.pending[path] = []
    return this
  }

  moveToEnd(path: string): this {
    return this.moveTo(path, this.docs[path].length)
  }

  /** Puts the cursor right after the first occurrence of `marker`. */
  moveAfter(path: string, marker: string): this {
    const at = this.docs[path].indexOf(marker)
    if (at < 0) throw new Error(`marker not found: ${marker}`)
    return this.moveTo(path, at + marker.length)
  }

  /**
   * Types `text` key by key at the cursor. Enter carries the next line's
   * indentation (the editor indents), openers are auto-closed and their
   * closers typed over, as in the real editor.
   */
  type(path: string, text: string, keyMs = this.keyMs): this {
    let i = 0
    while (i < text.length) {
      const ch = text[i]
      const at = this.cursor[path]
      const doc = this.docs[path]
      this.wait(this.jitter(keyMs))
      const pend = this.pending[path]
      if (pend.length && pend[pend.length - 1] === at && doc[at] === ch && (ch === ')' || ch === ']' || ch === '}' || ch === '"')) {
        // Typing over the closer the editor already added: no edit.
        pend.pop()
        this.cursor[path] = at + 1
        i++
        continue
      }
      if (ch === '\n') {
        let j = i + 1
        while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++
        const indent = text.slice(i + 1, j)
        this.edit(path, [[at, 0, '\n' + indent]], KEY, { typed: 'indent' as TypedMatch, input: this.input(undefined, 'Enter') })
        this.shiftPending(path, at, 1 + indent.length)
        this.cursor[path] = at + 1 + indent.length
        i = j
        continue
      }
      const close = PAIRS[ch]
      const nextIsWordy = /[A-Za-z0-9_]/.test(doc[at] ?? '')
      if (close && !nextIsWordy && !(ch === '"' && pend.length && doc[at] === '"')) {
        this.edit(path, [[at, 0, ch + close]], KEY, { typed: 'auto-close' as TypedMatch, input: this.input(ch) })
        this.shiftPending(path, at, 2)
        this.pending[path].push(at + 1)
        this.cursor[path] = at + 1
        i++
        continue
      }
      this.edit(path, [[at, 0, ch]], KEY, { typed: 'exact' as TypedMatch, input: this.input(ch) })
      this.shiftPending(path, at, 1)
      this.cursor[path] = at + 1
      i++
    }
    return this
  }

  private shiftPending(path: string, at: number, by: number): void {
    this.pending[path] = this.pending[path].map((p) => (p >= at ? p + by : p))
  }

  /** Backspace `count` times. */
  backspace(path: string, count: number, keyMs = this.keyMs * 0.8): this {
    for (let k = 0; k < count && this.cursor[path] > 0; k++) {
      this.wait(this.jitter(keyMs))
      const at = this.cursor[path] - 1
      this.edit(path, [[at, 1, '']], DELETE_LEFT, { input: this.input(undefined, 'Backspace') })
      this.cursor[path] = at
      this.pending[path] = []
    }
    return this
  }

  /** Selects [from, to) and deletes it with one key. */
  deleteRange(path: string, from: number, to: number): this {
    this.wait(this.jitter(this.keyMs * 3))
    this.edit(path, [[from, to - from, '']], DELETE_LEFT, { input: this.input(undefined, 'Backspace') })
    this.cursor[path] = from
    this.pending[path] = []
    return this
  }

  /** Deletes the first occurrence of `snippet`. */
  deleteText(path: string, snippet: string): this {
    const at = this.docs[path].indexOf(snippet)
    if (at < 0) throw new Error(`text not found: ${snippet}`)
    return this.deleteRange(path, at, at + snippet.length)
  }

  /** Pastes clipboard text that was not copied in this workspace. Returns the edit's seq. */
  pasteExternal(path: string, text: string): number {
    this.wait(this.jitter(900))
    const at = this.cursor[path]
    const pasteSeq = this.cseq + 1
    this.capture({ type: 'clipboard.paste', path, text, origin: 'external', mimeTypes: ['text/plain'], trusted: true })
    const link: PasteLink = { origin: 'external', trusted: true, pasteSeq }
    const out = this.edit(path, [[at, 0, text]], PASTE, { paste: link, input: this.input(undefined, 'v') })
    this.cursor[path] = at + text.length
    this.pending[path] = []
    return out.find((e) => e.type === 'edit')!.seq
  }

  /** A paste the browser reported as not coming from the user. */
  scriptedPaste(path: string, text: string): number {
    this.wait(this.jitter(400))
    const at = this.cursor[path]
    const out = this.edit(path, [[at, 0, text]], PASTE, { paste: { origin: 'external', trusted: false } as PasteLink })
    this.cursor[path] = at + text.length
    return out.find((e) => e.type === 'edit')!.seq
  }

  /** Copies [from, to) and pastes it at the cursor (inside the workspace). */
  copyPaste(fromPath: string, from: number, to: number, intoPath: string): number {
    const text = this.docs[fromPath].slice(from, to)
    const copyId = `local-${++this.copyCounter}`
    this.wait(this.jitter(700))
    this.capture({ type: 'clipboard.copy', op: 'copy', path: fromPath, text, copyId, trusted: true, offset: from })
    this.wait(this.jitter(900))
    const pasteSeq = this.cseq + 1
    this.capture({ type: 'clipboard.paste', path: intoPath, text, origin: 'internal', copyId, mimeTypes: ['text/plain'], trusted: true })
    const at = this.cursor[intoPath]
    const out = this.edit(intoPath, [[at, 0, text]], PASTE, { paste: { origin: 'internal', trusted: true, pasteSeq, copyId } as PasteLink })
    this.cursor[intoPath] = at + text.length
    return out.find((e) => e.type === 'edit')!.seq
  }

  /** Types `prefix`, then accepts a suggestion that completes it to `prefix + rest`. */
  complete(path: string, prefix: string, rest: string): this {
    this.type(path, prefix)
    this.wait(this.jitter(500))
    const at = this.cursor[path]
    this.edit(path, [[at, 0, rest]], SUGGEST, { input: this.input(undefined, 'Tab') })
    this.cursor[path] = at + rest.length
    this.pending[path] = []
    return this
  }

  /** Undo of the last deletion of `text` at `offset`. */
  undoInsert(path: string, offset: number, text: string): this {
    this.wait(this.jitter(600))
    this.edit(path, [[offset, 0, text]], KEY, { undoRedo: 'undo', input: this.input(undefined, 'z') })
    this.cursor[path] = offset + text.length
    return this
  }

  /** Format document: replaces `before` with `after` at its first occurrence. */
  format(path: string, before: string, after: string): this {
    const at = this.docs[path].indexOf(before)
    if (at < 0) throw new Error('format target not found')
    this.wait(this.jitter(800))
    this.edit(path, [[at, before.length, after]], FORMAT)
    return this
  }

  /** An edit the editor labelled as typing, with no key press behind it. */
  untrustedTyping(path: string, text: string): this {
    for (const ch of text) {
      this.wait(18)
      const at = this.cursor[path]
      this.edit(path, [[at, 0, ch]], KEY, { typed: 'no-input' as TypedMatch })
      this.cursor[path] = at + 1
    }
    return this
  }

  /** The whole document replaced in one go (an extension, a sync tool). */
  replaceDocument(path: string, text: string): this {
    this.wait(this.jitter(1000))
    const before = this.docs[path]
    this.docs[path] = text
    this.capture({
      type: 'edit', path, versionId: 3, reason: { source: 'setValue' }, isFlush: true, isEolChange: false, eol: '\n', input: null,
      changes: [{ offset: 0, length: before.length, range: [1, 1, 1, 1], text, removed: before }],
    })
    this.cursor[path] = text.length
    return this
  }

  untrustedDom(eventType: string): this {
    this.capture({ type: 'dom.untrusted', eventType })
    return this
  }

  degraded(detail: string): this {
    this.capture({ type: 'capture.degraded', detail })
    return this
  }

  away(ms: number, hidden = false): this {
    this.wait(400)
    this.capture({ type: 'focus', focused: false, visible: !hidden })
    this.wait(ms)
    this.capture({ type: 'focus', focused: true, visible: true })
    return this
  }

  /**
   * Closes the workspace tab and opens it again `gapMs` later, in a new page
   * load. Closing a tab reports blur, then hidden. `awayFirst`: the student
   * had left the window that long before closing it. A new page load starts
   * focused and visible; `capturesOpening` sends that state as capture does
   * now (it emits nothing when focused and visible, as the adapter only
   * records a change), and earlier versions sent nothing at all.
   */
  reopen(gapMs: number, opts: { awayFirst?: number; opensHidden?: boolean } = {}): this {
    this.wait(400)
    if (opts.awayFirst) {
      this.capture({ type: 'focus', focused: false, visible: true })
      this.wait(opts.awayFirst)
    } else this.capture({ type: 'focus', focused: false, visible: true })
    this.capture({ type: 'focus', focused: false, visible: false })
    this.wait(gapMs)
    this.adapter = new CaptureAdapter(this.files, `pv${++this.loads}`)
    this.capture({ type: 'session.start', root: '/workspace', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) Chrome/131.0', library: 'code-oss' })
    if (opts.opensHidden) this.capture({ type: 'focus', focused: false, visible: false })
    for (const p of Object.keys(this.adapter.files)) this.open(p)
    return this
  }

  /** A program run and its end, with uploaded output. */
  run(entry: string, language: CodeLanguage, result: {
    status?: RunEndEvent['status']; ms?: number; stdout?: string; stderr?: string; stdin?: string
    error?: { type: string; message: string; line?: number; file?: string; traceback?: string }
    tests?: Array<{ name: string; passed: boolean | null; hidden?: boolean; stdin?: string; expected?: string; actual?: string; note?: string }>
    /** Tests the run set out to run: by default every row; null leaves it out, as runs recorded before it did. */
    total?: number | null
  } = {}): this {
    const runId = `pv-r${++this.runCounter}`
    const tests = result.tests
    this.wait(this.jitter(700))
    this.direct({ type: 'run', ts: this.t, runId, language, entry, ...(tests ? { tests: true } : {}) })
    const ms = result.ms ?? Math.round(120 + this.random() * 600)
    this.wait(ms + 40)
    const status = result.status ?? (result.error ? 'error' : 'ok')
    const passed = tests?.filter((t) => t.passed === true).length
    const failed = tests?.filter((t) => t.passed === false).length
    const total = tests && result.total !== null ? result.total ?? tests.length : undefined
    this.direct({
      type: 'run.end', ts: this.t, runId, status, ms,
      ...(result.error ? { errorType: result.error.type, ...(result.error.line ? { errorLine: result.error.line } : {}), ...(result.error.file ? { errorFile: result.error.file } : {}) } : {}),
      ...(tests ? { passed, failed } : {}),
      ...(total !== undefined ? { total } : {}),
    })
    const streamOf = (s?: string) => ({ bytes: s?.length ?? 0, truncated: false, sha256: '', head: s ?? '', tail: '' })
    this.runOutputs.push({
      runId,
      output: {
        stdin: result.stdin ?? null,
        stdout: streamOf(result.stdout),
        stderr: streamOf(result.stderr),
        error: result.error ? { type: result.error.type, message: result.error.message, file: result.error.file ?? entry, line: result.error.line ?? null, column: null, traceback: result.error.traceback ?? null } : null,
        ...(tests ? { tests } : {}),
      },
    })
    return this
  }

  /**
   * A program run whose input got text in one piece (pasted into the terminal) and which wrote
   * files, as the workspace records it (ide/src/session/runs.ts and session.ts applyProgramFiles):
   * a 'program-input' note while it runs, then each file created empty and written, labelled
   * `cause` (the program's own writing unless the run's input says otherwise).
   */
  programRun(entry: string, language: CodeLanguage, opts: {
    input?: { text: string; origin?: 'external' | 'internal'; via?: 'paste' | 'command' | 'at-once' }
    writes: Array<{ path: string; text: string; cause?: Cause }>
  }): this {
    const runId = `pv-r${++this.runCounter}`
    this.wait(this.jitter(700))
    this.direct({ type: 'run', ts: this.t, runId, language, entry })
    if (opts.input) {
      this.wait(2_000)
      this.direct({ type: 'meta', ts: this.t, info: { kind: 'program-input', runId, chars: opts.input.text.replace(/[\r\n]/g, '').length, origin: opts.input.origin ?? 'external', via: opts.input.via ?? 'paste' } })
    }
    this.wait(300)
    this.direct({ type: 'run.end', ts: this.t, runId, status: 'ok', ms: 2_300 })
    const streamOf = (x?: string) => ({ bytes: x?.length ?? 0, truncated: false, sha256: '', head: x ?? '', tail: '' })
    this.runOutputs.push({ runId, output: { stdin: opts.input ? opts.input.text : null, stdout: streamOf(''), stderr: streamOf(''), error: null, files: { kept: opts.writes.map((w) => w.path), skipped: [] } } })
    for (const w of opts.writes) {
      const cause = w.cause ?? { kind: 'system', detail: 'run' }
      const relabel = (evs: Array<Unsequenced<CodeEvent>>) => evs.map((ev) => ((ev.type === 'edit' || ev.type === 'file.create') && ev.file === w.path ? ({ ...ev, cause } as Unsequenced<CodeEvent>) : ev))
      const exists = Object.prototype.hasOwnProperty.call(this.adapter.files, w.path)
      this.wait(30)
      if (!exists) this.emitOut(relabel(this.adapter.push({ type: 'fs.write', path: w.path, created: true, size: 0, text: '', seq: ++this.cseq, t: this.t } as CaptureEvent)))
      this.emitOut(relabel(this.adapter.push({ type: 'fs.write', path: w.path, created: false, size: w.text.length, text: w.text, seq: ++this.cseq, t: this.t } as CaptureEvent)))
    }
    return this
  }

  /** The student's note. `legacy` leaves out `by`, as records made before it existed do. */
  note(ref: number | undefined, kind: NoteEvent['kind'], text?: string, legacy = false): this {
    this.wait(this.jitter(6000))
    this.direct({ type: 'note', ts: this.t, ...(legacy ? {} : { by: 'student' as const }), ...(ref !== undefined ? { ref } : {}), kind, ...(text ? { text } : {}) })
    return this
  }

  /** A fact the workspace notes on its own about a paste, right after it. */
  workspaceNote(ref: number, fact: WorkspaceFact): this {
    this.wait(this.jitter(50))
    this.direct({ type: 'note', ts: this.t, by: 'workspace', fact, ref, kind: WORKSPACE_FACTS[fact].kind, text: WORKSPACE_FACTS[fact].text })
    return this
  }

  /** Events from here on reach the server only at `until` (client clock). */
  offline(untilMs: number): this {
    this.offlineUntil = untilMs
    return this
  }

  /** From here on the client clock reads `by` ms off. */
  shiftClock(by: number): this {
    this.clockShift = by
    return this
  }

  /** Assembles the response GET /record would give for this attempt. */
  record(meta: {
    id: string; title: string; studentName: string; language: CodeLanguage; entry: string
    tests?: CodeTest[]; viewer?: 'instructor' | 'student'; submitted?: 'student' | 'auto' | null; reflection?: string | null
    instructions?: string | null; deadlineMin?: number | null
    /** The assignment's close (server clock, ms). */
    lockAt?: number | null
    /** When the server sealed it (ms); by default just after the last event arrived. */
    sealedAt?: number
    /** The name was typed on the link (the default) or is an account's own. */
    nameTyped?: boolean
    sameBrowser?: AttemptRecord['sameBrowser']
  }): AttemptRecord {
    const files = this.files
    const first = this.events[0]?.ts ?? this.t
    const last = this.receivedAt[this.receivedAt.length - 1] ?? this.t
    const sealedAt = new Date(meta.sealedAt ?? last + 2_000).toISOString()
    const tests = meta.tests ?? []
    const viewer = meta.viewer ?? 'instructor'
    const deadline = meta.deadlineMin ? first + meta.deadlineMin * 60_000 : null
    return {
      ...this.recordBody(meta, { files, first, last, sealedAt, tests, viewer, deadline }),
      // As the server works it out (server/lib/codeAttempts.ts lateArrivals): by receipt time.
      late: { afterDeadline: this.lateAfter(deadline), afterClose: this.lateAfter(meta.lockAt ?? null) } satisfies LateArrivals,
      runOutputLimits: RUN_OUTPUT_LIMITS,
      nameTyped: meta.nameTyped ?? true,
      // Other students' names are for the instructor only.
      ...(meta.sameBrowser && viewer === 'instructor' ? { sameBrowser: meta.sameBrowser } : {}),
    }
  }

  /** Events received after `limit` (ms), as GET /record states them. */
  private lateAfter(limit: number | null): LateArrival | null {
    if (limit === null) return null
    const i = this.receivedAt.findIndex((r) => r > limit)
    if (i === -1) return null
    return { limit: new Date(limit).toISOString(), events: this.receivedAt.length - i, firstSeq: this.events[i].seq, firstReceivedAt: new Date(this.receivedAt[i]).toISOString() }
  }

  private recordBody(
    meta: Parameters<Sim['record']>[0],
    c: { files: FileMap; first: number; last: number; sealedAt: string; tests: CodeTest[]; viewer: 'instructor' | 'student'; deadline: number | null },
  ): AttemptRecord {
    const { files, first, last, sealedAt, tests, viewer } = c
    return {
      viewer,
      attempt: {
        id: meta.id,
        assignmentId: 'a-preview',
        startedAt: new Date(first - 1_000).toISOString(),
        lastSeenAt: new Date(last).toISOString(),
        submittedAt: meta.submitted ? sealedAt : null,
        deadlineAt: c.deadline !== null ? new Date(c.deadline).toISOString() : null,
        lastSeq: this.events.length,
        chain: 'preview',
      },
      assignment: { id: 'a-preview', title: meta.title, instructions: meta.instructions ?? null, lockAt: meta.lockAt ? new Date(meta.lockAt).toISOString() : null },
      config: {
        language: meta.language,
        entry: meta.entry,
        tests: viewer === 'student' ? tests.filter((t) => !t.hidden) : tests,
        settings: { runSeconds: 10, reflection: true },
      },
      studentName: meta.studentName,
      starter: this.starter,
      files,
      events: this.events,
      receivedAt: this.receivedAt,
      runs: this.runOutputs.map((r) => ({ ...r, reportedBy: 'student-browser' as const })),
      submission: meta.submitted
        ? { files, reflection: meta.reflection ?? null, autoSubmitted: meta.submitted === 'auto', createdAt: sealedAt }
        : null,
      serverNow: last + 60_000,
    }
  }
}

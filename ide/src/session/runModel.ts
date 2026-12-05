/**
 * The parts of running a program that are decisions, not plumbing: how a
 * runner result is recorded, whether a test passed, what a program-written
 * file may change. DOM-free, so it is unit-tested at the repository root.
 */
import { LIMITS, validPath, type Cause, type Change, type RunEndEvent } from '../../../src/lib/code/protocol'
import { applyChanges, diffAsChange } from '../../../src/lib/code/replay'
import type { RunnerError, RunnerStatus } from '../../../src/lib/code/testRun'

// Shared with the record page's instructor test run, so both judge a test the same way.
export type { RunnerError, RunnerStatus } from '../../../src/lib/code/testRun'
export { endWords, neverStarted, normalizeOutput, notStartedWords, outputMatches, testNote } from '../../../src/lib/code/testRun'

/** The record's run.end fields for one program run. Error details are the program's claims. */
export function runEndFields(status: RunnerStatus, error: RunnerError | null): Pick<RunEndEvent, 'status'> & Partial<Pick<RunEndEvent, 'errorType' | 'errorLine' | 'errorFile'>> {
  switch (status) {
    case 'ok': return { status: 'ok' }
    case 'stopped': return { status: 'stopped' }
    case 'timeout':
    case 'input-timeout': return { status: 'timeout' }
    case 'crashed': return { status: 'crashed' }
    case 'output-limit': return { status: 'error', errorType: 'Too much output' }
    case 'error': {
      const out: ReturnType<typeof runEndFields> = { status: 'error' }
      if (error?.type) out.errorType = error.type.slice(0, 200)
      if (error && typeof error.line === 'number' && Number.isSafeInteger(error.line) && error.line >= 0) out.errorLine = error.line
      if (error?.file && validPath(error.file)) out.errorFile = error.file
      return out
    }
  }
}

/** The run.end status of a test run, from each test's runner status. */
/**
 * A browser without JSPI (WebAssembly.Suspending) cannot pause a Python program to wait for typed
 * input: the runner then gives the program only the input it was handed (runner/src/frame.ts,
 * stdinMode 'batch'), and Run hands it none, so the first input() raises EOFError. What the
 * student is told in the terminal as such a run starts, and what the record says beside that
 * run's EOFError, so it does not read as a mistake in the code. Such a run is also noted in the
 * record itself (meta 'no-typed-input' with its runId), which the record page's stated limits
 * read, so the context survives when the run's output is not kept. Chrome and Microsoft Edge have it.
 */
export const NO_TYPED_INPUT_WORDS = 'This browser cannot pass typed input to a Python program: if your program calls input(), it gets no text and stops with EOFError. To type input, open this assignment in an up-to-date Chrome or Microsoft Edge.'
export const NO_TYPED_INPUT_DETAIL = 'This browser could not pass typed input to Python programs, so input() received nothing: an EOFError at input() here comes from the browser, not from a mistake in the code.'
/** The result line in the terminal of such a run that ended with EOFError (the notice printed as
 *  the run started may have scrolled out of the terminal by then), and the status beside Run
 *  (short enough for its width). */
export function noTypedInputEnd(words: string): string {
  return `${words.replace(/\.$/, '')}: this browser cannot pass typed input.`
}
export const NO_TYPED_INPUT_STATUS = 'EOFError: no typed input in this browser'
/** Run (no input handed over) of a Python program started without typed input: say so. */
export function noTypedInput(language: string, stdinMode: string | undefined): boolean {
  return language === 'python' && stdinMode === 'batch'
}

export function testRunStatus(statuses: readonly RunnerStatus[], stoppedByStudent: boolean): RunEndEvent['status'] {
  if (stoppedByStudent) return 'stopped'
  if (statuses.some((s) => s === 'timeout' || s === 'input-timeout')) return 'timeout'
  if (statuses.some((s) => s === 'crashed')) return 'crashed'
  if (statuses.some((s) => s === 'error' || s === 'output-limit')) return 'error'
  return 'ok'
}

export type ReportedFile = { path: string; encoding: 'utf-8' | 'base64'; content: string; truncated: boolean }

export type FilePlan = {
  /** `stages`: how the written text goes into the record (stagesForWritten); one stage of the
   *  program's own writing when absent. */
  write: Array<{ path: string; text: string; exists: boolean; stages?: WriteStage[] }>
  skipped: Array<{ path: string; reason: string }>
}

/** Text a program run wrote that came from nothing the record can trace: the program's own writing. */
export const PROGRAM_WROTE: Cause = { kind: 'system', detail: 'run' }

/**
 * Text that reached the program's input in one piece rather than key by key.
 * `via`: 'paste' (a paste event into the terminal), 'command' (the terminal's
 * paste command: palette, context menu or keybinding), or 'at-once' (several
 * characters arrived together with no paste seen, as an input method or
 * software that types can do). `origin`: whether it was copied inside the
 * workspace. `fact`: what the workspace itself saw of where it came from (its
 * own instructions, or the program's output), when it did.
 */
export type ProgramInput = { text: string; origin: 'external' | 'internal'; via: 'paste' | 'command' | 'at-once'; fact?: 'instructions' | 'in-output' }

/** One write of a program-written file into the workspace: the file's whole text after it, and
 *  what the text it adds is recorded as. The last stage's text is the file as the program wrote it. */
export type WriteStage = { text: string; cause: Cause }

const crlf = (s: string) => s.replace(/\r\n?/g, '\n')
const nonSpaceCount = (s: string) => s.replace(/\s/g, '').length
/** More separate pasted stretches than this in one file are recorded as one piece. */
const MAX_STAGES = 40

function inputCause(list: readonly ProgramInput[]): Cause {
  if (list.every((i) => i.via === 'at-once')) return { kind: 'unknown', detail: 'program input entered at once' }
  const pasted = list.filter((i) => i.via !== 'at-once')
  return { kind: pasted.some((i) => i.origin === 'external') ? 'paste.external' : 'paste.internal', detail: 'program input' }
}

/** The program wrote pasted input and its own text in more separate pieces than MAX_STAGES. */
export const MANY_PIECES: Cause = { kind: 'unknown', detail: 'program input in many pieces' }

/**
 * How a file a program wrote during a run goes into the record. A program that writes out text
 * pasted into its input moves a paste into the files by a detour, as a replace with pasted
 * replacement text does (fromCapture.ts replacePaste), so that text is recorded as the paste it
 * is: a written line that is a line of the input, or is a stretch of one (at least 4 non-space
 * characters), is the input's, whole; in any other written line, each line of the input it holds
 * is the input's, and only that stretch of the line (a pasted name in the program's greeting
 * leaves the greeting the program's). The rest is the program's own writing. Labelling by
 * stretch, not by file, means padding the pasted code with text of the program's own does not
 * turn it into the program's, and the program's text around a pasted value is not a paste.
 * Matching is on the text alone; nothing is inferred from size or timing. A program that
 * transforms its input (decodes it, say) is not seen through.
 *
 * Returns the writes to make in order: the program's own text first, then each pasted stretch
 * put in where it belongs, so each write's difference is one stretch and carries one label. With
 * more stretches than MAX_STAGES, the program's text outside the first and last stretch is
 * written first and the rest in one write labelled unknown (MANY_PIECES): never the program's
 * own text as pasted, nor pasted text as the program's.
 */
export function stagesForWritten(text: string, inputs: readonly ProgramInput[]): WriteStage[] {
  const whole = (cause: Cause): WriteStage[] => [{ text, cause }]
  if (nonSpaceCount(text) === 0 || inputs.length === 0) return whole(PROGRAM_WROTE)
  const texts = inputs.map((i) => crlf(i.text))
  const lineOwner = new Map<string, number>()
  inputs.forEach((_, k) => { for (const l of texts[k].split('\n')) if (nonSpaceCount(l) >= 4) lineOwner.set(l.trim(), k) })
  // Longest first, so a line holding a long input line is not cut short by a shorter one inside it.
  const ownerLines = [...lineOwner.entries()].slice(0, 2000).sort((a, b) => b[0].length - a[0].length)
  /** Pasted stretches of the written text, in order, as [from, to) offsets with the input they came from. */
  const spans: Array<{ from: number; to: number; who: number }> = []
  // Lines with their own line breaks, so the stages put back exactly the written text.
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [text]
  let at = 0
  for (const line of lines) {
    const start = at
    at += line.length
    const t = line.trim()
    if (nonSpaceCount(t) < 4) continue
    // The whole line is the input's: it is one of the input's lines, or a stretch of the input.
    let k = lineOwner.get(t) ?? -1
    for (let j = texts.length - 1; k === -1 && j >= 0; j--) if (texts[j].includes(t)) k = j
    if (k !== -1) {
      spans.push({ from: start, to: at, who: k })
      continue
    }
    // The line holds lines of the input among text of the program's own: only those stretches.
    const found: Array<{ from: number; to: number; who: number }> = []
    for (const [l, who] of ownerLines) {
      for (let p = line.indexOf(l); p !== -1; p = line.indexOf(l, p + 1)) {
        const from = start + p
        const to = from + l.length
        if (found.some((f) => from < f.to && f.from < to)) continue
        found.push({ from, to, who })
        p += l.length - 1
      }
    }
    spans.push(...found.sort((a, b) => a.from - b.from))
  }
  if (spans.length === 0) return whole(PROGRAM_WROTE)
  // Stretches that touch are one block: one write, labelled by every input it holds.
  const blocks: Array<{ from: number; to: number; who: Set<number> }> = []
  for (const s of spans) {
    const last = blocks[blocks.length - 1]
    if (last && last.to === s.from) { last.to = s.to; last.who.add(s.who) } else blocks.push({ from: s.from, to: s.to, who: new Set([s.who]) })
  }
  const causeOf = (who: Iterable<number>) => inputCause([...new Set(who)].map((k) => inputs[k]))
  /** The written text with only the first `n` blocks in. */
  const upTo = (n: number) => {
    let out = ''
    let from = 0
    blocks.forEach((b, i) => {
      out += text.slice(from, i < n ? b.to : b.from)
      from = b.to
    })
    return out + text.slice(from)
  }
  // Nothing of the program's own but spaces and line breaks: the whole file is the input's.
  if (nonSpaceCount(upTo(0)) === 0) return whole(causeOf(blocks.flatMap((b) => [...b.who])))
  if (blocks.length > MAX_STAGES) {
    const first = blocks[0]
    const last = blocks[blocks.length - 1]
    return [{ text: text.slice(0, first.from) + text.slice(last.to), cause: PROGRAM_WROTE }, { text, cause: MANY_PIECES }]
  }
  return [{ text: upTo(0), cause: PROGRAM_WROTE }, ...blocks.map((b, i) => ({ text: upTo(i + 1), cause: causeOf(b.who) }))]
}

/** One edit an open editor's reload stands for (reloadEdits). */
export type ReloadEdit = { changes: Change[]; cause: Cause }

/** A reload of an open editor that the record cannot match to the program's writes. */
export const RELOAD_UNMATCHED: Cause = { kind: 'unknown', detail: 'reload not matched to program writes' }

/**
 * What an open editor's reload from disk stands for, when it takes a program run's writes
 * (applyProgramFiles in session.ts writes each stage in turn; an open editor may take several of
 * them in one reload). `prior`: the file's text before the run's writes; `stages`: the writes, in
 * order; `before` and `after`: the record's text of the file before and after this reload.
 * Returns the writes the reload went through as separate edits, each labelled as its own stage,
 * that take `before` to `after` exactly; or null when `before` and `after` are not the prior
 * text or stage texts in that order (the caller labels the reload RELOAD_UNMATCHED).
 */
export function reloadEdits(prior: string, stages: readonly WriteStage[], before: string, after: string): ReloadEdit[] | null {
  if (before === after) return null
  const texts = [prior, ...stages.map((s) => s.text)]
  // The first text the reload can have reached, from the latest point before it the editor can
  // have been at (texts can repeat: a program that rewrites a file's own text unchanged, say).
  for (let j = 1; j < texts.length; j++) {
    if (texts[j] !== after) continue
    let i = j - 1
    while (i >= 0 && texts[i] !== before) i--
    if (i < 0) continue
    const edits: ReloadEdit[] = []
    let cur = before
    for (let m = i + 1; m <= j; m++) {
      const changes = diffAsChange(texts[m - 1], texts[m])
      if (!changes.length) continue
      const next = applyChanges(cur, changes)
      if (typeof next !== 'string') return null
      cur = next
      edits.push({ changes, cause: stages[m - 1].cause })
    }
    return cur === after && edits.length > 0 ? edits : null
  }
  return null
}

/** What the text a program wrote is recorded as, when it is one piece; the cause of its pasted
 *  part when it is several (see stagesForWritten). */
export function causeForWritten(text: string, inputs: readonly ProgramInput[]): Cause {
  const stages = stagesForWritten(text, inputs)
  return stages.find((st) => st.cause.kind !== 'system')?.cause ?? stages[stages.length - 1].cause
}

const SOURCE = /\.(py|pyw|js|mjs|cjs|jsx|ts|mts|cts|tsx)$/i

/**
 * Which files a program wrote go into the workspace. A program's own files
 * (source files already in the workspace) are never overwritten, so a stray
 * `open('main.py', 'w')` cannot wipe out the student's code; deletions are
 * not applied for the same reason. A file open with unsaved changes is left
 * alone. Text only, and only what fits the record's limits.
 */
export function planWrittenFiles(
  reported: readonly ReportedFile[],
  deleted: readonly string[],
  workspace: Readonly<Record<string, string>>,
  unsaved: (path: string) => boolean,
): FilePlan {
  const plan: FilePlan = { write: [], skipped: [] }
  let count = Object.keys(workspace).length
  for (const f of reported) {
    const exists = Object.prototype.hasOwnProperty.call(workspace, f.path)
    let reason: string | null = null
    if (!validPath(f.path) || /(^|\/)\.vscode(\/|$)/.test(f.path)) reason = 'not a name the workspace can hold'
    else if (f.encoding !== 'utf-8') reason = 'not a text file'
    else if (f.truncated || f.content.length > LIMITS.fileChars) reason = 'too large'
    else if (exists && SOURCE.test(f.path)) reason = 'a program file in your workspace; your copy was kept'
    else if (exists && unsaved(f.path)) reason = 'open with unsaved changes; your copy was kept'
    else if (!exists && count >= LIMITS.files) reason = 'the workspace has as many files as it can hold'
    else if (exists && workspace[f.path] === f.content) continue
    if (reason) {
      plan.skipped.push({ path: f.path, reason })
      continue
    }
    if (!exists) count++
    plan.write.push({ path: f.path, text: f.content, exists })
  }
  for (const p of deleted) {
    if (Object.prototype.hasOwnProperty.call(workspace, p)) plan.skipped.push({ path: p, reason: 'deleted by the program; your copy was kept' })
  }
  return plan
}

/**
 * Runs the student's program and the assignment's visible tests in the
 * sandboxed runner (runner/), with the program terminal as its console.
 *
 * What runs is the record's own copy of the files (`files()`, the
 * CaptureAdapter's map: the open document if any, else the saved file), taken
 * at the moment the run event is recorded, so the record says exactly what
 * ran. Student code only ever executes inside the runner's opaque-origin
 * frame and its workers; nothing here evaluates it.
 *
 * For each run the record gets a `run` event, a `run.end` event, and an
 * upload of what was printed (src/lib/code/runUpload.ts). All of it is what
 * the browser reported, and the record page says so.
 */
import type { CodeRunner, RunHandle, RunResult, Language } from '../../../runner/src/client'
import type { FileMap, Unsequenced, CodeEvent } from '../../../src/lib/code/protocol'
import { buildRunUpload, type UploadTest } from '../../../src/lib/code/runUpload'
import type { RunOutput } from '../../../src/lib/code/recorder'
import type { RunTerminal } from '../workbench/runtime.js'
import { isWorkspacePath, validateFiles } from '../../../runner/src/protocol'
import { LineInput } from './lineInput.js'
import { NO_TYPED_INPUT_DETAIL, NO_TYPED_INPUT_WORDS, noTypedInput, noTypedInputEnd, NO_TYPED_INPUT_STATUS, stagesForWritten, endWords, neverStarted, notStartedWords, outputMatches, planWrittenFiles, runEndFields, testNote, testRunStatus, type FilePlan, type ProgramInput, type RunnerStatus } from './runModel.js'

export type RunState =
  | { kind: 'idle'; text: string }
  | { kind: 'starting'; text: string }
  | { kind: 'running'; text: string }
  | { kind: 'input'; text: string }
  | { kind: 'tests'; text: string }

export type VisibleTest = { name: string; stdin: string; expected: string }

export type RunsOptions = {
  runner: CodeRunner
  terminal: RunTerminal
  language: Language
  entry: string
  runSeconds: number
  tests: VisibleTest[]
  files: () => FileMap
  /** Records one event; returns its seq, or 0 when recording has stopped. */
  record: (e: Unsequenced<CodeEvent>) => number
  attachRun: (run: RunOutput) => void
  /** Writes files a program produced into the workspace, labelled as written by the run. */
  applyFiles: (plan: FilePlan) => Promise<void>
  unsaved: (path: string) => boolean
  onState: (s: RunState) => void
  /** How several characters that reached the program's input in one piece got
   *  there (a paste into the terminal, its paste command, or neither). Absent:
   *  treated as entered at once, from outside. */
  inputOrigin?: (text: string) => Pick<ProgramInput, 'origin' | 'via' | 'fact'>
  /** False when this browser failed the check that it can run programs at all (entry.ts). */
  canRunPrograms?: boolean
  /** A run could not start (the runner did not load): what to tell the student, outside the
   *  terminal too (the terminal itself may not have loaded). null once a run has started again. */
  onRunnerProblem?: (text: string | null) => void
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
/** The text a terminal chunk enters: escape sequences and control keys left out, line breaks and tabs kept. */
function enteredText(data: string): string {
  // eslint-disable-next-line no-control-regex
  return data.replace(/\x1b(\[[0-9;?]*[ -/]*[@-~]|O.|.)/g, '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
}
/** Characters (graphemes) in `text`, line breaks not counted. */
function graphemesOf(text: string): number {
  let n = 0
  for (const g of graphemeSegmenter.segment(text)) if (g.segment !== '\n') n++
  return n
}

const DIM = '\x1b[2m'
const RED = '\x1b[31m'
const RESET = '\x1b[0m'
const LANGUAGE_NAME: Record<Language, string> = { python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript' }

function streamOf(s: RunResult['stdout']): { head: string; tail: string; truncated: boolean; bytes: number } {
  return { head: s.head, tail: s.tail, truncated: s.truncated, bytes: s.bytes }
}

function fullText(s: RunResult['stdout']): string {
  return s.truncated && s.tail ? `${s.head}\n…\n${s.tail}` : s.head
}

export class Runs {
  private active: RunHandle | null = null
  private testsStopped = false
  private line = new LineInput()
  private runtimeReady = false
  private hintShown = false
  state: RunState = { kind: 'idle', text: '' }
  /** The end of what programs printed in this page load (so a paste of program output can be recognised). */
  printed = ''
  /** Text that reached the running program's input in one piece (pasted, or entered at once). */
  private inputs: ProgramInput[] = []

  constructor(private readonly o: RunsOptions) {
    o.terminal.onInput((data) => this.onTerminalInput(data))
    o.runner.onRuntime((e) => {
      if (e.language !== o.language) return
      if (e.state === 'ready') this.runtimeReady = true
      if (e.state === 'loading' && this.state.kind === 'starting') this.set({ kind: 'starting', text: `Starting ${LANGUAGE_NAME[o.language]}…` })
    })
  }

  get busy(): boolean {
    return this.state.kind !== 'idle'
  }

  private set(s: RunState): void {
    this.state = s
    this.o.onState(s)
  }

  private starting(): void {
    this.set({ kind: 'starting', text: this.runtimeReady || this.o.language !== 'python' ? 'Running…' : `Starting ${LANGUAGE_NAME[this.o.language]}…` })
  }

  /** Files to run, or null (with a message in the terminal) when the entry file is missing. */
  private snapshot(): FileMap | null {
    const files = { ...this.o.files() }
    if (!Object.prototype.hasOwnProperty.call(files, this.o.entry)) {
      this.o.terminal.show()
      this.o.terminal.write(`${RED}${this.o.entry} is not in your files, so there is nothing to run. Run starts the assignment from ${this.o.entry}.${RESET}\n`)
      return null
    }
    return files
  }

  /** Runs the assignment's entry file with the terminal as its console. */
  async run(): Promise<void> {
    if (this.busy) return
    const files = this.snapshot()
    if (!files) return
    const { o } = this
    o.terminal.show()
    o.terminal.write(`\n${DIM}Running ${o.entry}${RESET}\n`)
    this.line.reset()
    this.inputs = []
    this.starting()
    let handle: RunHandle
    try {
      handle = o.runner.run({ language: o.language, files, entry: o.entry, timeoutMs: o.runSeconds * 1000 })
    } catch (e) {
      // Refused before anything was recorded (the runner does not take these files): nothing ran.
      const words = `Could not start the program: ${(e as Error).message}`
      o.terminal.write(`${RED}${words}${RESET}\n`)
      o.onRunnerProblem?.(words)
      this.set({ kind: 'idle', text: 'Could not start' })
      return
    }
    this.active = handle
    if (!o.record({ type: 'run', ts: Date.now(), runId: handle.runId, language: o.language, entry: o.entry })) {
      // Recording has stopped (time over, opened elsewhere): nothing may run unrecorded.
      handle.stop()
    }
    const stdin: string[] = []
    let eof = false
    let askedForInput = false
    /** The runner started this Python program with no way to take typed input (no JSPI here). */
    let noInput = false
    handle.on((e) => {
      if (this.active !== handle) return
      if (e.type === 'started') {
        this.set({ kind: 'running', text: 'Running…' })
        o.onRunnerProblem?.(null)
        if (noTypedInput(o.language, e.stdinMode)) {
          noInput = true
          o.terminal.write(`${NO_TYPED_INPUT_WORDS}\n`)
          o.record({ type: 'meta', ts: Date.now(), info: { kind: 'no-typed-input', runId: handle.runId } })
        }
      }
      else if (e.type === 'output') {
        o.terminal.write(e.stream === 'stderr' ? `${RED}${e.text}${RESET}` : e.text)
        this.printed = (this.printed + e.text).slice(-200_000)
      }
      else if (e.type === 'input-request') {
        askedForInput = true
        this.set({ kind: 'input', text: 'Waiting for input in the terminal' })
        o.terminal.focus()
      } else if (e.type === 'stdin') {
        if (e.text === null) eof = true
        else stdin.push(e.text)
        if (this.state.kind === 'input') this.set({ kind: 'running', text: 'Running…' })
      }
    })
    const result = await handle.done
    this.active = null
    if (neverStarted(result.status as RunnerStatus, handle.events.some((e) => e.type === 'started'))) {
      // Nothing ran: not a crash, and nothing printed. The record says only that the run could not start.
      const words = notStartedWords(o.canRunPrograms === false)
      o.terminal.write(`\n${RED}${words}${RESET}\n`)
      o.record({ type: 'run.end', ts: Date.now(), runId: handle.runId, ms: Math.round(result.durationMs), status: 'not-started' })
      o.onRunnerProblem?.(words)
      this.set({ kind: 'idle', text: 'Did not run' })
      return
    }
    // The run's time includes waiting for the student to type, so it says nothing then.
    const words = endWords(result.status as RunnerStatus, o.runSeconds, result.error, askedForInput ? null : result.runnerMs || result.durationMs)
    // An EOFError from this browser (no typed input): said again at the end, where the student looks.
    // Only input()'s own EOFError (runner/src/python_support.py), not one from reading a file.
    const browserEof = noInput && result.error?.type === 'EOFError'
    const inputEof = browserEof && result.error?.message === 'EOF when reading a line'
    o.terminal.write(`\n${DIM}${inputEof ? noTypedInputEnd(words) : words}${RESET}\n`)
    if (inputEof) o.terminal.write(`${NO_TYPED_INPUT_WORDS}\n`)
    o.record({ type: 'run.end', ts: Date.now(), runId: handle.runId, ms: Math.round(result.runnerMs || result.durationMs), ...runEndFields(result.status as RunnerStatus, result.error) })
    let plan: FilePlan | null = null
    if (result.filesReported && (result.files.length || result.deletedFiles.length)) {
      plan = planWrittenFiles(result.files, result.deletedFiles, o.files(), o.unsaved)
      // Text the program wrote out from what was pasted into its input is that paste, moved; the rest is the program's.
      for (const w of plan.write) w.stages = stagesForWritten(w.text, this.inputs)
      if (plan.write.length) await o.applyFiles(plan)
      for (const w of plan.write) {
        const pasted = !!w.stages?.some((st) => st.cause.kind === 'paste.external' || st.cause.kind === 'paste.internal')
        o.terminal.write(`${DIM}The program wrote ${w.path}; it is now in your files${pasted ? ', recorded as text pasted into the program’s input' : ''}.${RESET}\n`)
      }
      for (const s of plan.skipped) o.terminal.write(`${DIM}The program wrote ${s.path}; not kept: ${s.reason}.${RESET}\n`)
    }
    const stderr = result.stderr
    o.attachRun({
      runId: handle.runId,
      output: buildRunUpload({
        kind: 'program',
        status: result.status,
        stdin: stdin.length || eof ? stdin.join('\n') + (eof ? '\n(end of input)' : '') : null,
        stdout: streamOf(result.stdout),
        stderr: streamOf(stderr),
        // The traceback is already in the error output; keep the summary only.
        error: result.error ? { ...result.error, traceback: result.error.traceback && stderr.head.includes(result.error.traceback.trim()) ? null : result.error.traceback } : null,
        tests: [],
        files: plan ? { kept: plan.write.map((w) => w.path), skipped: plan.skipped } : null,
        detail: browserEof ? NO_TYPED_INPUT_DETAIL : result.status === 'ok' || result.status === 'error' ? null : words,
      }),
    })
    this.set({ kind: 'idle', text: inputEof ? NO_TYPED_INPUT_STATUS : words })
  }

  /** Runs the entry file once per visible test, with the test's input, and compares what it printed. */
  async runTests(): Promise<void> {
    const { o } = this
    if (this.busy || o.tests.length === 0) return
    const files = this.snapshot()
    if (!files) return
    o.terminal.show()
    // Files the runner refuses (as runner.run would): said, like Run, before anything is recorded.
    if (!validateFiles(files) || !isWorkspacePath(o.entry)) {
      const words = 'Could not start the program: the code runner does not take these files (their names, sizes or number).'
      o.terminal.write(`${RED}${words}${RESET}\n`)
      o.onRunnerProblem?.(words)
      this.set({ kind: 'idle', text: 'Could not start' })
      return
    }
    o.terminal.write(`\n${DIM}Running ${o.tests.length} test${o.tests.length === 1 ? '' : 's'} on ${o.entry}${RESET}\n`)
    this.testsStopped = false
    this.starting()
    const runId = crypto.randomUUID()
    if (!o.record({ type: 'run', ts: Date.now(), runId, language: o.language, entry: o.entry, tests: true })) {
      this.set({ kind: 'idle', text: '' })
      return
    }
    const t0 = performance.now()
    const results: UploadTest[] = []
    const statuses: RunnerStatus[] = []
    /** Why the tests from here on did not run (the runner could not start one), if one could not. */
    let notRun: { note: string; words: string } | null = null
    for (const [k, test] of o.tests.entries()) {
      if (this.testsStopped || notRun) {
        results.push({ name: test.name, passed: null, stdin: test.stdin, expected: test.expected, actual: null, note: notRun ? notRun.note : 'Not run: the test run was stopped.' })
        continue
      }
      this.set({ kind: 'tests', text: `Test ${k + 1} of ${o.tests.length}…` })
      let handle: RunHandle
      try {
        handle = o.runner.run({ language: o.language, files, entry: o.entry, stdin: test.stdin, timeoutMs: o.runSeconds * 1000 })
      } catch (e) {
        // Refused before it ran (the files are more than the runner takes, say): nothing ran, here or after.
        const why = (e as Error).message
        notRun = { note: `Not run: ${why}`, words: `Could not start the program: ${why}` }
        results.push({ name: test.name, passed: null, stdin: test.stdin, expected: test.expected, actual: null, note: notRun.note })
        continue
      }
      this.active = handle
      const r = await handle.done
      this.active = null
      const status = r.status as RunnerStatus
      if (neverStarted(status, handle.events.some((e) => e.type === 'started'))) {
        // The runner never started this test's program: it and the tests after it did not run.
        notRun = { note: 'Not run: the code runner could not load.', words: notStartedWords(o.canRunPrograms === false) }
        results.push({ name: test.name, passed: null, stdin: test.stdin, expected: test.expected, actual: null, note: notRun.note })
        continue
      }
      o.onRunnerProblem?.(null)
      if (status === 'stopped' && this.testsStopped) {
        results.push({ name: test.name, passed: null, stdin: test.stdin, expected: test.expected, actual: fullText(r.stdout), note: 'Stopped before it finished.' })
        continue
      }
      statuses.push(status)
      const actual = fullText(r.stdout)
      const passed = status === 'ok' && outputMatches(test.expected, actual)
      const note = testNote(status, r.error, o.runSeconds)
      results.push({ name: test.name, passed, stdin: test.stdin, expected: test.expected, actual, note })
      o.terminal.write(`${passed ? 'passed' : `${RED}did not pass${RESET}`}  ${test.name}\n`)
      if (!passed) {
        if (note) o.terminal.write(`${DIM}  ${note}${RESET}\n`)
        if (status === 'ok') {
          o.terminal.write(`${DIM}  expected:${RESET}\n${indent(test.expected)}\n${DIM}  got:${RESET}\n${indent(actual)}\n`)
        }
      }
    }
    const passed = results.filter((r) => r.passed === true).length
    const failed = results.filter((r) => r.passed === false).length
    const total = o.tests.length
    // A run stopped part way counts only the tests that ran; it says how many of how many.
    const ran = passed + failed
    const ms = Math.round(performance.now() - t0)
    if (notRun) {
      o.terminal.write(`${RED}${notRun.words}${RESET}\n`)
      o.onRunnerProblem?.(notRun.words)
    }
    if (notRun && ran === 0 && !this.testsStopped) {
      // No test ran: the record says only that the run could not start, with no counts (so the
      // last test result stays the last one that ran).
      o.terminal.write(`${DIM}Tests did not run.${RESET}\n`)
      o.record({ type: 'run.end', ts: Date.now(), runId, status: 'not-started', ms })
      this.set({ kind: 'idle', text: 'Tests did not run' })
      return
    }
    const status = testRunStatus(statuses, this.testsStopped)
    const counts = ran === total ? `${passed} of ${total} passed` : `${ran} of ${total} run, ${passed} passed`
    const summary = this.testsStopped ? `Tests stopped: ${counts}.` : `Tests: ${counts}.`
    o.terminal.write(`${DIM}${summary}${RESET}\n`)
    o.record({ type: 'run.end', ts: Date.now(), runId, status, ms, passed, failed, total })
    o.attachRun({
      runId,
      output: buildRunUpload({ kind: 'tests', status, stdin: null, stdout: null, stderr: null, error: null, tests: results, files: null, detail: null }),
    })
    this.set({ kind: 'idle', text: summary })
  }

  stop(): void {
    if (!this.busy) return
    this.testsStopped = true
    this.active?.stop()
  }

  /** Ends whatever is running and waits for its record to be written. */
  async stopAndWait(): Promise<void> {
    if (!this.busy) return
    this.stop()
    await new Promise<void>((resolve) => {
      const check = () => (this.busy ? setTimeout(check, 50) : resolve())
      check()
    })
  }

  private onTerminalInput(data: string): void {
    const handle = this.active
    if (!handle || this.state.kind === 'tests') {
      if (data.includes('\x03') && this.busy) this.stop()
      else if (!this.hintShown && !this.busy) {
        this.hintShown = true
        this.o.terminal.write(`${DIM}This terminal shows your program. Press Run, then type here when the program asks for input.${RESET}\n`)
      }
      return
    }
    // Several characters in one chunk: a paste (xterm hands a paste over whole) or text entered at
    // once. It reaches the program as input, so the record says so; key-by-key typing is not noted.
    const entered = enteredText(data)
    const chars = graphemesOf(entered)
    if (chars > 1) {
      const how = this.o.inputOrigin?.(entered) ?? { origin: 'external' as const, via: 'at-once' as const }
      this.inputs.push({ text: entered, ...how })
      if (this.inputs.length > 200) this.inputs.shift()
      this.o.record({ type: 'meta', ts: Date.now(), info: { kind: 'program-input', runId: handle.runId, chars, origin: how.origin, via: how.via, ...(how.fact ? { fact: how.fact } : {}) } })
    }
    for (const a of this.line.feed(data)) {
      if (a.type === 'echo') this.o.terminal.write(a.text)
      else if (a.type === 'line') handle.sendInput(a.text)
      else if (a.type === 'eof') handle.closeInput()
      else if (a.type === 'interrupt') this.stop()
    }
  }
}

function indent(s: string): string {
  return (s === '' ? '(nothing)' : s).replace(/\n+$/, '').split('\n').map((l) => `    ${l}`).join('\n')
}

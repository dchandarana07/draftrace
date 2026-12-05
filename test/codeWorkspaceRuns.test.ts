/**
 * The workspace's run controller (ide/src/session/runs.ts) against a fake
 * code runner: what a test run that was stopped part way records, and what
 * text a program wrote from input pasted into the terminal is recorded as.
 * No student code runs here; the runner is a stand-in that returns results.
 */
import { describe, expect, it } from 'vitest'
import { Runs, type RunsOptions } from '../ide/src/session/runs'
import { RELOAD_UNMATCHED, causeForWritten, reloadEdits, stagesForWritten, type FilePlan, type WriteStage } from '../ide/src/session/runModel'
import type { CodeRunner, RunHandle, RunRequest, RunResult } from '../runner/src/client'
import { eventProblem, type CodeEvent, type Unsequenced } from '../src/lib/code/protocol'
import { applyChanges, diffAsChange } from '../src/lib/code/replay'
import { OriginTracker } from '../src/lib/code/origin'
import { summarize } from '../src/lib/code/summary'
import { buildIndex, nonSpace } from '../src/code/attemptIndex'

const stream = (head = '') => ({ bytes: head.length, truncated: false, sha256: '', head, tail: '' })

type Pending = { req: RunRequest; finish: (r: Partial<RunResult>) => void; handle: RunHandle; listeners: Array<(e: unknown) => void> }

function fakeRunner() {
  const runs: Pending[] = []
  let n = 0
  const runner: CodeRunner = {
    ready: Promise.resolve({ protocol: 1, jspi: true, userAgent: 'test', manifest: {} as never }),
    preload() {},
    onRuntime: () => () => {},
    destroy() {},
    run(req) {
      let finish!: (r: Partial<RunResult>) => void
      const listeners: Array<(e: unknown) => void> = []
      const done = new Promise<RunResult>((resolve) => {
        finish = (r) => resolve({
          runId: `run${n}`, status: 'ok', exitCode: 0, error: null, runnerMs: 5, startupMs: 0, warmStart: true,
          stdout: stream(), stderr: stream(), files: [], deletedFiles: [], filesReported: true, stdinMode: 'interactive' as never,
          jspi: true, packages: [], detail: null, language: req.language, durationMs: 5, ...r,
        } as RunResult)
      })
      const handle: RunHandle = {
        runId: `run${++n}`,
        events: [],
        on: (l) => { listeners.push(l as never); return () => {} },
        sendInput: (line) => listeners.forEach((l) => l({ type: 'stdin', at: 0, text: line, mode: 'interactive' })),
        closeInput: () => {},
        stop: () => finish({ status: 'stopped', filesReported: false }),
        done,
      }
      runs.push({ req, finish, handle, listeners })
      return handle
    },
  }
  return { runner, runs }
}

function setup(over: Partial<RunsOptions> = {}) {
  const { runner, runs } = fakeRunner()
  const events: Array<Unsequenced<CodeEvent>> = []
  const written: FilePlan[] = []
  let input: (data: string) => void = () => {}
  const out: string[] = []
  const r = new Runs({
    runner,
    terminal: { write: (t: string) => out.push(t), onInput: (l: (d: string) => void) => { input = l; return { dispose() {} } }, show() {}, focus() {} },
    language: 'python',
    entry: 'main.py',
    runSeconds: 10,
    tests: Array.from({ length: 5 }, (_, k) => ({ name: `t${k + 1}`, stdin: '', expected: 'ok\n' })),
    files: () => ({ 'main.py': 'import sys\nopen("helper.py","w").write(sys.stdin.read())\n' }),
    record: (e) => { events.push(e); return events.length },
    attachRun: () => {},
    applyFiles: async (plan) => { written.push(plan) },
    unsaved: () => false,
    onState: () => {},
    ...over,
  })
  return { r, runs, events, written, out, type: (d: string) => input(d) }
}

const tick = () => new Promise((res) => setTimeout(res, 0))

describe('a test run stopped part way', () => {
  it('records how many tests it set out to run, so two passes of five never read as all passed', async () => {
    const s = setup()
    const done = s.r.runTests()
    await tick()
    s.runs[0].finish({ stdout: stream('ok\n') })
    await tick()
    s.runs[1].finish({ stdout: stream('ok\n') })
    await tick()
    // Stop while the third test runs (the Stop button, or time up).
    s.r.stop()
    await done
    const end = s.events.find((e) => e.type === 'run.end')!
    expect(end).toMatchObject({ status: 'stopped', passed: 2, failed: 0, total: 5 })
    expect(eventProblem({ ...end, seq: 1 })).toBeNull()
    expect(s.out.join('')).toMatch(/Tests stopped: 2 of 5 run, 2 passed\./)
  })

  it('a run of every test says so', async () => {
    const s = setup()
    const done = s.r.runTests()
    for (let k = 0; k < 5; k++) {
      await tick()
      s.runs[k].finish({ stdout: stream('ok\n') })
    }
    await done
    expect(s.events.find((e) => e.type === 'run.end')).toMatchObject({ status: 'ok', passed: 5, failed: 0, total: 5 })
    expect(s.out.join('')).toMatch(/Tests: 5 of 5 passed\./)
  })
})

describe('a Python Run in a browser that cannot pass typed input (no JSPI)', () => {
  const eofError = { type: 'EOFError', message: 'EOF when reading a line', file: 'main.py', line: 1, column: null, traceback: null }
  async function runWith(stdinMode: 'batch' | 'interactive', error: typeof eofError = eofError) {
    const uploads: unknown[] = []
    const states: Array<{ text: string }> = []
    const s = setup({ attachRun: (r) => uploads.push(r), onState: (st) => states.push(st as { text: string }) })
    const done = s.r.run()
    await tick()
    s.runs[0].handle.events.push({ type: 'started', at: 0, warmStart: true, stdinMode, jspi: stdinMode === 'interactive' } as never)
    s.runs[0].listeners.forEach((l) => l({ type: 'started', at: 0, warmStart: true, stdinMode, jspi: stdinMode === 'interactive' }))
    s.runs[0].finish({ status: 'error', error: error as never, stdinMode: stdinMode as never })
    await done
    return { s, upload: JSON.stringify(uploads), status: () => states.at(-1)?.text }
  }

  it('says it again when the run ends with EOFError, in the status, the result line and the line after it (the first notice may have scrolled away)', async () => {
    const { s, status } = await runWith('batch')
    const end = 'Ended with EOFError on line 1 of main.py: this browser cannot pass typed input.'
    // The status beside Run is short enough to be read whole (it is cut at 260 px).
    expect(status()).toBe('EOFError: no typed input in this browser')
    const tail = s.out.join('').split('\n').filter((l) => l.trim()).slice(-2).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''))
    expect(tail).toEqual([end, 'This browser cannot pass typed input to a Python program: if your program calls input(), it gets no text and stops with EOFError. To type input, open this assignment in an up-to-date Chrome or Microsoft Edge.'])
    // The record is what it was: the run's end as the runner gave it, and one note of the run.
    expect(s.events.filter((e) => e.type === 'run.end')).toMatchObject([{ status: 'error', errorType: 'EOFError', errorLine: 1, errorFile: 'main.py' }])
    expect(JSON.stringify(s.events)).not.toMatch(/cannot pass typed input\./)
  })

  it('an EOFError that is not input()\'s own (reading an empty file, say) ends as usual', async () => {
    const { s, status } = await runWith('batch', { ...eofError, message: 'Ran out of input' })
    expect(status()).toBe('Ended with EOFError on line 1 of main.py.')
    expect(s.out.join('').split('\n').filter((l) => l.trim()).at(-1)).not.toMatch(/cannot pass typed input/)
  })

  it('an EOFError where typed input works ends as usual', async () => {
    const { s, status } = await runWith('interactive')
    expect(status()).toBe('Ended with EOFError on line 1 of main.py.')
    expect(s.out.join('')).not.toMatch(/cannot pass typed input/)
  })

  it('tells the student in the terminal as the run starts, and names the browsers that can', async () => {
    const { s } = await runWith('batch')
    expect(s.out.join('')).toMatch(/This browser cannot pass typed input to a Python program: if your program calls input\(\), it gets no text and stops with EOFError\. To type input, open this assignment in an up-to-date Chrome or Microsoft Edge\./)
  })

  it('the record itself notes the run, so the record page can say why even without the run’s output', async () => {
    const { s } = await runWith('batch')
    const note = s.events.find((e) => e.type === 'meta' && e.info.kind === 'no-typed-input')
    expect(note).toMatchObject({ info: { kind: 'no-typed-input', runId: s.runs[0].handle.runId } })
    expect(eventProblem({ ...note!, seq: 2 } as CodeEvent)).toBeNull()
  })

  it('the run’s record says the EOFError came from the browser, not the code', async () => {
    const { upload } = await runWith('batch')
    expect(upload).toMatch(/This browser could not pass typed input to Python programs, so input\(\) received nothing: an EOFError at input\(\) here comes from the browser, not from a mistake in the code\./)
  })

  it('says nothing of the kind where typed input works', async () => {
    const { s, upload } = await runWith('interactive')
    expect(s.out.join('')).not.toMatch(/cannot pass typed input/)
    expect(s.events.some((e) => e.type === 'meta' && e.info.kind === 'no-typed-input')).toBe(false)
    expect(upload).not.toMatch(/could not pass typed input/)
  })
})

const SOL = 'def solve(xs):\n    seen = set()\n    return [x for x in xs if not (x in seen or seen.add(x))]\n'

describe('text a program wrote from input pasted into the terminal', () => {
  it('is recorded as a paste that went through the program, and the paste into the input is recorded', async () => {
    const s = setup({ inputOrigin: () => ({ origin: 'external', via: 'paste' }) })
    const done = s.r.run()
    await tick()
    // xterm hands a paste over as one chunk, line breaks as carriage returns.
    s.type(SOL.replace(/\n/g, '\r'))
    s.runs[0].finish({ files: [{ path: 'helper.py', encoding: 'utf-8', content: SOL, truncated: false }] })
    await done
    const meta = s.events.find((e) => e.type === 'meta' && e.info.kind === 'program-input')
    expect(meta).toMatchObject({ info: { kind: 'program-input', origin: 'external', via: 'paste', chars: SOL.replace(/\n/g, '').length } })
    expect(eventProblem({ ...meta!, seq: 1 })).toBeNull()
    expect(s.written[0].write[0]).toMatchObject({ path: 'helper.py', stages: [{ text: SOL, cause: { kind: 'paste.external', detail: 'program input' } }] })
  })

  it('keys typed one at a time are not a paste, and unrelated program output is the program’s', async () => {
    const s = setup({ inputOrigin: () => ({ origin: 'external', via: 'at-once' }) })
    const done = s.r.run()
    await tick()
    for (const ch of '3\r') s.type(ch)
    s.runs[0].finish({ files: [{ path: 'out.txt', encoding: 'utf-8', content: 'count 3\n', truncated: false }] })
    await done
    expect(s.events.some((e) => e.type === 'meta')).toBe(false)
    expect(s.written[0].write[0]).toMatchObject({ path: 'out.txt', stages: [{ text: 'count 3\n', cause: { kind: 'system', detail: 'run' } }] })
  })

  it('labels by what the input was: copied inside the workspace, or entered at once without a paste', () => {
    const inputs = (origin: 'external' | 'internal', via: 'paste' | 'command' | 'at-once') => [{ text: SOL, origin, via }]
    expect(causeForWritten(SOL, inputs('internal', 'paste'))).toEqual({ kind: 'paste.internal', detail: 'program input' })
    expect(causeForWritten(SOL, inputs('external', 'command'))).toEqual({ kind: 'paste.external', detail: 'program input' })
    expect(causeForWritten(SOL, inputs('external', 'at-once'))).toEqual({ kind: 'unknown', detail: 'program input entered at once' })
    // Most of it went through: still the pasted text.
    expect(causeForWritten(`# header\n${SOL}`, inputs('external', 'paste')).kind).toBe('paste.external')
    // Lines of the program's own around a line of the input: the input's line is still the paste.
    expect(stagesForWritten(`${'x = 1\n'.repeat(3)}seen = set()\n`, inputs('external', 'paste'))).toEqual([
      { text: 'x = 1\n'.repeat(3), cause: { kind: 'system', detail: 'run' } },
      { text: `${'x = 1\n'.repeat(3)}seen = set()\n`, cause: { kind: 'paste.external', detail: 'program input' } },
    ])
    expect(causeForWritten('count 3\nmean 6.00\n', inputs('external', 'paste'))).toEqual({ kind: 'system', detail: 'run' })
    expect(causeForWritten('anything', [])).toEqual({ kind: 'system', detail: 'run' })
    // What the record cannot see through: input the program decodes before writing. The paste into
    // the input is still recorded (see above) and listed with the run; the file is the program's.
    expect(causeForWritten(SOL, [{ text: `${btoa(SOL)}\r`, origin: 'external', via: 'paste' }])).toEqual({ kind: 'system', detail: 'run' })
  })

  it('padding the pasted code with the program’s own lines does not make it the program’s', () => {
    const input = [{ text: SOL, origin: 'external' as const, via: 'paste' as const }]
    // A long comment line of the program's own, and a marker on every line.
    const padded = `${'#'.repeat(200)}\n${SOL}`
    const stages = stagesForWritten(padded, input)
    expect(stages.map((s) => s.cause.kind)).toEqual(['system', 'paste.external'])
    expect(stages[stages.length - 1].text).toBe(padded)
    // A marker of the program's own on every line: each pasted line is the paste, the markers the program's.
    const marked = SOL.split('\n').map((l) => (l ? `${l}  # ok` : l)).join('\n')
    const ms = stagesForWritten(marked, input)
    // (Indentation is spaces: it stays with the program's text and is not counted either way.)
    expect(ms[0]).toEqual({ text: '  # ok\n      # ok\n      # ok\n', cause: { kind: 'system', detail: 'run' } })
    expect(ms.slice(1).map((s) => s.cause)).toEqual(Array(3).fill({ kind: 'paste.external', detail: 'program input' }))
    expect(pastedText(ms)).toEqual(SOL.trimEnd().split('\n').map((l) => l.trim()))
    expect(ms[ms.length - 1].text).toBe(marked)
    // Interleaved: each stretch of the input goes in as its own write, between the program's lines.
    const lines = SOL.trimEnd().split('\n')
    const mixed = `${lines[0]}\nprint("step")\n${lines[1]}\nprint("step")\n${lines[2]}\n`
    const st = stagesForWritten(mixed, input)
    expect(st.map((s) => s.cause.kind)).toEqual(['system', 'paste.external', 'paste.external', 'paste.external'])
    expect(st[0].text).toBe('print("step")\nprint("step")\n')
    expect(st[st.length - 1].text).toBe(mixed)
  })
})

/** The text each stage after the first adds, checking each adds one stretch and nothing else. */
function pastedText(stages: readonly WriteStage[]): string[] {
  const out: string[] = []
  for (let i = 1; i < stages.length; i++) {
    const changes = diffAsChange(stages[i - 1].text, stages[i].text)
    expect(changes).toHaveLength(1)
    expect(changes[0].r).toBe('')
    out.push(changes[0].t)
  }
  return out
}

/** The events the workspace records for a program run that got `input` pasted into its input and
 *  wrote `stages` into a new file (session.ts applyProgramFiles: created empty, then each stage). */
function programRunEvents(path: string, input: string, stages: readonly WriteStage[]): CodeEvent[] {
  let seq = 0
  const events: CodeEvent[] = [
    { seq: ++seq, ts: 1, type: 'run', runId: 'r1', language: 'python', entry: 'main.py' },
    { seq: ++seq, ts: 2, type: 'meta', info: { kind: 'program-input', runId: 'r1', chars: input.length, origin: 'external', via: 'paste' } },
    { seq: ++seq, ts: 3, type: 'run.end', runId: 'r1', status: 'ok', ms: 5 },
    { seq: ++seq, ts: 4, type: 'file.create', file: path, content: '', cause: stages[0].cause },
  ]
  let prev = ''
  for (const st of stages) {
    events.push({ seq: ++seq, ts: 5, type: 'edit', file: path, changes: diffAsChange(prev, st.text), cause: st.cause })
    prev = st.text
  }
  for (const e of events) expect(eventProblem(e)).toBeNull()
  return events
}

/** The text of `path` labelled `kind` once `events` are applied, stretch by stretch. */
function labelled(events: readonly CodeEvent[], path: string, kind: string): string[] {
  const t = new OriginTracker({ 'main.py': '' })
  for (const e of events) expect(t.apply(e)).toBeNull()
  const text = t.files[path]
  const out: string[] = []
  let at = 0
  for (const r of t.runsOf(path)) {
    if (r.kind === kind) out.push(text.slice(at, at + r.n))
    at += r.n
  }
  return out
}

describe('a paste into the program’s input that the program writes out', () => {
  const ext = (text: string) => [{ text, origin: 'external' as const, via: 'paste' as const }]

  it('is one paste, however many stretches the program writes it out in', () => {
    const pasted = 'def area(r):\n    return 3.14159 * r * r\n\ndef perimeter(r):\n    return 2 * 3.14159 * r\n'
    const written = '# generated\ndef area(r):\n    return 3.14159 * r * r\n# --- separator ---\ndef perimeter(r):\n    return 2 * 3.14159 * r\n'
    const stages = stagesForWritten(written, ext(pasted))
    expect(stages[stages.length - 1].text).toBe(written)
    // Two separate stretches may be two writes; each adds one stretch of the paste.
    expect(pastedText(stages)).toEqual(['def area(r):\n    return 3.14159 * r * r\n', 'def perimeter(r):\n    return 2 * 3.14159 * r\n'])
    const events = programRunEvents('shapes.py', pasted, stages)
    const s = summarize({ 'main.py': '' }, events)
    // One paste: counted once, as the paste into the program's input, not once per write.
    expect(s.externalPastes).toBe(0)
    expect(s.programInputPastes).toBe(1)
    expect(s.externalPastes + (s.programInputPastes ?? 0)).toBe(1)
    // Its text is still counted as pasted from outside, and the program's own lines as the program's.
    expect(s.origin['paste.external']).toBe(nonSpace(pasted))
    expect(s.origin.system).toBe(nonSpace('# generated# --- separator ---'))
    expect(s.externalPasteChars).toBe(pasted.length - 1)
    expect(s.externalPasteSurviving).toBe(s.externalPasteChars)
    expect(s.notedPastes).toBe(0)
    // The record page reads the same counts.
    const index = buildIndex({ 'main.py': '' }, events)
    expect(index.summary.externalPastes).toBe(0)
    expect(index.pastedNonSpace).toBe(nonSpace(pasted))
  })

  it('a pasted value inside a line of the program’s own is pasted, and the rest of the line is not', () => {
    const written = 'Hello Alice Smith, your total is 42\nreport generated by main.py\n'
    const stages = stagesForWritten(written, ext('Alice Smith\r'))
    expect(stages.map((s) => s.cause.kind)).toEqual(['system', 'paste.external'])
    expect(stages[0].text).toBe('Hello , your total is 42\nreport generated by main.py\n')
    expect(pastedText(stages)).toEqual(['Alice Smith'])
    const events = programRunEvents('report.txt', 'Alice Smith', stages)
    expect(labelled(events, 'report.txt', 'paste.external')).toEqual(['Alice Smith'])
    expect(summarize({ 'main.py': '' }, events).origin['paste.external']).toBe(nonSpace('Alice Smith'))
    // Two pasted values on one line: each is its own stretch, the program's words between them stay its own.
    const two = stagesForWritten('name=Alice Smith; city=Springfield\n', ext('Alice Smith\rSpringfield\r'))
    expect(pastedText(two)).toEqual(['Alice Smith', 'Springfield'])
    expect(two[0].text).toBe('name=; city=\n')
  })

  it('more stretches than it writes one by one: never the program’s text as pasted', () => {
    const values = Array.from({ length: 45 }, (_, k) => `value_${k}`)
    const written = `# start\n${values.map((v, k) => `# ${k}\n${v}\n`).join('')}# end\n`
    const stages = stagesForWritten(written, ext(values.join('\r')))
    expect(stages).toEqual([
      { text: '# start\n# 0\n# end\n', cause: { kind: 'system', detail: 'run' } },
      { text: written, cause: { kind: 'unknown', detail: 'program input in many pieces' } },
    ])
    expect(pastedText(stages)).toHaveLength(1)
  })
})

describe('an open editor that takes several of a program’s writes in one reload', () => {
  const PASTE = { kind: 'paste.external', detail: 'program input' } as const
  const RUN = { kind: 'system', detail: 'run' } as const
  const stages: WriteStage[] = [
    { text: '# generated\n# end\n', cause: RUN },
    { text: '# generated\ndef a():\n    return 1\n# end\n', cause: PASTE },
    { text: '# generated\ndef a():\n    return 1\n# end\ndef b():\n    return 2\n', cause: PASTE },
  ]
  const compose = (from: string, edits: ReturnType<typeof reloadEdits>) => edits!.reduce((t, e) => applyChanges(t, e.changes) as string, from)

  it('is split back into the writes, each with its own label', () => {
    const edits = reloadEdits('', stages, '', stages[2].text)!
    expect(edits.map((e) => e.cause)).toEqual([RUN, PASTE, PASTE])
    expect(compose('', edits)).toBe(stages[2].text)
    // Recorded that way, the program's own lines are the program's, and only the pasted lines pasted.
    let seq = 0
    const events: CodeEvent[] = [
      { seq: ++seq, ts: 1, type: 'file.create', file: 'gen.py', content: '', cause: RUN },
      ...edits.map((e): CodeEvent => ({ seq: ++seq, ts: 2, type: 'edit', file: 'gen.py', changes: e.changes, cause: e.cause })),
    ]
    expect(labelled(events, 'gen.py', 'system')).toEqual(['# generated\n', '# end\n'])
    expect(summarize({ 'main.py': '' }, events)).toMatchObject({ externalPastes: 0, origin: { system: nonSpace('# generated# end') } })
  })

  it('a reload that takes the rest of the writes, from a file that held text before the run', () => {
    const prior = 'old notes\n'
    expect(reloadEdits(prior, stages, prior, stages[1].text)!.map((e) => e.cause)).toEqual([RUN, PASTE])
    const rest = reloadEdits(prior, stages, stages[1].text, stages[2].text)!
    expect(rest.map((e) => e.cause)).toEqual([PASTE])
    expect(compose(stages[1].text, rest)).toBe(stages[2].text)
    // The program wrote the file's own text back unchanged first: that write adds nothing.
    expect(reloadEdits(stages[0].text, stages, stages[0].text, stages[2].text)!.map((e) => e.cause)).toEqual([PASTE, PASTE])
  })

  it('is not matched when the text before or after is not the program’s writes in order', () => {
    // The editor held text the run did not start from.
    expect(reloadEdits('', stages, 'something else\n', stages[2].text)).toBeNull()
    // The reloaded text is none of the writes (the editor changed line endings, say).
    expect(reloadEdits('', stages, '', stages[2].text.replace(/\n/g, '\r\n'))).toBeNull()
    // Backwards.
    expect(reloadEdits('', stages, stages[2].text, stages[0].text)).toBeNull()
    expect(reloadEdits('', stages, '', '')).toBeNull()
    expect(RELOAD_UNMATCHED.kind).toBe('unknown')
  })
})

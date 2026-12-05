/**
 * A run the code runner never started (offline before the first run, a
 * blocked frame, the runner's files missing on the server, a start that timed
 * out) is not a crash and not a failed test: the student is told the runner
 * could not load, and the record says only that the run could not start,
 * with no test counts. Also: leaving the page before the workbench started,
 * and the reflection line after an automatic submit.
 * No student code runs here; the runner is a stand-in that returns results.
 */
import { describe, expect, it, vi } from 'vitest'
import { Runs, type RunsOptions } from '../ide/src/session/runs'
import { leavePage } from '../ide/src/session/leave'
import { sentReflection } from '../ide/src/session/submitFlow'
import type { CodeRunner, RunHandle, RunRequest, RunResult } from '../runner/src/client'
import { eventProblem, type CodeEvent, type Unsequenced } from '../src/lib/code/protocol'
import { summarize } from '../src/lib/code/summary'
import { buildIndex } from '../src/code/attemptIndex'
import { describeEvent, notStartedRuns, runEndings } from '../src/code/ui/describe'
import { runTone } from '../src/code/ui/Timeline'
import { testOutcome } from '../src/code/instructorRun'

const stream = (head = '') => ({ bytes: head.length, truncated: false, sha256: '', head, tail: '' })

type Pending = { req: RunRequest; handle: RunHandle; finish: (r: Partial<RunResult>, started?: boolean) => void }

/** A runner stand-in. `finish(result, started)`: `started` puts a 'started' event on the handle first, as the real runner does once the program is handed to its worker. */
function fakeRunner(throwOn: (req: RunRequest) => string | null = () => null) {
  const runs: Pending[] = []
  let n = 0
  const runner: CodeRunner = {
    ready: Promise.resolve({ protocol: 1, jspi: true, userAgent: 'test', manifest: {} as never }),
    preload() {},
    onRuntime: () => () => {},
    destroy() {},
    run(req) {
      const refused = throwOn(req)
      if (refused) throw new Error(refused)
      const events: RunHandle['events'][number][] = []
      const listeners: Array<(e: unknown) => void> = []
      let resolve!: (r: RunResult) => void
      const done = new Promise<RunResult>((r) => { resolve = r })
      const handle: RunHandle = {
        runId: `run${++n}`,
        events,
        on: (l) => { listeners.push(l as never); return () => {} },
        sendInput: () => {},
        closeInput: () => {},
        stop: () => resolve(result({ status: 'stopped' })),
        done,
      }
      const result = (r: Partial<RunResult>) => ({
        runId: handle.runId, status: 'ok', exitCode: 0, error: null, runnerMs: 5, startupMs: 0, warmStart: true,
        stdout: stream(), stderr: stream(), files: [], deletedFiles: [], filesReported: true, stdinMode: 'interactive' as never,
        jspi: true, packages: [], detail: null, language: req.language, durationMs: 5, ...r,
      } as RunResult)
      runs.push({
        req, handle,
        finish: (r, started = true) => {
          if (started) {
            const e = { type: 'started' as const, at: 0, warmStart: true, stdinMode: 'interactive' as const, jspi: true }
            events.push(e)
            listeners.forEach((l) => l(e))
          }
          resolve(result(r))
        },
      })
      return handle
    },
  }
  return { runner, runs }
}

function setup(over: Partial<RunsOptions> = {}, throwOn?: (req: RunRequest) => string | null) {
  const { runner, runs } = fakeRunner(throwOn)
  const events: Array<Unsequenced<CodeEvent>> = []
  const attached: unknown[] = []
  const out: string[] = []
  const problems: Array<string | null> = []
  const states: string[] = []
  const r = new Runs({
    runner,
    terminal: { write: (t: string) => out.push(t), onInput: () => ({ dispose() {} }), show() {}, focus() {} },
    language: 'python',
    entry: 'main.py',
    runSeconds: 10,
    tests: [{ name: 't1', stdin: '', expected: 'ok\n' }, { name: 't2', stdin: '', expected: 'ok\n' }],
    files: () => ({ 'main.py': 'print("ok")\n' }),
    record: (e) => { events.push(e); return events.length },
    attachRun: (x) => attached.push(x),
    applyFiles: async () => {},
    unsaved: () => false,
    onState: (s) => states.push(s.text),
    onRunnerProblem: (t) => problems.push(t),
    ...over,
  })
  return { r, runs, events, attached, out, problems, states }
}

const tick = () => new Promise((res) => setTimeout(res, 0))
/** The events as the server would number and store them. */
const numbered = (events: Array<Unsequenced<CodeEvent>>) => events.map((e, k) => ({ ...e, seq: k + 1 }) as CodeEvent)
const NOT_LOADED = { status: 'crashed' as const, detail: 'runtime failed to start: could not load runner assets: Failed to fetch' }

describe('Run when the runner never started the program', () => {
  it('tells the student the runner could not load, and records only that the run could not start', async () => {
    const s = setup()
    const done = s.r.run()
    await tick()
    s.runs[0].finish(NOT_LOADED, false)
    await done
    const text = s.out.join('')
    expect(text).toMatch(/the code runner could not load/)
    expect(text).not.toMatch(/stopped working|out of memory/)
    expect(s.problems).toEqual([expect.stringMatching(/could not load/)])
    expect(s.states.at(-1)).toBe('Did not run')
    const end = s.events.find((e) => e.type === 'run.end')!
    expect(end).toMatchObject({ status: 'not-started' })
    expect(eventProblem({ ...end, seq: 2 })).toBeNull()
    // Nothing ran, so nothing printed is uploaded.
    expect(s.attached).toEqual([])
  })

  it('in a browser that failed the can-it-run check, says so instead', async () => {
    const s = setup({ canRunPrograms: false })
    const done = s.r.run()
    await tick()
    s.runs[0].finish(NOT_LOADED, false)
    await done
    expect(s.out.join('')).toMatch(/this browser can’t run programs/)
  })

  it('a crash after the program started is still a crash', async () => {
    const s = setup()
    const done = s.r.run()
    await tick()
    s.runs[0].finish({ status: 'crashed', detail: 'the runner frame stopped responding' }, true)
    await done
    expect(s.events.find((e) => e.type === 'run.end')).toMatchObject({ status: 'crashed' })
    expect(s.out.join('')).toMatch(/stopped working/)
  })

  it('the next run that starts clears the notice', async () => {
    const s = setup()
    let done = s.r.run()
    await tick()
    s.runs[0].finish(NOT_LOADED, false)
    await done
    done = s.r.run()
    await tick()
    s.runs[1].finish({ stdout: stream('ok\n') }, true)
    await done
    expect(s.problems.at(-1)).toBeNull()
  })
})

describe('Run tests when the runner never started the program', () => {
  it('no test ran: no counts, no "0 of N passed", and the last test result stays the last one that ran', async () => {
    const s = setup()
    // An earlier test run that did run.
    let done = s.r.runTests()
    await tick(); s.runs[0].finish({ stdout: stream('ok\n') })
    await tick(); s.runs[1].finish({ stdout: stream('no\n') })
    await done
    done = s.r.runTests()
    await tick()
    s.runs[2].finish(NOT_LOADED, false)
    await done
    const ends = s.events.filter((e) => e.type === 'run.end')
    expect(ends[1]).toMatchObject({ status: 'not-started' })
    expect(ends[1]).not.toHaveProperty('passed')
    expect(ends[1]).not.toHaveProperty('failed')
    // The second test was never handed to the runner.
    expect(s.runs).toHaveLength(3)
    expect(s.out.join('')).not.toMatch(/Tests: 0 of 2 passed/)
    expect(s.out.join('')).toMatch(/Tests did not run\./)
    expect(s.states.at(-1)).toBe('Tests did not run')

    const events = numbered(s.events)
    for (const e of events) expect(eventProblem(e)).toBeNull()
    const sum = summarize({ 'main.py': 'print("ok")\n' }, events)
    // The roster's "Last test run" is the run that ran, 1 of 2 passed; the run that could not start is not a run.
    expect(sum).toMatchObject({ testsPassed: 1, testsFailed: 1, testsTotal: 2, runs: 1, runsNotStarted: 1, runCrashes: 0, runErrors: 0 })
  })

  it('some tests ran before the runner stopped loading: only those are counted, and the run says it did not run every test', async () => {
    const s = setup()
    const done = s.r.runTests()
    await tick(); s.runs[0].finish({ stdout: stream('ok\n') })
    await tick(); s.runs[1].finish(NOT_LOADED, false)
    await done
    const end = s.events.find((e) => e.type === 'run.end')!
    expect(end).toMatchObject({ passed: 1, failed: 0, total: 2 })
    expect(s.out.join('')).toMatch(/Tests: 1 of 2 run, 1 passed\./)
    const upload = s.attached[0] as { output: { tests: Array<{ passed: boolean | null; note: string | null }> } }
    expect(upload.output.tests.map((t) => t.passed)).toEqual([true, null])
    expect(upload.output.tests[1].note).toMatch(/Not run: the code runner could not load/)
    expect(summarize({ 'main.py': '' }, numbered(s.events))).toMatchObject({ testsPassed: 1, testsFailed: 0, testsComplete: false })
  })

  it('files the runner does not take: said, and nothing recorded, as for Run', async () => {
    const s = setup({ files: () => ({ 'main.py': 'print(1)\n', 'bad name!.py': '' }) })
    await s.r.runTests()
    expect(s.events).toEqual([])
    expect(s.runs).toHaveLength(0)
    expect(s.out.join('')).toMatch(/Could not start the program: the code runner does not take these files/)
    expect(s.problems.at(-1)).toMatch(/Could not start the program/)
  })

  it('a runner that still refuses once the test run is recorded: not a failed test either, and no counts', async () => {
    const s = setup({}, () => 'invalid workspace files (paths, sizes or count)')
    await s.r.runTests()
    const end = s.events.find((e) => e.type === 'run.end')!
    expect(end).toMatchObject({ status: 'not-started' })
    expect(end).not.toHaveProperty('passed')
    expect(s.out.join('')).toMatch(/Could not start the program: invalid workspace files/)
  })
})

describe('the record of a run that could not start', () => {
  const run = (k: number, tests = false) => [
    { seq: 0, ts: 1000 * k, type: 'run', runId: `r${k}`, language: 'python', entry: 'main.py', ...(tests ? { tests: true } : {}) },
  ] as CodeEvent[]
  const end = (k: number, status: string, extra: object = {}) => ({ seq: 0, ts: 1000 * k + 500, type: 'run.end', runId: `r${k}`, status, ms: 3, ...extra }) as CodeEvent
  const events = [
    ...run(1), end(1, 'ok'),
    ...run(2), end(2, 'error', { errorType: 'NameError' }),
    ...run(3), end(3, 'crashed'),
    ...run(4, true), end(4, 'not-started'),
  ].map((e, k) => ({ ...e, seq: k + 1 }))

  it('the server refuses a not-started run that reports test counts', () => {
    expect(eventProblem({ seq: 1, ts: 1, type: 'run.end', runId: 'r1', status: 'not-started', ms: 0 })).toBeNull()
    expect(eventProblem({ seq: 1, ts: 1, type: 'run.end', runId: 'r1', status: 'not-started', ms: 0, passed: 0, failed: 1, total: 1 })).toBe('bad run.end')
    for (const extra of [{ total: 2 }, { errorType: 'NameError' }, { errorLine: 3 }, { errorFile: 'main.py' }]) {
      expect(eventProblem({ seq: 1, ts: 1, type: 'run.end', runId: 'r1', status: 'not-started', ms: 0, ...extra })).toBe('bad run.end')
    }
  })

  it('counts runs that ran, and names errors, runner stops and runs that could not start apart', () => {
    const s = summarize({}, events)
    expect(s).toMatchObject({ runs: 3, runErrors: 1, runCrashes: 1, runsNotStarted: 1, testsPassed: null })
    expect(runEndings(s)).toBe('1 ended in an error, 1 ended when the runner stopped working')
    expect(runEndings({ runErrors: 0, runCrashes: 0 })).toBe('no errors')
    expect(notStartedRuns(s)).toBe('1 more run could not start in the browser, so nothing ran')
    expect(notStartedRuns({ runs: 0, runsNotStarted: 2 })).toBe('2 runs could not start in the browser, so nothing ran')
  })

  it('a not-started end only takes back a run it ends (a second end for the same run changes nothing)', () => {
    const twice = [...events, { ...end(4, 'not-started'), seq: events.length + 1 }]
    expect(summarize({}, twice)).toMatchObject({ runs: 3, runsNotStarted: 1 })
  })

  it('says it could not start: not a crash, and no test result', () => {
    const e = events.find((x) => x.type === 'run.end' && x.status === 'not-started')!
    expect(describeEvent(e, () => null)).toBe('The run could not start in the browser, so nothing ran')
    const index = buildIndex({}, events)
    const r = index.runs.find((x) => x.runId === 'r4')!
    expect(runTone(r)).toEqual({ shape: 'other', label: 'could not start, so nothing ran' })
  })

  it('the instructor’s own test run reads a runner that never started the same way', () => {
    const base = { stoppedHere: false, expected: 'x', actual: '', error: null, seconds: 10, detail: null }
    expect(testOutcome({ ...base, status: 'crashed', started: false }).passed).toBeNull()
    expect(testOutcome({ ...base, status: 'crashed', started: true }).passed).toBe(false)
  })
})

describe('leaving the workspace page', () => {
  const nav = () => ({ assign: vi.fn(), reload: vi.fn() })

  it('before the workbench started, goes at once and never waits for its host service', async () => {
    const n = nav()
    await leavePage('/c/tok/record/a1', null, n)
    expect(n.assign).toHaveBeenCalledWith('/c/tok/record/a1')
  })

  it('a host service that never answers does not hold the page: it goes after a short wait', async () => {
    const n = nav()
    const t0 = Date.now()
    await leavePage(null, () => new Promise(() => {}), n, 50)
    expect(n.reload).toHaveBeenCalledTimes(1)
    expect(Date.now() - t0).toBeLessThan(1000)
  })

  it('with the workbench running, goes through its expected-shutdown, once', async () => {
    const n = nav()
    const host = { withExpectedShutdown: vi.fn(async (run: () => Promise<void>) => { await run() }) }
    await leavePage('/x', async () => host, n)
    expect(host.withExpectedShutdown).toHaveBeenCalledTimes(1)
    expect(n.assign).toHaveBeenCalledTimes(1)
  })
})

describe('the Submitted screen after an automatic submit', () => {
  it('mentions a reflection only when one was asked for and the student had written some', () => {
    const end = { auto: true, already: false }
    expect(sentReflection(end, true, '')).toBe(false)
    expect(sentReflection(end, true, '   \n')).toBe(false)
    expect(sentReflection(end, false, 'text')).toBe(false)
    expect(sentReflection(end, true, 'I started with the tests.')).toBe(true)
    expect(sentReflection({ auto: false, already: false }, true, 'text')).toBe(false)
    expect(sentReflection({ auto: true, already: true }, true, 'text')).toBe(false)
  })
})

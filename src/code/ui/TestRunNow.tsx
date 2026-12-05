/**
 * For the instructor only: run the assignment's tests, hidden ones included,
 * on the student's files, now, in this browser.
 *
 * The student's browser never had the hidden tests, so nothing in the record
 * says how the work does on them. This runs them through the same sandboxed
 * runner the workspace uses (runner/: an iframe with an opaque origin and no
 * network, the program in a worker inside it), so student code never runs in
 * this page's origin or on the server. Only each test's input goes into the
 * frame; the expected output stays here and is compared here, the same way
 * the workspace compares (src/lib/code/testRun.ts).
 *
 * The result lives in this component's state and nowhere else: it is not
 * uploaded, not stored, and not part of the record or its counts.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { CodeRunner, RunHandle } from '../../../runner/src/client'
import { streamText, type RunnerStatus } from '../../lib/code/testRun'
import { runnableFiles, testOutcome } from '../instructorRun'
import type { AttemptRecord, CodeTest } from '../types'
import { LANGUAGE_NAME } from '../types'
import { clock, plural } from '../format'
import { Lock } from '../../ui/icons'

type Result = {
  test: CodeTest
  /** null: not run (stopped first, or it could not start). */
  passed: boolean | null
  actual: string | null
  note: string | null
  /** What the program wrote to its error output, or its error, when it did not pass. */
  errors: string | null
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'running'; text: string }
  | { kind: 'done'; at: number; stopped: boolean }
  | { kind: 'failed'; text: string }

function Pre({ label, text }: { label: string; text: string }) {
  return (
    <div className="min-w-0">
      <p className="mb-0.5 text-[10.5px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">{label}</p>
      <pre className="cr-scroll max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-white px-2 py-1 font-mono text-[11.5px] leading-[18px] text-slate-700 dark:bg-slate-900 dark:text-slate-200">{text}</pre>
    </div>
  )
}

export function TestRunNow({ record }: { record: AttemptRecord }) {
  const tests = record.config.tests
  const hidden = tests.filter((t) => t.hidden).length
  const language = record.config.language
  const entry = record.config.entry
  const seconds = record.config.settings.runSeconds ?? 10
  const stored = record.submission?.files ?? record.files
  const which = record.submission ? 'the submitted files' : 'the files the server held when this page loaded (the attempt is not submitted)'
  // Older attempts may hold file names the runner refuses; those are left out by name.
  const runnable = useMemo(() => runnableFiles(stored, entry), [stored, entry])
  const files = runnable.files

  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  const [results, setResults] = useState<Result[]>([])
  const runner = useRef<CodeRunner | null>(null)
  const active = useRef<RunHandle | null>(null)
  const stopped = useRef(false)
  const running = useRef(false)
  const live = useRef(true)
  /** Set when the runner itself could not start; the run then ends with this message. */
  const broken = useRef<string | null>(null)

  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
      stopped.current = true
      runner.current?.destroy()
      runner.current = null
    }
  }, [])

  async function run(): Promise<void> {
    if (running.current) return
    setResults([])
    if (runnable.blocked) {
      setPhase({ kind: 'failed', text: runnable.blocked })
      return
    }
    stopped.current = false
    broken.current = null
    running.current = true
    setPhase({ kind: 'running', text: `Starting ${LANGUAGE_NAME[language]}…` })
    try {
      if (!runner.current) {
        // Some browsers (Safari and others built on WebKit) cannot start programs in the
        // sandboxed runner at all; the workspace checks the same way before a student starts.
        const { canRunPrograms } = await import('../runnerProbe')
        const can = await canRunPrograms()
        if (!live.current) return
        if (!can) {
          setPhase({ kind: 'failed', text: 'This browser cannot run the code: it does not let the sandboxed runner start programs (Safari and other WebKit browsers block this). Open this page in Chrome, Microsoft Edge or Firefox to run the tests.' })
          return
        }
        const { createCodeRunner } = await import('../../../runner/src/client')
        if (!live.current) return
        const made = createCodeRunner({ baseUrl: '/code-runner/' })
        runner.current = made
        // The runner reports TypeScript's runtime as JavaScript's (one worker runs both).
        const runtime = language === 'python' ? 'python' : 'javascript'
        made.onRuntime((e) => {
          if (!live.current || e.language !== runtime) return
          if (e.state === 'loading') setPhase((p) => (p.kind === 'running' ? { kind: 'running', text: `Starting ${LANGUAGE_NAME[language]}… (the first run in this browser loads it)` } : p))
        })
        made.ready.catch((e: Error) => giveUp(made, `The runner could not start in this browser (${e.message}).`))
      }
      const r = runner.current
      r.preload(language)
      const out: Result[] = []
      for (const [k, test] of tests.entries()) {
        if (stopped.current) {
          out.push({ test, passed: null, actual: null, note: broken.current ? 'Not run.' : 'Not run: stopped before this test.', errors: null })
          continue
        }
        if (k > 0) setPhase({ kind: 'running', text: `Test ${k + 1} of ${tests.length}…` })
        let handle: RunHandle
        try {
          // Only the input goes to the program; what it should print stays on this page.
          handle = r.run({ language, files, entry, stdin: test.stdin, timeoutMs: seconds * 1000 })
        } catch (e) {
          out.push({ test, passed: null, actual: null, note: `Could not start: ${(e as Error).message}`, errors: null })
          continue
        }
        active.current = handle
        let started = false
        handle.on((e) => {
          if (e.type !== 'started') return
          started = true
          if (live.current && !stopped.current) setPhase({ kind: 'running', text: `Test ${k + 1} of ${tests.length}…` })
        })
        const res = await handle.done
        active.current = null
        if (!live.current) return
        const status = res.status as RunnerStatus
        const actual = streamText(res.stdout)
        if (status === 'stopped' && stopped.current && broken.current) {
          out.push({ test, passed: null, actual, note: 'No result.', errors: null })
          continue
        }
        const stderr = streamText(res.stderr)
        const errors = stderr || (res.error ? `${res.error.type}: ${res.error.message}` : '') || null
        // Files the program wrote and its exit details are its own claims; only the printed output is compared.
        const o = testOutcome({ status, started, stoppedHere: stopped.current, expected: test.expected, actual, error: res.error, seconds, detail: res.detail })
        out.push({ test, passed: o.passed, actual, note: o.note, errors: o.passed ? null : errors })
        setResults([...out])
      }
      setResults(out)
      setPhase(broken.current ? { kind: 'failed', text: broken.current } : { kind: 'done', at: Date.now(), stopped: stopped.current })
    } catch (e) {
      if (live.current) setPhase({ kind: 'failed', text: `The runner could not start in this browser: ${(e as Error).message}` })
    } finally {
      running.current = false
    }
  }

  /** The runner is unusable: end the run and start from a new runner next time. */
  function giveUp(r: CodeRunner, why: string): void {
    if (!live.current || runner.current !== r) return
    broken.current = why
    stopped.current = true
    runner.current = null
    r.destroy()
  }

  function stop(): void {
    stopped.current = true
    active.current?.stop()
  }

  const passed = results.filter((x) => x.passed === true).length
  const ran = results.filter((x) => x.passed !== null).length
  return (
    <section aria-label="Run the tests now in your browser" className="mx-4 mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 dark:border-slate-700 dark:bg-slate-800/40">
      <h3 className="text-[13px] font-semibold text-slate-800 dark:text-slate-100">Run the tests now in your browser</h3>
      <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
        Runs all {plural(tests.length, 'test')}{hidden > 0 && ` (${hidden} hidden from students)`} on {which}, in a sandbox in this browser, as the tests are set now.
      </p>
      <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">The result is shown here only: it is not saved and is not part of the record.</p>
      {runnable.left.length > 0 && !runnable.blocked && (
        <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
          Left out of the run: {runnable.left.map((l, k) => <span key={l.path}>{k > 0 && '; '}<span className="font-mono">{l.path}</span> ({l.why})</span>)}. The program runs without {runnable.left.length === 1 ? 'it' : 'them'}.
        </p>
      )}
      {runnable.blocked && <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">{runnable.blocked}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {phase.kind === 'running' ? (
          <>
            <button type="button" onClick={stop} className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:border-slate-400 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200">
              Stop
            </button>
            <span className="text-xs text-slate-500 dark:text-slate-400" role="status">{phase.text}</span>
          </>
        ) : (
          <button type="button" onClick={() => void run()} disabled={!!runnable.blocked} className="rounded-md bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-700 disabled:opacity-40 dark:bg-white dark:text-slate-900 dark:hover:bg-slate-200">
            {phase.kind === 'done' ? 'Run them again' : `Run ${plural(tests.length, 'test')}`}
          </button>
        )}
        {phase.kind === 'failed' && phase.text !== runnable.blocked && <span className="text-xs text-slate-600 dark:text-slate-300" role="status">{phase.text}</span>}
      </div>
      {results.length > 0 && (
        <div className="mt-2.5 border-t border-slate-200 pt-2 dark:border-slate-700">
          {phase.kind === 'done' && (
            <p className="text-xs font-medium text-slate-700 dark:text-slate-200" role="status">
              Run now in your browser, {clock(phase.at)}: {passed} of {tests.length} passed{ran < tests.length ? `, ${tests.length - ran} with no result` : ''}
            </p>
          )}
          <ul className="mt-1.5 space-y-1.5" aria-label="Results of the tests run now">
            {results.map((x, k) => (
              <li key={k} className="text-xs">
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-medium text-slate-700 dark:text-slate-200">{x.passed === true ? '✓' : x.passed === false ? '✗' : '–'}</span>
                  <span className="text-slate-700 dark:text-slate-200">{x.test.name}</span>
                  <span className="text-slate-500 dark:text-slate-400">{x.passed === true ? 'passed' : x.passed === false ? 'did not pass' : 'no result'}</span>
                  {x.test.hidden && <span className="inline-flex items-center gap-0.5 text-slate-500 dark:text-slate-400"><Lock size={10} /> hidden from students</span>}
                </span>
                {x.note && <p className="mt-0.5 pl-3 text-[11px] text-slate-500 dark:text-slate-400">{x.note}</p>}
                {x.passed === false && (
                  <div className="mt-1 grid gap-1.5 pl-3">
                    {x.test.stdin !== '' && <Pre label="Input" text={x.test.stdin} />}
                    <Pre label="Expected" text={x.test.expected || '(nothing)'} />
                    {x.actual !== null && <Pre label="Printed" text={x.actual || '(nothing)'} />}
                    {x.errors && <Pre label="Error output" text={x.errors} />}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

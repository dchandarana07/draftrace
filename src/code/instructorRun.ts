/**
 * The parts of the instructor's "Run the tests now" (src/code/ui/TestRunNow.tsx)
 * that decide things, kept DOM-free so they can be tested:
 *
 *  - runnableFiles: which of the stored files the code runner will take.
 *    Attempts recorded before file names had to suit the runner may hold
 *    names it refuses, and the runner refuses the whole request for one such
 *    name; those files are left out by name, and the run is refused with a
 *    reason only when it cannot work at all.
 *  - testOutcome: what one test's run means. A run that crashed or was cut
 *    short after the program started did not pass; only a runner that never
 *    started the program gives no result.
 */
import { LIMITS as RUNNER_LIMITS, isWorkspacePath, utf8Length } from '../../runner/src/protocol'
import { neverStarted, outputMatches, testNote, type RunnerError, type RunnerStatus } from '../lib/code/testRun'
import type { FileMap } from '../lib/code/protocol'

const mb = (bytes: number) => `${(bytes / 1_000_000).toLocaleString('en-US', { maximumFractionDigits: 1 })} MB`

export type Runnable = {
  /** The files to hand the runner (all of them when nothing is left out). */
  files: FileMap
  /** Files not handed over, and why, in path order. */
  left: Array<{ path: string; why: string }>
  /** Set when nothing can be run; says why in one sentence. */
  blocked: string | null
}

export function runnableFiles(all: FileMap, entry: string): Runnable {
  const files: FileMap = {}
  const left: Runnable['left'] = []
  let total = 0
  for (const path of Object.keys(all).sort()) {
    const text = all[path]
    if (!isWorkspacePath(path)) {
      left.push({ path, why: 'the code runner does not accept this file name' })
      continue
    }
    const size = utf8Length(text)
    if (size > RUNNER_LIMITS.maxFileBytes) {
      left.push({ path, why: `larger than the ${mb(RUNNER_LIMITS.maxFileBytes)} the code runner takes for one file` })
      continue
    }
    files[path] = text
    total += size
  }
  const entryLeft = left.find((l) => l.path === entry)
  let blocked: string | null = null
  if (!Object.prototype.hasOwnProperty.call(all, entry)) blocked = `${entry} is not among the files, so there is nothing to run.`
  else if (entryLeft) blocked = `${entry} cannot be run: ${entryLeft.why}.`
  else if (Object.keys(files).length > RUNNER_LIMITS.maxFiles) blocked = `The attempt has ${Object.keys(files).length} files; the code runner takes at most ${RUNNER_LIMITS.maxFiles}.`
  else if (total > RUNNER_LIMITS.maxTotalFileBytes) blocked = `The files come to ${mb(total)} together; the code runner takes at most ${mb(RUNNER_LIMITS.maxTotalFileBytes)}.`
  return { files, left, blocked }
}

export type TestOutcome = { passed: boolean | null; note: string | null }

/**
 * One test's run, in words. `started`: the runner reported that the program
 * was handed to its worker. `stoppedHere`: the instructor pressed Stop.
 */
export function testOutcome(r: {
  status: RunnerStatus
  started: boolean
  stoppedHere: boolean
  expected: string
  actual: string
  error: RunnerError | null
  seconds: number
  detail: string | null
}): TestOutcome {
  if (r.stoppedHere && r.status === 'stopped') return { passed: null, note: 'You stopped it before it finished.' }
  if (neverStarted(r.status, r.started)) {
    return { passed: null, note: `No result: the code runner did not start the program${r.detail ? ` (${r.detail})` : ''}.` }
  }
  if (r.status === 'crashed') {
    // After the program started, a crash is the run's own end: it did not produce the expected output.
    return { passed: false, note: `The run ended before the program finished: the worker running it stopped, as happens when a program runs out of memory${r.detail ? ` (${r.detail})` : ''}.` }
  }
  if (r.status === 'stopped') return { passed: false, note: 'The run was stopped before the program finished.' }
  const passed = r.status === 'ok' && outputMatches(r.expected, r.actual)
  return { passed, note: testNote(r.status, r.error, r.seconds) }
}

/**
 * How a program run ends in words, and whether a test passed. Shared by the
 * workspace (ide/src/session/runs.ts, through runModel.ts) and the record
 * page's instructor test run (src/code/ui/TestRunNow.tsx), so both compare
 * output the same way. (In both, a run that crashed after the program
 * started is a test that did not pass; the instructor's run gives no result
 * only when the runner never started the program: src/code/instructorRun.ts.) DOM-free.
 */

/** The runner's statuses (runner/src/protocol.ts RunStatus). */
export type RunnerStatus = 'ok' | 'error' | 'stopped' | 'timeout' | 'input-timeout' | 'output-limit' | 'crashed'

export type RunnerError = { type: string; message: string; file: string | null; line: number | null; traceback: string | null }

/** One sentence for the terminal and the record about how a run ended. */
export function endWords(status: RunnerStatus, seconds: number, error: RunnerError | null, ms: number | null): string {
  switch (status) {
    case 'ok': return ms === null ? 'Finished.' : `Finished in ${ms < 1000 ? `${Math.max(1, Math.round(ms))} ms` : `${(ms / 1000).toFixed(1)} s`}.`
    case 'error': return error ? `Ended with ${error.type}${error.line ? ` on line ${error.line}` : ''}${error.file && error.line ? ` of ${error.file}` : ''}.` : 'Ended with an error.'
    case 'stopped': return 'Stopped.'
    case 'timeout': return `Stopped after ${seconds} s, the time limit for a run.`
    case 'input-timeout': return 'Stopped: it waited too long for input.'
    case 'output-limit': return 'Stopped: it printed too much output.'
    case 'crashed': return 'The runner stopped working during this run (it may have run out of memory).'
  }
}

/**
 * The runner never started the program: it ended as 'crashed' with no
 * 'started' event (the runner frame or the language runtime could not load:
 * offline, blocked, its files missing on the server, or too slow to start).
 * Nothing ran, so such a run is neither a crash nor a test that did not
 * pass. `started`: the run's handle saw a 'started' event.
 */
export function neverStarted(status: RunnerStatus, started: boolean): boolean {
  return status === 'crashed' && !started
}

/** For the student, when a run could not start. `browserCannotRun`: this
 *  browser failed the workspace's check that it can run programs at all. */
export function notStartedWords(browserCannotRun: boolean): string {
  return browserCannotRun
    ? 'Your code did not run: this browser can’t run programs in the workspace. To run it, open this assignment in Chrome, Microsoft Edge or Firefox.'
    : 'Your code did not run: the code runner could not load. Check your internet connection and try again. If it keeps happening, reload the page.'
}

/** Output as compared with a test's expected output: line endings unified,
 *  spaces at line ends and blank lines at the end ignored. */
export function normalizeOutput(s: string): string {
  return s.replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n').replace(/\n+$/, '')
}

export function outputMatches(expected: string, actual: string): boolean {
  return normalizeOutput(expected) === normalizeOutput(actual)
}

/** Why a test did not pass beyond its output, or null. */
export function testNote(status: RunnerStatus, error: RunnerError | null, seconds: number): string | null {
  if (status === 'ok') return null
  return endWords(status, seconds, error, null)
}

/** A stream as the runner summarised it, as one text: when truncated, the start and the end. */
export function streamText(s: { head: string; tail: string; truncated: boolean }): string {
  return s.truncated && s.tail ? `${s.head}\n…\n${s.tail}` : s.head
}

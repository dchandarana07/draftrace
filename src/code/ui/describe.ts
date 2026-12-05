/** One plain sentence for the event at the playhead. DOM-free. */
import { noteBy, type CodeEvent } from '../../lib/code/protocol'
import { duration, num, plural } from '../format'
import { nonSpace } from '../attemptIndex'
import { NOTE_KIND_LABEL, detailWords } from '../originMeta'
import { shownWords, testClaim, type TestsAsOf } from '../testClaims'

const quote = (t: string) => {
  const one = t.replace(/\n/g, '⏎').replace(/\t/g, '⇥')
  return one.length > 24 ? `“${one.slice(0, 22)}…”` : `“${one}”`
}

/** `visibleTests`: tests the assignment shows students, to bound a reported test count. */
export function describeEvent(e: CodeEvent, lineOf: (file: string, offset: number) => number | null, visibleTests = Number.POSITIVE_INFINITY, testsAsOf: TestsAsOf = 'now'): string {
  switch (e.type) {
    case 'edit': {
      // Counts leave out spaces and line breaks, like every count on the page.
      const added = e.changes.reduce((s, c) => s + nonSpace(c.t), 0)
      const removed = e.changes.reduce((s, c) => s + nonSpace(c.r), 0)
      const line = lineOf(e.file, Math.min(...e.changes.map((c) => c.o)))
      const where = ` in ${e.file}${line ? `, line ${line}` : ''}`
      const one = e.changes.length === 1 ? e.changes[0] : null
      const what = one && one.t && one.t.length <= 24 ? quote(one.t) : plural(added, 'character')
      const replaced = removed && added ? `, replacing ${plural(removed, 'character')}` : ''
      const detail = detailWords(e.cause.detail)
      switch (e.cause.kind) {
        case 'type':
          return `Typed ${what}${replaced}${where}`
        case 'type.ime':
          return `Typed ${what} through an input method${replaced}${where}`
        case 'auto':
          if (e.cause.detail === 'indentation') return `The editor rewrote the indentation while typing${where}`
          return `The editor added ${what} while typing${where}`
        case 'delete':
          return `Deleted ${one && one.r.length <= 24 ? quote(one.r) : plural(removed, 'character')}${where}`
        case 'cut':
          return `Cut ${plural(removed, 'character')}${where}`
        case 'paste.external':
          if (e.cause.detail === 'program input') return `Pasted ${plural(added, 'character')} from outside the workspace into the program’s input, which wrote them into ${e.file}${line ? `, line ${line}` : ''}`
          return `Pasted ${plural(added, 'character')} from outside the workspace${replaced}${where}`
        case 'paste.internal':
          if (e.cause.detail === 'program input') return `Pasted ${plural(added, 'character')} copied inside the workspace into the program’s input, which wrote them into ${e.file}${line ? `, line ${line}` : ''}`
          return `Pasted ${plural(added, 'character')} copied inside the workspace${where}`
        case 'drop':
          return `Dropped in ${plural(added, 'character')}${where}`
        case 'completion':
          if (e.cause.detail === 'input method') return `The input method put in ${what}${where}, more characters than keys were pressed in it`
          return `Accepted a completion: ${what}${where}`
        case 'snippet':
          return `Inserted a snippet: ${what}${where}`
        case 'tool':
          return `Editor command${detail ? ` (${detail})` : ''}: +${num(added)} −${num(removed)} characters${where}`
        case 'undo':
          return `Undo: +${num(added)} −${num(removed)} characters${where}`
        case 'redo':
          return `Redo: +${num(added)} −${num(removed)} characters${where}`
        case 'system':
          if (e.cause.detail === 'run') return `The program wrote ${plural(added, 'character')} during a run${removed ? `, replacing ${plural(removed, 'character')}` : ''}${where}`
          return `The workspace changed the file${detail ? ` (${detail})` : ''}: +${num(added)} −${num(removed)}${where}`
        default:
          return `A change with no captured cause${detail ? ` (${detail})` : ''}: +${num(added)} −${num(removed)} characters${where}`
      }
    }
    case 'file.create':
      return e.content ? `Created ${e.file} with ${plural(nonSpace(e.content), 'character')} in it` : `Created ${e.file}`
    case 'file.delete':
      return `Deleted the file ${e.file}`
    case 'file.rename':
      return `Renamed ${e.file} to ${e.to}`
    case 'paste':
      return `Paste of ${plural(e.chars, 'character')} into ${e.file} (${e.origin === 'internal' ? 'copied inside the workspace' : 'from outside'})`
    case 'copy':
      return `${e.cut ? 'Cut' : 'Copied'} ${plural(e.chars, 'character')} in ${e.file}`
    case 'attention':
      return e.state === 'blur' ? 'The window lost focus' : e.state === 'hidden' ? 'The window was hidden' : e.state === 'focus' ? 'The window got focus back' : 'The window was visible again'
    case 'active':
      return e.file ? `Switched to ${e.file}` : 'Closed the last editor'
    case 'run':
      return `Ran ${e.entry}${e.tests ? ' with tests' : ''}`
    case 'run.end': {
      // The browser says only that the program never started (the runner did not load, or refused the files).
      if (e.status === 'not-started') return 'The run could not start in the browser, so nothing ran'
      const claim = testClaim(e.passed, e.failed, visibleTests, { total: e.total, status: e.status })
      // Test counts are what the student's browser sent; one above the visible tests is not a result.
      const t = !claim
        ? ''
        : claim.kind === 'beyond'
          ? `; the browser reported ${num(claim.passed)} of ${num(claim.passed + claim.failed)} tests passed, more tests than the ${num(claim.visibleTests)} ${shownWords(testsAsOf)}`
          : claim.complete === true
            ? `; the browser reported ${num(claim.passed)} of ${num(claim.ran)} tests passed`
            : claim.total !== null
              ? `; the browser reported ${num(claim.ran)} of ${num(claim.total)} tests run, ${num(claim.passed)} passed`
              : `; the browser reported ${plural(claim.ran, 'test')} run, ${num(claim.passed)} passed, and did not record how many the run set out to run`
      if (claim) {
        // A test run's status sums up its tests: the program errored, or ran out of time, in at least one.
        const how = e.status === 'stopped' ? 'was stopped' : e.status === 'ok' ? 'ended' : e.status === 'error' ? 'ended, with an error in at least one test' : e.status === 'timeout' ? 'ended, with at least one test reaching the time limit' : 'ended, with the runner crashing in at least one test'
        return `The test run ${how} after ${duration(e.ms)}${t}`
      }
      const what = 'The run'
      const how =
        e.status === 'error' ? `ended with ${e.errorType ?? 'an error'}${e.errorLine ? ` at line ${e.errorLine}` : ''}`
          : e.status === 'ok' ? 'ended without an error'
            : e.status === 'stopped' ? 'was stopped'
              : e.status === 'timeout' ? 'reached its time limit'
                : null
      if (!how) return `The runner crashed after ${duration(e.ms)}${t}`
      return `${what} ${how} after ${duration(e.ms)}${t}`
    }
    case 'note':
      if (noteBy(e) === 'workspace') return 'The workspace noted where pasted text came from'
      return e.kind === 'skipped' ? 'Chose not to add a note' : `Added a note (${(NOTE_KIND_LABEL[e.kind] ?? e.kind).toLowerCase()})`
    case 'meta': {
      const k = e.info.kind
      if (k === 'session') return 'Opened the workspace'
      if (k === 'scripted-input') return 'The browser marked input as not coming from the user'
      if (k === 'capture-degraded') return `The recorder reported a problem: ${String(e.info.detail ?? '')}`
      if (k === 'capture-integrity') return `The recorder lost track of ${String(e.info.file ?? 'a file')}`
      if (k === 'settings') return `Changed editor settings: ${String(e.info.keys ?? '')}`
      if (k === 'no-typed-input') return 'This browser could not pass typed input to the program in this run'
      if (k === 'program-input') {
        const chars = typeof e.info.chars === 'number' ? plural(e.info.chars, 'character') : 'Text'
        if (e.info.via === 'at-once') return `${chars} reached the program’s input in one piece, with no paste seen`
        const seen = e.info.fact === 'instructions' ? '; the workspace noted it was copied from its instructions' : e.info.fact === 'in-output' ? '; the workspace noted it had appeared in the program’s output' : ''
        return `Pasted ${chars} ${e.info.origin === 'internal' ? 'copied inside the workspace' : 'from outside the workspace'} into the program’s input${seen}`
      }
      return 'Recorder note'
    }
  }
}

/**
 * How the runs of an attempt ended, after their count: "no errors", or the
 * errors and runner stops among them ("1 ended in an error, 1 ended when the
 * runner stopped working"). Runs that could not start are not among them.
 */
export function runEndings(s: { runErrors: number; runCrashes?: number }): string {
  const crashes = s.runCrashes ?? 0
  const parts = [
    s.runErrors ? `${num(s.runErrors)} ended in an error` : '',
    crashes ? `${num(crashes)} ended when the runner stopped working` : '',
  ].filter(Boolean)
  return parts.length ? parts.join(', ') : 'no errors'
}

/** Runs the code runner never started, in words ("1 more run could not start…"; without
 *  "more" when no run started), or '' when there were none. */
export function notStartedRuns(s: { runs: number; runsNotStarted?: number }): string {
  const n = s.runsNotStarted ?? 0
  if (!n) return ''
  const more = s.runs > 0 ? ' more' : ''
  return `${n === 1 ? `1${more} run` : `${num(n)}${more} runs`} could not start in the browser, so nothing ran`
}

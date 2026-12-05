/**
 * Test results as the record pages state them. Every count of passed and
 * failed tests comes from the student's browser (a `run.end` event, or the
 * rows of an uploaded run output); the server never runs the code. A count
 * that is larger than the number of tests the assignment shows students
 * cannot be a run of those tests, so it is shown as what was reported, never
 * as a result. Same rule as boundTestClaims (src/lib/code/summary.ts), which
 * the server applies to stored summaries.
 *
 * A test run can end before it has run every test (the student pressed Stop,
 * or the time ran out). Its counts then cover only the tests that ran, so a
 * run is called complete only when it is known to have run all of them:
 * `total` (how many it set out to run) equals passed + failed. Runs recorded
 * before `total` existed ran every test unless they were stopped; a stopped
 * one is not known to be complete, and nothing here calls it so.
 */
import type { AttemptSummary } from '../lib/code/summary'
import type { CodeTest } from './types'
import { num } from './format'

export type TestClaim =
  /** Within the visible tests: a result as the browser reported it. `ran` is
   *  passed + failed; `total` the tests the run set out to run (null when not
   *  recorded); `complete` true when every one of them ran, false when some
   *  did not, null when the record cannot say. */
  | { kind: 'counts'; passed: number; failed: number; ran: number; total: number | null; complete: boolean | null }
  /** More tests than students are shown: reported, not a result. */
  | { kind: 'beyond'; passed: number; failed: number; visibleTests: number }

/** Tests the student is shown. The instructor's copy of the config lists hidden ones too. */
export function visibleTestCount(tests: readonly CodeTest[]): number {
  return tests.filter((t) => !t.hidden).length
}

/** When the tests a record is bounded by were counted: as the attempt was sealed, or now. */
export type TestsAsOf = 'seal' | 'now'

/**
 * The visible tests a record page bounds reported counts by, as the roster
 * does: those the summary stored at seal when it has them (the instructor may
 * have edited the tests since), else those the assignment shows students now.
 */
export function recordTestBound(record: { basis?: { asOf: TestsAsOf; visibleTests: number } | null; config: { tests: readonly CodeTest[] } }): { visibleTests: number; asOf: TestsAsOf } {
  return record.basis?.asOf === 'seal' && typeof record.basis.visibleTests === 'number'
    ? { visibleTests: record.basis.visibleTests, asOf: 'seal' }
    : { visibleTests: visibleTestCount(record.config.tests), asOf: 'now' }
}

/** "students are shown now" / "students were shown when the attempt was submitted". */
export const shownWords = (asOf: TestsAsOf) => (asOf === 'seal' ? 'students were shown when the attempt was submitted' : 'students are shown now')

/** The claim a `run.end` makes, or null when it reports no test counts.
 *  `total` and `status` are the run.end's own fields, when it has them. */
export function testClaim(
  passed: number | undefined,
  failed: number | undefined,
  visibleTests: number,
  run: { total?: number | null; status?: string } = {},
): TestClaim | null {
  if (passed === undefined && failed === undefined) return null
  const p = passed ?? 0
  const f = failed ?? 0
  const ran = p + f
  const planned = typeof run.total === 'number' ? run.total : null
  if (ran > visibleTests || (planned !== null && planned > visibleTests)) return { kind: 'beyond', passed: p, failed: f, visibleTests }
  // A total smaller than the tests counted is not a count of anything: read as not recorded.
  const total = planned !== null && planned >= ran ? planned : null
  const complete = total !== null ? ran === total : run.status === undefined || run.status === 'stopped' ? null : true
  return { kind: 'counts', passed: p, failed: f, ran, total, complete }
}

type SummaryWithTotal = AttemptSummary & { testsTotal?: number | null; testsComplete?: boolean | null; testsStatus?: string | null }

/**
 * A stored or live summary's last test result. Summaries bounded by the
 * server carry `testsBeyondVisible`; older ones are bounded here against
 * `visibleTests` when it is known. A summary made before it carried the run's
 * total or status cannot say the run was complete, so it is not called so.
 */
export function summaryTestClaim(s: SummaryWithTotal, visibleTests?: number): TestClaim | null {
  if (s.testsBeyondVisible) return { kind: 'beyond', ...s.testsBeyondVisible }
  if (s.testsPassed === null && s.testsFailed === null) return null
  const c = testClaim(s.testsPassed ?? undefined, s.testsFailed ?? undefined, visibleTests ?? Number.POSITIVE_INFINITY, { total: s.testsTotal ?? null, status: s.testsStatus ?? undefined })
  // The server's own reading of the run, when the summary has it, is the one the record makes too.
  if (c?.kind === 'counts' && s.testsComplete !== undefined && c.total === null) return { ...c, complete: s.testsComplete === true ? true : s.testsComplete === false ? false : null }
  return c
}

/** True only for a run known to have run every test, at least one, all passing. */
export function allPassed(c: TestClaim | null): boolean {
  return c?.kind === 'counts' && c.complete === true && c.ran > 0 && c.failed === 0
}

/** "2 of 2 passed", "2 of 5 run, 2 passed", "2 run, 2 passed" (how many it set
 *  out to run is not recorded), or "reported 50 of 50 passed". */
export function claimWords(c: TestClaim): string {
  if (c.kind === 'beyond') return `reported ${num(c.passed)} of ${num(c.passed + c.failed)} passed`
  if (c.ran === 0) return c.total ? `none of ${num(c.total)} run` : 'no tests run'
  if (c.complete === true) return `${num(c.passed)} of ${num(c.ran)} passed`
  if (c.total !== null) return `${num(c.ran)} of ${num(c.total)} run, ${num(c.passed)} passed`
  return `${num(c.ran)} run, ${num(c.passed)} passed`
}

/** Why a 'beyond' claim is shown as reported, as a sentence. The bound is the
 *  tests as they were at seal, or as they are set now (`asOf`). */
export function beyondWords(c: Extract<TestClaim, { kind: 'beyond' }>, asOf: TestsAsOf = 'now'): string {
  const shown = c.visibleTests === 0 ? 'no tests' : c.visibleTests === 1 ? '1 test' : `${num(c.visibleTests)} tests`
  return `More tests than the assignment ${asOf === 'seal' ? 'showed students when the attempt was submitted' : 'shows students now'} (${shown}), so the count is shown as reported, not as a result.`
}

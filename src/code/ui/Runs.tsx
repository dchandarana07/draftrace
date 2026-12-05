/**
 * Every program run: when, what happened, and the captured output. Picking
 * a run moves the files to the moment it finished, so the code that ran is
 * on screen next to its result.
 */
import { useState } from 'react'
import type { AttemptIndex, RunInfo } from '../attemptIndex'
import type { AttemptRecord } from '../types'
import { clock, duration, num, plural, sameDay, when } from '../format'
import { OUTPUT_NOT_KEPT } from '../../lib/code/runUpload'
import { beyondWords, testClaim, type TestsAsOf } from '../testClaims'
import { ChevronDown, ChevronRight, Lock } from '../../ui/icons'
import { RunGlyph, runTone } from './Timeline'
import { notStartedRuns, runEndings } from './describe'
import type { Viewer } from './Insertions'

function Block({ label, text, tone = 'plain' }: { label: string; text: string; tone?: 'plain' | 'error' }) {
  return (
    <div>
      <p className="mb-0.5 text-[10.5px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">{label}</p>
      <pre
        className={`cr-scroll max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md px-2.5 py-1.5 font-mono text-[11.5px] leading-[18px] ${
          tone === 'error' ? 'border-l-2 border-slate-400 bg-slate-50 text-slate-800 dark:border-slate-500 dark:bg-slate-800/70 dark:text-slate-100' : 'bg-slate-50 text-slate-700 dark:bg-slate-800/70 dark:text-slate-200'
        }`}
      >
        {text}
      </pre>
    </div>
  )
}

function RunOutput({ run, viewer, testNames, visibleTests, testsAsOf, noOutput }: { run: RunInfo; viewer: Viewer; testNames: ReadonlySet<string>; visibleTests: number; testsAsOf: TestsAsOf; noOutput: string }) {
  const o = run.output
  // Hidden tests are not the student's to see, even if a client reported them.
  const tests = (o?.tests ?? []).filter((t) => !(t.hidden && viewer === 'student'))
  const e = run.end
  const claim = e ? testClaim(e.passed, e.failed, visibleTests, { total: e.total, status: e.status }) : null
  const whose = viewer === 'student' ? 'your' : 'the student’s'
  const beyondLine = claim?.kind === 'beyond' && (
    <p className="text-xs text-slate-600 dark:text-slate-300">
      {whose.replace(/^./, (c) => c.toUpperCase())} browser reported {num(claim.passed)} of {num(claim.passed + claim.failed)} tests passed. {beyondWords(claim, testsAsOf)}
    </p>
  )
  if (!o || e?.status === 'not-started') {
    return (
      <div className="space-y-2">
        {beyondLine}
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {e?.status === 'not-started' ? `Nothing ran: this run could not start in ${whose} browser.` : noOutput}
        </p>
      </div>
    )
  }
  const notKept = o.detail === OUTPUT_NOT_KEPT
  return (
    <div className="space-y-2">
      {beyondLine}
      {run.inputs.length > 0 && (
        <p className="text-xs text-slate-600 dark:text-slate-300">
          {run.inputs.map((x, k) => (
            <span key={k} className="block">
              {x.via === 'at-once'
                ? `${plural(x.chars, 'character')} reached the program’s input in one piece, with no paste seen.`
                : `${plural(x.chars, 'character')} ${x.origin === 'internal' ? 'copied inside the workspace' : 'from outside the workspace'} ${x.chars === 1 ? 'was' : 'were'} pasted into the program’s input.`}
              {x.fact && ` The workspace noted that the same text ${x.fact === 'instructions' ? 'was copied from the assignment instructions it showed' : 'had appeared in the program’s output in the terminal'}.`}
            </span>
          ))}
        </p>
      )}
      {o.stdin !== null && o.stdin !== '' && <Block label="Input" text={o.stdin} />}
      {o.stdout && <Block label={o.stdout.truncated ? 'Output (shortened)' : 'Output'} text={o.stdout.text} />}
      {o.stderr && <Block label="Error output" text={o.stderr.text} tone="error" />}
      {o.error && (
        <Block
          label={`${o.error.type}${o.error.line ? ` at line ${o.error.line}${o.error.file && o.error.file !== run.entry ? ` of ${o.error.file}` : ''}` : ''}`}
          text={o.error.traceback ?? o.error.message}
          tone="error"
        />
      )}
      {tests.length > 0 && (
        <div>
          <p className="mb-0.5 text-[10.5px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">Tests, as {whose} browser reported them</p>
          <ul className="space-y-1">
            {tests.map((t, k) => (
              <li key={k} className="text-xs">
                <span className="inline-flex flex-wrap items-baseline gap-x-1.5">
                  <span className={`text-[11px] font-medium ${t.passed === true ? 'text-slate-500 dark:text-slate-400' : 'text-slate-800 dark:text-slate-100'}`}>{t.passed === true ? '✓' : t.passed === false ? '✗' : '–'}</span>
                  <span className="text-slate-700 dark:text-slate-200">{t.name}</span>
                  <span className="text-slate-500 dark:text-slate-400">{t.passed === true ? 'passed' : t.passed === false ? 'did not pass' : 'no result'}</span>
                  {t.hidden && <span className="text-slate-500 dark:text-slate-400">· hidden test</span>}
                  {!t.hidden && !testNames.has(t.name) && <span className="text-slate-500 dark:text-slate-400">· {viewer === 'student' ? 'not one of the tests shown to you now' : 'no test of this name in the assignment now'}</span>}
                </span>
                {t.note && <p className="mt-0.5 pl-3 text-[11px] text-slate-500 dark:text-slate-400">{t.note}</p>}
                {t.passed === false && (t.expected !== null || t.actual !== null) && (
                  <div className="mt-1 grid gap-1.5 pl-3 sm:grid-cols-2">
                    {t.expected !== null && <Block label="Expected" text={t.expected || '(nothing)'} />}
                    {t.actual !== null && <Block label="Got" text={t.actual || '(nothing)'} />}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {o.files && (
        <div className="text-xs text-slate-500 dark:text-slate-400">
          {o.files.kept.length > 0 && (
            <p>
              The program wrote {o.files.kept.map((p, k) => <span key={p}>{k > 0 && ', '}<span className="font-mono">{p}</span></span>)}; the workspace took {o.files.kept.length === 1 ? 'it' : 'them'} in.
            </p>
          )}
          {o.files.skipped.map((f) => (
            <p key={f.path}>
              The program wrote <span className="font-mono">{f.path}</span>; not taken into the workspace{f.reason ? ` (${f.reason})` : ''}.
            </p>
          ))}
        </div>
      )}
      {o.detail && <p className="text-xs text-slate-500 dark:text-slate-400">{o.detail}</p>}
      {e && !notKept && !tests.length && !o.error && !o.stdout && !o.stderr && <p className="text-xs text-slate-500 dark:text-slate-400">The program printed nothing.</p>}
    </div>
  )
}

export function RunList({
  index,
  record,
  onShowRun,
  openRun,
  setOpenRun,
}: {
  index: AttemptIndex
  record: AttemptRecord
  onShowRun: (run: RunInfo) => void
  openRun: string | null
  setOpenRun: (id: string | null) => void
}) {
  const viewer = record.viewer
  const tests = record.config.tests
  const [showTests, setShowTests] = useState(false)
  const s = index.summary
  const multiDay = index.sittings.length > 1 && !sameDay(index.sittings[0].startTs, index.sittings[index.sittings.length - 1].endTs)
  const testNames = new Set(tests.map((t) => t.name))
  const withOutput = index.runs.filter((r) => r.output).length
  const limits = record.runOutputLimits
  // The server keeps output for a bounded number of runs per attempt; past that, none is uploaded.
  const noOutput = limits && withOutput >= limits.runs
    ? `The output of this run was not kept: output is kept for the first ${num(limits.runs)} runs of an attempt. How the run ended is recorded above.`
    : 'No output was uploaded for this run.'
  // A run that could not start had nothing to keep: it is not counted as output not kept.
  const notKept = index.runs.filter((r) => r.output?.detail === OUTPUT_NOT_KEPT).length + (limits && withOutput >= limits.runs ? index.runs.filter((r) => !r.output && r.end?.status !== 'not-started').length : 0)
  return (
    <div>
      {viewer === 'instructor' && tests.length > 0 && (
        <h3 className="px-4 pt-3 text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">During the attempt</h3>
      )}
      <p className={`px-4 text-xs leading-relaxed text-slate-500 dark:text-slate-400 ${viewer === 'instructor' && tests.length > 0 ? 'pt-1' : 'pt-3'}`}>
        {index.runs.length === 0
          ? 'The program was never run.'
          : `${s.runs === 0 ? 'No run started' : `${num(s.runs)} run${s.runs === 1 ? '' : 's'}: ${runEndings(s)}`}.${notStartedRuns(s) ? ` ${notStartedRuns(s).replace(/^./, (c) => c.toUpperCase())}.` : ''} Picking one shows the files as they were when it finished. Results are as ${viewer === 'student' ? 'your' : 'the student’s'} browser reported them.`}
        {notKept > 0 && ` The output of ${plural(notKept, 'run')} was not kept (the attempt reached the server’s storage limit for program output); how ${notKept === 1 ? 'it' : 'each'} ended is still recorded.`}
        {viewer === 'instructor' && tests.length > 0 && ' The student’s browser was never sent a test while that test was marked hidden.'}
      </p>
      {index.runs.length > 0 && (
        <ol className="mt-2 divide-y divide-slate-100 dark:divide-slate-800">
          {index.runs.map((r, k) => {
            const tone = runTone(r, index.visibleTests)
            const open = openRun === r.runId
            return (
              <li key={r.runId}>
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => {
                    setOpenRun(open ? null : r.runId)
                    if (!open) onShowRun(r)
                  }}
                  className={`flex w-full items-center gap-2 px-4 py-2 text-left hover:bg-slate-50 focus-visible:bg-slate-50 focus-visible:outline-none dark:hover:bg-slate-800/60 ${open ? 'bg-slate-50 dark:bg-slate-800/40' : ''}`}
                >
                  {open ? <ChevronDown size={12} className="text-slate-500 dark:text-slate-400" /> : <ChevronRight size={12} className="text-slate-500 dark:text-slate-400" />}
                  <span className="w-5 text-right text-[11px] tabular-nums text-slate-500 dark:text-slate-400">{k + 1}</span>
                  <RunGlyph shape={tone.shape} />
                  <span className="min-w-0 flex-1 truncate text-[13px] text-slate-700 dark:text-slate-200">
                    {tone.label.replace(/^./, (c) => c.toUpperCase())}
                    {r.end?.errorLine ? <span className="text-slate-500 dark:text-slate-400"> · line {r.end.errorLine}</span> : null}
                  </span>
                  <span className="whitespace-nowrap text-[11px] tabular-nums text-slate-500 dark:text-slate-400">{multiDay ? when(r.ts) : clock(r.ts)}</span>
                </button>
                {open && (
                  <div className="cr-fade space-y-2 px-4 pb-3 pl-[52px]">
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      <span className="font-mono">{r.entry}</span>
                      {r.end && ` · ran for ${duration(r.end.ms)}`}
                      {r.tests && ' · with tests'}
                    </p>
                    <RunOutput run={r} viewer={viewer} testNames={testNames} visibleTests={index.visibleTests} testsAsOf={index.visibleTestsAsOf} noOutput={noOutput} />
                  </div>
                )}
              </li>
            )
          })}
        </ol>
      )}
      {tests.length > 0 && (
        <div className="border-t border-slate-100 px-4 py-2.5 dark:border-slate-800">
          <button type="button" onClick={() => setShowTests(!showTests)} aria-expanded={showTests} className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900 dark:text-slate-300">
            {showTests ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            The assignment’s tests ({tests.length})
          </button>
          {showTests && (
            <ul className="mt-2 space-y-2">
              {tests.map((t, k) => (
                <li key={k} className="text-xs">
                  <p className="flex items-center gap-1.5 font-medium text-slate-700 dark:text-slate-200">
                    {t.name}
                    {t.hidden && (
                      <span className="inline-flex items-center gap-0.5 font-normal text-slate-500 dark:text-slate-400">
                        <Lock size={10} /> hidden from students
                      </span>
                    )}
                  </p>
                  <div className="mt-1 grid gap-1.5 sm:grid-cols-2">
                    <Block label="Input" text={t.stdin || '(none)'} />
                    <Block label="Expected output" text={t.expected || '(nothing)'} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

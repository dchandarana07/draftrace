/**
 * What the workspace uploads for one run (`runs[].output` on
 * POST /api/code/attempts/:id/events, stored as `code_runs.output`), and the
 * builder that keeps it under the server's size check.
 *
 * Everything in it is what the student's browser reported. Program output and
 * test results come from the runner, where student code runs, so they are the
 * program's claims, not evidence (src/code/runOutput.ts reads it that way).
 *
 * DOM-free: built in the IDE, read by the record page, checked by the server.
 */
import { LIMITS } from './protocol'

export const RUN_UPLOAD_VERSION = 1

/** One output stream. When `truncated`, `head` is the start and `tail` the end of what was printed. */
export type UploadStream = { head: string; tail: string; truncated: boolean; bytes: number }

export type UploadTest = {
  name: string
  /** null when the test was not run (the student stopped the test run first). */
  passed: boolean | null
  stdin: string
  expected: string
  /** What the program printed (standard output only), or null when it did not run. */
  actual: string | null
  /** Why a test did not pass beyond the output, in plain words ("Stopped at the time limit."). */
  note: string | null
}

export type RunUpload = {
  v: typeof RUN_UPLOAD_VERSION
  kind: 'program' | 'tests'
  /** The runner's own status: ok, error, stopped, timeout, input-timeout, output-limit, crashed. */
  status: string
  /** Input the program was given: lines the student typed (one per line), or a test's input. */
  stdin: string | null
  stdout: UploadStream | null
  stderr: UploadStream | null
  error: { type: string; message: string; line: number | null; file: string | null; traceback: string | null } | null
  tests: UploadTest[]
  /** Files the program wrote: which the workspace took in, and which it left out and why. */
  files: { kept: string[]; skipped: Array<{ path: string; reason: string }> } | null
  /** One plain sentence about how the run ended, when the status alone does not say it. */
  detail: string | null
}

/** The server refuses a run whose JSON is longer than this (server/routes/code.ts, parseRuns). */
export const RUN_UPLOAD_MAX_JSON = 3 * LIMITS.runStreamChars
/** Kept well under the server's limit: JSON escaping and the other fields need room. */
const TARGET_JSON = Math.floor(RUN_UPLOAD_MAX_JSON * 0.85)

/** Cuts `s` to at most `n` UTF-16 units without splitting a surrogate pair. */
export function cut(s: string, n: number, fromEnd = false): string {
  if (s.length <= n) return s
  if (n <= 0) return ''
  if (fromEnd) {
    let start = s.length - n
    const c = s.charCodeAt(start)
    if (c >= 0xdc00 && c <= 0xdfff) start++
    return s.slice(start)
  }
  let end = n
  const c = s.charCodeAt(end - 1)
  if (c >= 0xd800 && c <= 0xdbff) end--
  return s.slice(0, end)
}

/** A stream as the runner summarised it (head streamed live, tail kept when truncated). */
export type StreamInput = { head: string; tail: string; truncated: boolean; bytes: number } | null

function streamWithin(s: StreamInput, budget: number): UploadStream | null {
  if (!s || (!s.head && !s.tail)) return null
  const headBudget = s.truncated ? Math.ceil(budget * 0.75) : budget
  const head = cut(s.head, headBudget)
  const tail = s.truncated ? cut(s.tail, budget - head.length, true) : ''
  return { head, tail, truncated: s.truncated || head.length < s.head.length, bytes: s.bytes }
}

/**
 * Builds the upload and shrinks the bulky fields until its JSON fits. Never
 * throws; the result always passes the server's size check.
 */
export function buildRunUpload(input: Omit<RunUpload, 'v' | 'stdout' | 'stderr'> & { stdout: StreamInput; stderr: StreamInput }): RunUpload {
  let budget = LIMITS.runStreamChars / 2
  for (let i = 0; i < 12; i++) {
    const out: RunUpload = {
      v: RUN_UPLOAD_VERSION,
      kind: input.kind,
      status: cut(input.status, 32),
      stdin: input.stdin === null ? null : cut(input.stdin, budget),
      stdout: streamWithin(input.stdout, budget),
      stderr: streamWithin(input.stderr, budget),
      error: input.error
        ? {
            type: cut(input.error.type, 200),
            message: cut(input.error.message, 2_000),
            line: input.error.line,
            file: input.error.file === null ? null : cut(input.error.file, LIMITS.pathChars),
            traceback: input.error.traceback === null ? null : cut(input.error.traceback, budget / 4),
          }
        : null,
      tests: input.tests.slice(0, 50).map((t) => ({
        name: cut(t.name, 120),
        passed: t.passed,
        stdin: cut(t.stdin, budget / 8),
        expected: cut(t.expected, budget / 8),
        actual: t.actual === null ? null : cut(t.actual, budget / 8),
        note: t.note === null ? null : cut(t.note, 300),
      })),
      files: input.files
        ? {
            kept: input.files.kept.slice(0, 50).map((p) => cut(p, LIMITS.pathChars)),
            skipped: input.files.skipped.slice(0, 50).map((s) => ({ path: cut(s.path, LIMITS.pathChars), reason: cut(s.reason, 200) })),
          }
        : null,
      detail: input.detail === null ? null : cut(input.detail, 500),
    }
    if (JSON.stringify(out).length <= TARGET_JSON) return out
    budget = Math.floor(budget / 2)
  }
  // Pathological input (every character escaped many times over): keep only the outline.
  return {
    v: RUN_UPLOAD_VERSION, kind: input.kind, status: cut(input.status, 32), stdin: null, stdout: null, stderr: null,
    error: null, tests: [], files: null, detail: 'The output was too large to keep.',
  }
}

/**
 * How much run output the server keeps for one attempt. Program output is
 * stored as the student's browser uploaded it, so it is bounded per attempt:
 * past `bytes`, a run keeps only a short outline (`runOutputOutline`); past
 * `runs`, nothing more is stored. The run's own events (`run`, `run.end`)
 * are in the event list either way.
 */
export const RUN_OUTPUT_LIMITS = { runs: 1_000, bytes: 6_000_000 } as const

const s = (v: unknown, max: number): string | null => (typeof v === 'string' ? cut(v, max) : null)
const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null)

function cleanStream(v: unknown): UploadStream | null {
  if (typeof v === 'string') return v ? { head: cut(v, LIMITS.runStreamChars), tail: '', truncated: v.length > LIMITS.runStreamChars, bytes: v.length } : null
  const o = rec(v)
  if (!o) return null
  const head = s(o.head, LIMITS.runStreamChars) ?? s(o.text, LIMITS.runStreamChars) ?? ''
  const tail = s(o.tail, LIMITS.runStreamChars) ?? ''
  if (!head && !tail) return null
  return { head, tail, truncated: o.truncated === true, bytes: n(o.bytes) ?? head.length + tail.length }
}

/**
 * An uploaded run output reduced to the RunUpload fields, as the server
 * stores and serves it. Unknown keys are dropped, and so is any test row
 * marked `hidden`: the workspace is never sent hidden tests, so it cannot
 * have run one. At most 50 rows. Rows named in `dropNames` are left out too
 * (the record page passes the hidden tests' names for the instructor; see
 * server/routes/code.ts servedRuns). Never throws.
 */
export function cleanRunUpload(raw: unknown, dropNames: ReadonlySet<string> = new Set()): RunUpload {
  const o = rec(raw) ?? {}
  const rows: UploadTest[] = []
  for (const t of Array.isArray(o.tests) ? o.tests.slice(0, 100) : []) {
    const r = rec(t)
    if (!r || r.hidden === true || r.hidden === 'true') continue
    const name = s(r.name, 120) ?? ''
    if (dropNames.has(name)) continue
    if (rows.length >= 50) break
    rows.push({
      name,
      passed: typeof r.passed === 'boolean' ? r.passed : null,
      stdin: s(r.stdin, 20_000) ?? '',
      expected: s(r.expected, 20_000) ?? '',
      actual: s(r.actual, LIMITS.runStreamChars),
      note: s(r.note, 300),
    })
  }
  const e = rec(o.error)
  const f = rec(o.files)
  const paths = (v: unknown) => (Array.isArray(v) ? v.slice(0, 50).flatMap((p) => (typeof p === 'string' ? [cut(p, LIMITS.pathChars)] : [])) : [])
  return {
    v: RUN_UPLOAD_VERSION,
    kind: o.kind === 'tests' ? 'tests' : 'program',
    status: s(o.status, 32) ?? '',
    stdin: s(o.stdin, LIMITS.runStreamChars),
    stdout: cleanStream(o.stdout),
    stderr: cleanStream(o.stderr),
    error: e
      ? {
          type: s(e.type, 200) ?? 'Error',
          message: s(e.message, 2_000) ?? '',
          line: n(e.line),
          file: s(e.file, LIMITS.pathChars),
          traceback: s(e.traceback, LIMITS.runStreamChars),
        }
      : null,
    tests: rows,
    files: f
      ? {
          kept: paths(f.kept),
          skipped: (Array.isArray(f.skipped) ? f.skipped.slice(0, 50) : []).flatMap((x) => {
            const r = rec(x)
            return r && typeof r.path === 'string' ? [{ path: cut(r.path, LIMITS.pathChars), reason: s(r.reason, 200) ?? '' }] : []
          }),
        }
      : null,
    detail: s(o.detail, 500),
  }
}

/** The words a run's outline carries when its output was not kept. */
export const OUTPUT_NOT_KEPT = 'The output of this run was not kept: this attempt reached its storage limit for program output.'

/** A run reduced to how it ended, for when the attempt's output budget is spent. */
export function runOutputOutline(u: RunUpload): RunUpload {
  return {
    v: RUN_UPLOAD_VERSION, kind: u.kind, status: u.status, stdin: null, stdout: null, stderr: null,
    error: u.error ? { type: u.error.type, message: cut(u.error.message, 300), line: u.error.line, file: u.error.file, traceback: null } : null,
    tests: u.tests.map((t) => ({ name: t.name, passed: t.passed, stdin: '', expected: '', actual: null, note: t.note })),
    files: null, detail: OUTPUT_NOT_KEPT,
  }
}

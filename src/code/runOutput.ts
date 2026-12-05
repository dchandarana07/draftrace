/**
 * Reads the captured output of one program run. The server stores whatever
 * the workspace uploaded (`code_runs.output`, typed `unknown`). The workspace
 * writes the shape in src/lib/code/runUpload.ts (`RunUpload`, v 1); this
 * still reads tolerantly, because the column holds whatever a client sent:
 * it takes what it recognises (stdout/stderr as text or as head/tail
 * summaries, an error object, test results, files the program wrote) and
 * ignores the rest. Nothing here throws on odd input.
 */

export type StreamText = { text: string; truncated: boolean; bytes: number | null }

export type RunTestResult = {
  name: string
  passed: boolean | null
  hidden: boolean
  stdin: string | null
  expected: string | null
  actual: string | null
  /** Why it did not pass beyond the output, e.g. the program stopped at the time limit. */
  note: string | null
}

export type RunOutputView = {
  stdin: string | null
  stdout: StreamText | null
  stderr: StreamText | null
  error: { type: string; message: string; line: number | null; file: string | null; traceback: string | null } | null
  tests: RunTestResult[]
  /** Files the program wrote: taken into the workspace, or left out with a reason. */
  files: { kept: string[]; skipped: Array<{ path: string; reason: string }> } | null
  detail: string | null
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null

function stream(v: unknown): StreamText | null {
  if (typeof v === 'string') return v ? { text: v, truncated: false, bytes: null } : null
  const o = obj(v)
  if (!o) return null
  const text = str(o.text)
  if (text !== null) return text ? { text, truncated: o.truncated === true, bytes: num(o.bytes) } : null
  const head = str(o.head) ?? ''
  const tail = str(o.tail) ?? ''
  const truncated = o.truncated === true
  if (!head && !tail) return null
  return { text: truncated && tail ? `${head}\n…\n${tail}` : head + tail, truncated, bytes: num(o.bytes) }
}

function lines(v: unknown): string | null {
  if (typeof v === 'string') return v
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.join('\n')
  return null
}

export function readRunOutput(raw: unknown): RunOutputView | null {
  const o = obj(raw)
  if (!o) return null
  const e = obj(o.error)
  const error = e
    ? {
        type: str(e.type) ?? 'Error',
        message: str(e.message) ?? '',
        line: num(e.line),
        file: str(e.file),
        traceback: str(e.traceback),
      }
    : null
  const tests: RunTestResult[] = []
  const rawTests = Array.isArray(o.tests) ? o.tests : Array.isArray(o.results) ? o.results : []
  for (const t of rawTests.slice(0, 100)) {
    const r = obj(t)
    if (!r) continue
    tests.push({
      name: str(r.name) ?? `Test ${tests.length + 1}`,
      passed: typeof r.passed === 'boolean' ? r.passed : typeof r.ok === 'boolean' ? r.ok : null,
      hidden: r.hidden === true,
      stdin: lines(r.stdin),
      expected: str(r.expected),
      actual: str(r.actual) ?? str(r.stdout),
      note: str(r.note),
    })
  }
  const f = obj(o.files)
  const kept = f && Array.isArray(f.kept) ? f.kept.filter((x): x is string => typeof x === 'string').slice(0, 50) : []
  const skipped: Array<{ path: string; reason: string }> = []
  for (const x of f && Array.isArray(f.skipped) ? f.skipped.slice(0, 50) : []) {
    const r = obj(x)
    if (r && typeof r.path === 'string') skipped.push({ path: r.path, reason: str(r.reason) ?? '' })
  }
  const view: RunOutputView = {
    stdin: lines(o.stdin),
    stdout: stream(o.stdout),
    stderr: stream(o.stderr),
    error,
    tests,
    files: kept.length || skipped.length ? { kept, skipped } : null,
    detail: str(o.detail),
  }
  const empty = !view.stdin && !view.stdout && !view.stderr && !view.error && !view.tests.length && !view.files && !view.detail
  return empty ? null : view
}

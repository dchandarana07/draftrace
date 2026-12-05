/**
 * Form logic for the instructor's coding-assignment dialog
 * (CodeAssignmentDialog.tsx). DOM-free so it can be unit-tested.
 *
 * Rules match parseConfig and the POST/PATCH handlers in
 * server/routes/code.ts, plus filesProblem/validPath in
 * src/lib/code/protocol.ts, so problems show next to the field
 * before a save is attempted. A few checks go further than the server where
 * the server would accept something that cannot work (see `validate`).
 *
 * The form keeps starter files and tests as arrays with stable ids: a rename
 * keeps the Run file selected, and two files given the same name are caught
 * here instead of collapsing into one key of a FileMap.
 */
import { LIMITS, validPath, type FileMap } from '../lib/code/protocol'
import type {
  CodeAssignmentInput,
  CodeAssignmentRow,
  CodeConfigRow,
  CodeLanguage,
  CodeTest,
} from './types'

/* ───────────────────────── limits (server/routes/code.ts) ───────────────────────── */

export const FORM_LIMITS = {
  titleChars: 300,
  /** The server cuts instructions to this length without saying so. */
  instructionsChars: 20_000,
  files: LIMITS.files,
  fileChars: LIMITS.fileChars,
  pathChars: LIMITS.pathChars,
  /** Total starter size, in UTF-16 code units (String.length), as the server counts it. */
  starterChars: 400_000,
  tests: 50,
  testNameChars: 120,
  testIoChars: 20_000,
  runSecondsMin: 1,
  runSecondsMax: 120,
  timeLimitMin: 1,
  timeLimitMax: 600,
} as const

/** The server parses these requests with a 1 MiB JSON limit (server/lib/recorderBody.ts smallJson). */
export const BODY_BYTES = 1024 * 1024

/** UTF-8 size of a request body as sent. */
export const bodyBytes = (body: unknown) => new TextEncoder().encode(JSON.stringify(body)).length

/** The runner's own default when no limit is set (runner/src/protocol.ts DEFAULT_TIMEOUT_MS). */
export const DEFAULT_RUN_SECONDS = 10

export const LANGUAGES: CodeLanguage[] = ['python', 'javascript', 'typescript']

/* ───────────────────────── form state ───────────────────────── */

export type StarterFile = { id: string; path: string; content: string }
export type TestCase = { id: string; name: string; stdin: string; expected: string; hidden: boolean }

/** Everything the dialog edits. Number and date fields stay as the strings
 *  the inputs hold, so a half-typed value is not lost or coerced. */
export type FormState = {
  title: string
  instructions: string
  language: CodeLanguage
  files: StarterFile[]
  /** id of the file Run executes. */
  entryId: string
  tests: TestCase[]
  runSeconds: string
  reflection: boolean
  /** Minutes per student; '' for no limit. */
  timeLimit: string
  /** datetime-local values (local time, minute precision); '' for none. */
  opensAt: string
  closesAt: string
  published: boolean
  /** New attempts only through a course launch; offered for assignments tied to a Canvas course. */
  lmsOnly: boolean
}

let counter = 0
/** Ids only need to be unique within one open dialog. */
export const newId = (prefix: string) => `${prefix}${++counter}`

const DEFAULT_STARTER: Record<CodeLanguage, { path: string; content: string }> = {
  python: {
    path: 'main.py',
    content: [
      '# input() reads one line of the test input. print() writes the output.',
      'line = input()',
      '',
      '# Write your solution here.',
      'print(line)',
      '',
    ].join('\n'),
  },
  javascript: {
    path: 'main.js',
    content: [
      '// await input() reads one line of the test input (null when there is none).',
      '// console.log() writes the output.',
      'const line = await input()',
      '',
      '// Write your solution here.',
      'console.log(line)',
      '',
    ].join('\n'),
  },
  typescript: {
    path: 'main.ts',
    content: [
      '// await input() reads one line of the test input (null when there is none).',
      '// console.log() writes the output.',
      'const line: string | null = await input()',
      '',
      '// Write your solution here.',
      'console.log(line)',
      '',
    ].join('\n'),
  },
}

export const defaultStarter = (language: CodeLanguage) => ({ ...DEFAULT_STARTER[language] })

export function emptyForm(language: CodeLanguage = 'python'): FormState {
  const file: StarterFile = { id: newId('f'), ...defaultStarter(language) }
  return {
    title: '',
    instructions: '',
    language,
    files: [file],
    entryId: file.id,
    tests: [],
    runSeconds: String(DEFAULT_RUN_SECONDS),
    reflection: true,
    timeLimit: '',
    opensAt: '',
    closesAt: '',
    published: false,
    lmsOnly: false,
  }
}

/** True when the starter is still exactly the untouched default for `language`. */
export function isDefaultStarter(files: StarterFile[], language: CodeLanguage): boolean {
  const d = DEFAULT_STARTER[language]
  return files.length === 1 && files[0].path === d.path && files[0].content === d.content
}

/** Switch language. The starter is replaced only if nobody has touched it;
 *  otherwise the instructor's files stay and `runFileWarning` flags a
 *  Run file whose extension no longer fits. */
export function changeLanguage(form: FormState, language: CodeLanguage): FormState {
  if (language === form.language) return form
  if (!isDefaultStarter(form.files, form.language)) return { ...form, language }
  const file: StarterFile = { id: newId('f'), ...defaultStarter(language) }
  return { ...form, language, files: [file], entryId: file.id }
}

export const EXTENSIONS: Record<CodeLanguage, string[]> = {
  python: ['.py'],
  javascript: ['.js', '.mjs', '.cjs'],
  typescript: ['.ts', '.mts', '.cts'],
}

/** A name for a new file that is not taken: helper.py, helper2.py, ... */
export function nextFileName(files: StarterFile[], language: CodeLanguage): string {
  const ext = EXTENSIONS[language][0]
  const taken = new Set(files.map((f) => f.path.trim()))
  for (let n = 1; ; n++) {
    const name = `helper${n === 1 ? '' : n}${ext}`
    if (!taken.has(name)) return name
  }
}

export const blankTest = (n: number): TestCase => ({ id: newId('t'), name: `Test ${n}`, stdin: '', expected: '', hidden: false })

/** A new test named "Test N" with a number not already used. */
export function nextTest(tests: TestCase[]): TestCase {
  const names = new Set(tests.map((t) => t.name.trim()))
  let n = tests.length + 1
  while (names.has(`Test ${n}`)) n++
  return blankTest(n)
}

/* ───────────────────────── validation ───────────────────────── */

/**
 * Errors keyed by field: 'title', 'instructions', 'files', 'entry', 'tests',
 * 'runSeconds', 'timeLimit', 'opensAt', 'closesAt', and per item
 * `file:<id>:path`, `file:<id>:content`, `test:<id>:name`, `test:<id>:stdin`,
 * `test:<id>:expected`. Messages are short and say what to do.
 */
export type FormErrors = Record<string, string>

/** Why a starter path is not acceptable, or null. Mirrors validPath with a
 *  specific reason for each case. */
export function pathProblem(raw: string): string | null {
  const p = raw.trim()
  if (!p) return 'Give the file a name.'
  if (p.length > FORM_LIMITS.pathChars) return `Keep the path to ${FORM_LIMITS.pathChars} characters.`
  if (p.includes('\\')) return 'Use / between folders, not \\.'
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(p)) return 'Remove the control character from the name.'
  if (p.startsWith('/')) return 'Paths are relative to the workspace: drop the leading /.'
  if (p.endsWith('/')) return 'End the path with a file name, not /.'
  const parts = p.split('/')
  if (parts.some((s) => s === '' || s === '.' || s === '..')) return 'Folder names cannot be empty, . or ..'
  if (!validPath(p)) return 'Not a valid file path.'
  // The runner (runner/src/protocol.ts isWorkspacePath) refuses the whole
  // workspace if any path breaks these, so every Run would fail.
  if (parts.length > RUNNER_PATH.segments) return `Use at most ${RUNNER_PATH.segments - 1} folders.`
  for (const seg of parts) {
    if (seg.length > RUNNER_PATH.segmentChars) return `Keep each name to ${RUNNER_PATH.segmentChars} characters.`
    if (!/^[A-Za-z0-9_]/.test(seg)) return 'Start each name with a letter, digit or _.'
    if (!RUNNER_PATH.segment.test(seg)) return 'Use only letters, digits, spaces, _ . and - in names.'
  }
  return null
}

/** What the code runner accepts in a workspace path (runner/src/protocol.ts). */
const RUNNER_PATH = { segments: 8, segmentChars: 100, segment: /^[A-Za-z0-9_][A-Za-z0-9_.\- ]{0,99}$/ }

/** Same request body, for telling whether anything was changed. */
export const sameForm = (a: FormState, b: FormState) => stable(toBody(a)) === stable(toBody(b))

const isWholeNumber = (s: string) => /^\d+$/.test(s.trim())

const count = (n: number) => n.toLocaleString('en-US')

/** Parses a datetime-local value; null when empty or not a date. */
export function parseLocal(value: string): Date | null {
  if (!value) return null
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d
}

/**
 * Same rules as the server, with these additions where the server would
 * accept something that cannot work for students:
 *  - two files with the same path (a FileMap would silently keep one);
 *  - a file whose path is also used as a folder (`a` and `a/b`);
 *  - a closing time at or before the opening time;
 *  - instructions longer than the server keeps (it truncates silently);
 *  - a path the code runner would refuse (it then refuses every Run);
 *  - a request over the server's 1 MiB body limit (it answers 413).
 * `locked` skips the fields that cannot change once students have started:
 * they will not be sent, so they cannot block a save.
 */
export function validate(form: FormState, opts: { locked?: boolean } = {}): FormErrors {
  const e: FormErrors = {}
  const title = form.title.trim()
  if (!title) e.title = 'Give the assignment a title.'
  else if (title.length > FORM_LIMITS.titleChars) e.title = `Keep the title to ${FORM_LIMITS.titleChars} characters (now ${count(title.length)}).`

  if (form.instructions.length > FORM_LIMITS.instructionsChars) {
    e.instructions = `Instructions can be ${count(FORM_LIMITS.instructionsChars)} characters at most (now ${count(form.instructions.length)}).`
  }

  if (!opts.locked) {
    if (form.files.length === 0) e.files = 'Add at least one starter file.'
    else if (form.files.length > FORM_LIMITS.files) e.files = `Use ${FORM_LIMITS.files} starter files at most (now ${form.files.length}).`
    const total = form.files.reduce((n, f) => n + f.content.length, 0)
    if (!e.files && total > FORM_LIMITS.starterChars) {
      e.files = `Starter files can total ${count(FORM_LIMITS.starterChars)} characters at most (now ${count(total)}).`
    }

    const paths = form.files.map((f) => f.path.trim())
    const seen = new Map<string, number>()
    for (const p of paths) seen.set(p, (seen.get(p) ?? 0) + 1)
    const fileSet = new Set(paths)
    form.files.forEach((f, i) => {
      const p = paths[i]
      const problem = pathProblem(f.path)
      if (problem) e[`file:${f.id}:path`] = problem
      else if ((seen.get(p) ?? 0) > 1) e[`file:${f.id}:path`] = 'Another file already has this name.'
      else {
        const parts = p.split('/')
        for (let k = 1; k < parts.length; k++) {
          const folder = parts.slice(0, k).join('/')
          if (fileSet.has(folder)) {
            e[`file:${f.id}:path`] = `${folder} is a file, so it cannot also be a folder.`
            break
          }
        }
      }
      if (f.content.length > FORM_LIMITS.fileChars) {
        e[`file:${f.id}:content`] = `This file is over ${count(FORM_LIMITS.fileChars)} characters (now ${count(f.content.length)}).`
      }
    })

    if (!form.files.some((f) => f.id === form.entryId)) e.entry = 'Choose the file that Run executes.'

    const t = form.timeLimit.trim()
    if (t && (!isWholeNumber(t) || Number(t) < FORM_LIMITS.timeLimitMin || Number(t) > FORM_LIMITS.timeLimitMax)) {
      e.timeLimit = `Use whole minutes from ${FORM_LIMITS.timeLimitMin} to ${FORM_LIMITS.timeLimitMax}, or leave it empty.`
    }
  }

  if (form.tests.length > FORM_LIMITS.tests) e.tests = `Use ${FORM_LIMITS.tests} tests at most (now ${form.tests.length}).`
  for (const t of form.tests) {
    const name = t.name.trim()
    if (!name) e[`test:${t.id}:name`] = 'Name the test.'
    else if (name.length > FORM_LIMITS.testNameChars) e[`test:${t.id}:name`] = `Keep the name to ${FORM_LIMITS.testNameChars} characters.`
    if (t.stdin.length > FORM_LIMITS.testIoChars) e[`test:${t.id}:stdin`] = `Input can be ${count(FORM_LIMITS.testIoChars)} characters at most (now ${count(t.stdin.length)}).`
    if (t.expected.length > FORM_LIMITS.testIoChars) e[`test:${t.id}:expected`] = `Expected output can be ${count(FORM_LIMITS.testIoChars)} characters at most (now ${count(t.expected.length)}).`
  }

  const r = form.runSeconds.trim()
  if (!isWholeNumber(r) || Number(r) < FORM_LIMITS.runSecondsMin || Number(r) > FORM_LIMITS.runSecondsMax) {
    e.runSeconds = `Use whole seconds from ${FORM_LIMITS.runSecondsMin} to ${FORM_LIMITS.runSecondsMax}.`
  }

  const opens = parseLocal(form.opensAt)
  const closes = parseLocal(form.closesAt)
  if (form.opensAt && !opens) e.opensAt = 'Not a valid date and time.'
  if (form.closesAt && !closes) e.closesAt = 'Not a valid date and time.'
  if (opens && closes && closes.getTime() <= opens.getTime()) e.closesAt = 'Set this after the opening time.'

  // The whole request has to fit the server's body limit; starter files and
  // tests are what make it large. Only checked once the parts are valid.
  if (!Object.keys(e).length) {
    const bytes = bodyBytes(toBody(form))
    if (bytes > BODY_BYTES) {
      e.size = `Starter files and tests together are too large to save (${(bytes / 1_048_576).toFixed(1)} MB; 1 MB at most). Shorten the largest files or tests.`
    }
  }
  return e
}

/** Problems that do not block a save but are probably mistakes. */
export function warnings(form: FormState, now = Date.now()): Record<string, string> {
  const w: Record<string, string> = {}
  const entry = form.files.find((f) => f.id === form.entryId)
  if (entry) {
    const p = entry.path.trim().toLowerCase()
    if (p && !EXTENSIONS[form.language].some((x) => p.endsWith(x))) {
      w.entry = `Run will execute ${entry.path.trim()} as ${LANGUAGE_LABEL[form.language]}.`
    }
  }
  const closes = parseLocal(form.closesAt)
  if (closes && closes.getTime() < now) w.closesAt = 'This time has passed: students cannot start, and work still open is submitted.'
  return w
}

const LANGUAGE_LABEL: Record<CodeLanguage, string> = { python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript' }

/* ───────────────────────── to and from the server ───────────────────────── */

/** datetime-local value (local time) for an ISO instant; '' for none. */
export function isoToLocalInput(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** ISO instant for a datetime-local value, which the browser gives in local time. */
export function localInputToIso(value: string): string | null {
  const d = parseLocal(value)
  return d ? d.toISOString() : null
}

/** Full POST body. Call only on a form that `validate` passed. */
export function toBody(form: FormState): Required<CodeAssignmentInput> {
  const starter: FileMap = {}
  for (const f of form.files) starter[f.path.trim()] = f.content
  const entry = form.files.find((f) => f.id === form.entryId)
  const tests: CodeTest[] = form.tests.map((t) => ({
    name: t.name.trim(),
    stdin: t.stdin,
    expected: t.expected,
    ...(t.hidden ? { hidden: true } : {}),
  }))
  const instructions = form.instructions.trim()
  const minutes = form.timeLimit.trim()
  return {
    title: form.title.trim(),
    instructions: instructions ? instructions : null,
    language: form.language,
    entry: entry ? entry.path.trim() : '',
    starter,
    tests,
    // PATCH replaces settings as a whole, so both keys always go together.
    settings: { runSeconds: Number(form.runSeconds.trim()), reflection: form.reflection },
    timeLimitMin: minutes ? Number(minutes) : null,
    unlockAt: localInputToIso(form.opensAt),
    lockAt: localInputToIso(form.closesAt),
    published: form.published,
    lmsOnly: form.lmsOnly,
  }
}

/** Fields the server refuses to change once a student has started (409 attempts_exist). */
export const LOCKED_KEYS = ['language', 'starter', 'entry', 'timeLimitMin'] as const

/** JSON with object keys sorted, so a starter compares equal whatever its key order. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`
  }
  return JSON.stringify(v ?? null)
}

/**
 * PATCH body: only the fields that differ from what was loaded. The server
 * refuses a PATCH that merely *mentions* language, starter, Run file or time
 * limit once attempts exist, even unchanged, so unchanged fields are never
 * sent, and with `locked` those four are never sent at all.
 */
export function toUpdateBody(current: FormState, loaded: FormState, opts: { locked?: boolean } = {}): CodeAssignmentInput {
  const now = toBody(current)
  const before = toBody(loaded)
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(now) as Array<keyof typeof now>) {
    if (opts.locked && (LOCKED_KEYS as readonly string[]).includes(key)) continue
    if (stable(now[key]) !== stable(before[key])) out[key] = now[key]
  }
  return out as CodeAssignmentInput
}

/** Form state for a saved assignment. Files are listed Run file first, then
 *  by path: the server stores them as jsonb, which does not keep key order. */
export function fromServer(assignment: CodeAssignmentRow, config: CodeConfigRow): FormState {
  const paths = Object.keys(config.starter ?? {}).sort((a, b) => {
    if (a === config.entry) return -1
    if (b === config.entry) return 1
    return a.localeCompare(b)
  })
  const files = paths.map((path) => ({ id: newId('f'), path, content: config.starter[path] }))
  const entry = files.find((f) => f.path === config.entry)
  return {
    title: assignment.title ?? '',
    instructions: assignment.instructions ?? '',
    language: config.language,
    files,
    entryId: entry?.id ?? '',
    tests: (config.tests ?? []).map((t) => ({
      id: newId('t'),
      name: t.name,
      stdin: t.stdin,
      expected: t.expected,
      hidden: t.hidden === true,
    })),
    runSeconds: String(config.settings?.runSeconds ?? DEFAULT_RUN_SECONDS),
    reflection: config.settings?.reflection === true,
    timeLimit: assignment.timeLimitMin == null ? '' : String(assignment.timeLimitMin),
    opensAt: isoToLocalInput(assignment.unlockAt),
    closesAt: isoToLocalInput(assignment.lockAt),
    // server/lib/assignmentGate.ts: only 'false' means unpublished.
    published: assignment.published !== 'false',
    lmsOnly: config.settings?.lmsOnly === true,
  }
}

/** After a 409 attempts_exist: keep the instructor's other edits, put the
 *  locked fields back to what the server holds. */
export function restoreLocked(current: FormState, fresh: FormState): FormState {
  return { ...current, language: fresh.language, files: fresh.files, entryId: fresh.entryId, timeLimit: fresh.timeLimit }
}

/* ───────────────────────── Tab in the starter editor ───────────────────────── */

export type TextEdit = {
  /** Range of `value` to replace. */
  from: number
  to: number
  insert: string
  /** Selection after the edit. */
  selStart: number
  selEnd: number
}

/**
 * What Tab / Shift+Tab does in a plain textarea, as a single replacement so
 * the caller can apply it with execCommand('insertText') and keep native
 * undo. Tab with no line break in the selection inserts one indent at the
 * caret (replacing any selection). Tab across lines indents every selected
 * line; Shift+Tab removes up to one indent from each selected line.
 * Returns null when there is nothing to do.
 */
export function indentEdit(value: string, start: number, end: number, unit: string, outdent: boolean): TextEdit | null {
  const multiline = value.slice(start, end).includes('\n')
  if (!outdent && !multiline) {
    return { from: start, to: end, insert: unit, selStart: start + unit.length, selEnd: start + unit.length }
  }
  const lineStart = value.lastIndexOf('\n', start - 1) + 1
  // A selection that ends at the start of a line does not include that line.
  const lastChar = end > start && value[end - 1] === '\n' ? end - 1 : end
  const nl = value.indexOf('\n', lastChar)
  const lineEnd = nl === -1 ? value.length : nl
  const lines = value.slice(lineStart, lineEnd).split('\n')
  let firstDelta = 0
  let total = 0
  const changed = lines.map((line, i) => {
    if (!outdent) {
      if (i === 0) firstDelta = unit.length
      total += unit.length
      return unit + line
    }
    let n = 0
    if (line.startsWith('\t')) n = 1
    else while (n < unit.length && line[n] === ' ') n++
    if (i === 0) firstDelta = -n
    total -= n
    return line.slice(n)
  })
  if (total === 0) return null
  const insert = changed.join('\n')
  const selStart = Math.max(lineStart, start + firstDelta)
  return { from: lineStart, to: lineEnd, insert, selStart, selEnd: Math.max(selStart, end + total) }
}

/** Indent unit for the language's usual style. */
export const indentUnit = (language: CodeLanguage) => (language === 'python' ? '    ' : '  ')

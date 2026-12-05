/**
 * Message protocol between the three parties of the runner:
 *
 *   host page (app origin)  <== MessagePort ==>  runner frame (opaque origin)  <== Worker.postMessage ==>  run worker (opaque origin, runs student code)
 *
 * Trust: the host trusts nothing that comes out of the frame; the frame trusts
 * nothing that comes out of a worker (student code shares the worker's realm,
 * so anything the worker can say, student code can say). Every message is
 * validated with the functions below before it is acted on. Validators return
 * a fresh, typed object built from checked fields, or null.
 */

export const PROTOCOL_VERSION = 1

export type Language = 'python' | 'javascript' | 'typescript'
export const LANGUAGES: readonly Language[] = ['python', 'javascript', 'typescript']
export type WorkerKind = 'python' | 'js'
export const workerKindFor = (language: Language): WorkerKind => (language === 'python' ? 'python' : 'js')

export type StreamName = 'stdout' | 'stderr'

export type RunStatus =
  | 'ok' // program finished, exit code 0
  | 'error' // uncaught exception, syntax error or non-zero exit
  | 'stopped' // stop() was called
  | 'timeout' // wall-clock limit hit while the program was running
  | 'input-timeout' // waited too long for a line of input
  | 'output-limit' // a stream exceeded the hard output limit
  | 'crashed' // the worker or the whole runner frame died (e.g. out of memory)

export type StdinMode = 'interactive' | 'batch'

/** Hard ceilings. Requests above them are refused, not clamped silently. */
export const LIMITS = {
  maxFiles: 200,
  maxPathLength: 200,
  maxFileBytes: 1_000_000,
  maxTotalFileBytes: 5_000_000,
  maxStdinBytes: 1_000_000,
  maxInputLineBytes: 64_000,
  maxTimeoutMs: 300_000,
  maxInputIdleMs: 3_600_000,
  /** Output kept per stream: the first `headBytes` are streamed live, the last `tailBytes` are kept. */
  headBytes: 192 * 1024,
  tailBytes: 64 * 1024,
  /** A stream that produces more than this is killed with status 'output-limit'. */
  killBytes: 32 * 1024 * 1024,
  /** Largest single output message a worker may send (the frame drops the run if exceeded). */
  maxChunkChars: 1_000_000,
  /** Files the program created or changed, reported back after the run. */
  maxReportedFiles: 50,
  maxReportedFileBytes: 256 * 1024,
  maxReportedTotalBytes: 1024 * 1024,
  maxErrorTextChars: 20_000,
  maxAssetBytes: 64 * 1024 * 1024,
} as const

export const DEFAULT_TIMEOUT_MS = 10_000
export const DEFAULT_INPUT_IDLE_MS = 10 * 60_000

export interface RunLimits {
  /** Wall-clock budget while the program is running (time spent waiting for input does not count). */
  timeoutMs: number
  /** How long the program may wait for one line of input. */
  inputIdleMs: number
}

export interface RunErrorInfo {
  /** e.g. "ZeroDivisionError", "SyntaxError", "TypeError", "MemoryError", "RangeError". */
  type: string
  message: string
  /** Workspace-relative file the error points at, when known. */
  file: string | null
  /** 1-based line in that file, when known. */
  line: number | null
  column: number | null
  /** Student-facing traceback/stack with runner-internal frames removed. */
  traceback: string | null
}

export interface ReportedFile {
  path: string
  size: number
  encoding: 'utf-8' | 'base64'
  content: string
  truncated: boolean
}

export interface StreamSummary {
  /** UTF-8 bytes the program wrote to this stream (all of it, not just what was kept). */
  bytes: number
  truncated: boolean
  /** Hex SHA-256 of the full stream as UTF-8, computed by the frame. */
  sha256: string
  /** Text that was streamed live (the first headBytes). */
  head: string
  /** The last tailBytes, only when truncated (otherwise ""). */
  tail: string
}

// ---------------------------------------------------------------- host -> frame

export interface WorkspaceFiles { [path: string]: string }

export interface HostRunMsg {
  t: 'run'
  runId: string
  language: Language
  files: WorkspaceFiles
  entry: string
  /** Batch stdin. When present, input() reads these lines and then gets EOF, even if interactive input is available. */
  stdin: string | null
  limits: RunLimits
}
export type HostToFrame =
  | { t: 'connect'; protocol: number; manifest: Manifest; options: FrameOptions }
  | HostRunMsg
  | { t: 'input'; runId: string; line: string | null }
  | { t: 'stop'; runId: string }
  | { t: 'preload'; language: Language }
  | { t: 'asset'; reqId: number; ok: true; path: string; buffer: ArrayBuffer }
  | { t: 'asset'; reqId: number; ok: false; path: string; error: string }
  | { t: 'ping'; n: number }

export interface FrameOptions {
  /** Testing/diagnostics: pretend JSPI is missing (hides WebAssembly.Suspending in workers before Pyodide loads). */
  forceBatchStdin: boolean
}

export interface ManifestFile { path: string; size: number; sha256: string }
export interface Manifest {
  build: string
  pyodideVersion: string
  sucraseVersion: string
  pythonPackages: string[]
  files: ManifestFile[]
}

// ---------------------------------------------------------------- frame -> host

export interface FrameDoneMsg {
  t: 'done'
  runId: string
  status: RunStatus
  exitCode: number | null
  error: RunErrorInfo | null
  /** Measured by the frame: from handing the run to the worker until it ended. */
  runnerMs: number
  /** Time spent waiting for a worker to be ready (0 when a warm spare was used). */
  startupMs: number
  warmStart: boolean
  stdout: StreamSummary
  stderr: StreamSummary
  files: ReportedFile[]
  deletedFiles: string[]
  /** False when the run ended by stop/timeout/crash: the worker was killed before it could report files. */
  filesReported: boolean
  stdinMode: StdinMode
  jspi: boolean
  packages: string[]
  /** Free-text detail for crashed/limit statuses. */
  detail: string | null
}

export type FrameToHost =
  | { t: 'ready'; protocol: number; jspi: boolean; userAgent: string }
  | { t: 'asset-request'; reqId: number; path: string }
  | { t: 'started'; runId: string; warmStart: boolean; stdinMode: StdinMode; jspi: boolean }
  | { t: 'output'; runId: string; stream: StreamName; text: string }
  | { t: 'output-truncated'; runId: string; stream: StreamName }
  | { t: 'input-request'; runId: string }
  | { t: 'stdin-echo'; runId: string; text: string }
  | { t: 'runtime'; language: Language; state: 'loading' | 'ready' | 'failed'; ms: number; detail: string | null }
  | FrameDoneMsg
  | { t: 'pong'; n: number }

// ---------------------------------------------------------------- frame <-> worker

export interface BootMsg {
  t: 'boot'
  kind: WorkerKind
  /** The worker bundle's own source; the data: URL bootstrap imports it from a blob. */
  code: ArrayBuffer
  baseUrl: string
  /** Core assets (Pyodide loader, wasm, stdlib, lock) keyed by manifest path. */
  assets: Record<string, ArrayBuffer>
  /** Python packages to load while warming (hint from the previous run). */
  warmPackages: string[]
  forceBatchStdin: boolean
}
export interface WorkerRunMsg {
  t: 'run'
  files: WorkspaceFiles
  entry: string
  language: Language
  /** Lines for batch mode; null means interactive. */
  stdinLines: string[] | null
}
export type FrameToWorker =
  | BootMsg
  | WorkerRunMsg
  /** Load these packages now, while idle (spare worker), so the next run imports them fast. */
  | { t: 'warm'; packages: string[] }
  | { t: 'input'; line: string | null }
  | { t: 'asset'; reqId: number; ok: true; buffer: ArrayBuffer }
  | { t: 'asset'; reqId: number; ok: false; error: string }

export interface WorkerDoneMsg {
  t: 'done'
  exitCode: number | null
  error: RunErrorInfo | null
  files: ReportedFile[]
  deletedFiles: string[]
  packages: string[]
}
export type WorkerToFrame =
  | { t: 'ready'; jspi: boolean; ms: number; packages: string[] }
  | { t: 'boot-failed'; message: string }
  | { t: 'output'; stream: StreamName; text: string }
  | { t: 'input-request' }
  | { t: 'stdin-echo'; text: string }
  | { t: 'asset-request'; reqId: number; path: string }
  | WorkerDoneMsg

/** Batch stdin text -> lines (a trailing newline does not add an empty line). null stays null. */
export function splitStdin(stdin: string | null): string[] | null {
  if (stdin === null) return null
  const lines = stdin.split(/\r?\n/)
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines
}

// ---------------------------------------------------------------- validation helpers

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max
const isInt = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max
const isBool = (v: unknown): v is boolean => typeof v === 'boolean'
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const isId = (v: unknown): v is string => typeof v === 'string' && ID_RE.test(v)
const STATUSES: readonly RunStatus[] = ['ok', 'error', 'stopped', 'timeout', 'input-timeout', 'output-limit', 'crashed']
const isStream = (v: unknown): v is StreamName => v === 'stdout' || v === 'stderr'
const isLanguage = (v: unknown): v is Language => typeof v === 'string' && (LANGUAGES as readonly string[]).includes(v)

/** Workspace paths: relative, '/'-separated, no '.'/'..' segments, conservative characters. */
const PATH_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.\- ]{0,99}$/
export function isWorkspacePath(p: unknown): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.length > LIMITS.maxPathLength) return false
  const parts = p.split('/')
  if (parts.length > 8) return false
  return parts.every((s) => PATH_SEGMENT.test(s) && s !== '.' && s !== '..')
}

/** Asset paths below the runner base: one optional "pyodide/" prefix and a plain file name. */
const ASSET_RE = /^(pyodide\/)?[A-Za-z0-9][A-Za-z0-9._+-]{0,200}$/
export const isAssetPath = (p: unknown): p is string => typeof p === 'string' && ASSET_RE.test(p) && !p.includes('..')

export const utf8Length = (s: string): number => {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) { n += 4; i++ }
    else n += 3
  }
  return n
}

export function validateFiles(v: unknown): WorkspaceFiles | null {
  if (!isObj(v)) return null
  const out: WorkspaceFiles = Object.create(null)
  let total = 0
  const keys = Object.keys(v)
  if (keys.length === 0 || keys.length > LIMITS.maxFiles) return null
  for (const k of keys) {
    const content = v[k]
    if (!isWorkspacePath(k) || typeof content !== 'string') return null
    const size = utf8Length(content)
    if (size > LIMITS.maxFileBytes) return null
    total += size
    out[k] = content
  }
  return total <= LIMITS.maxTotalFileBytes ? out : null
}

export function validateLimits(v: unknown): RunLimits | null {
  if (!isObj(v)) return null
  if (!isInt(v.timeoutMs, 100, LIMITS.maxTimeoutMs) || !isInt(v.inputIdleMs, 100, LIMITS.maxInputIdleMs)) return null
  return { timeoutMs: v.timeoutMs, inputIdleMs: v.inputIdleMs }
}

function validateManifest(v: unknown): Manifest | null {
  if (!isObj(v) || !isStr(v.build, 100) || !isStr(v.pyodideVersion, 40) || !isStr(v.sucraseVersion, 40)) return null
  if (!Array.isArray(v.pythonPackages) || !v.pythonPackages.every((p) => isStr(p, 100))) return null
  if (!Array.isArray(v.files) || v.files.length > 2000) return null
  const files: ManifestFile[] = []
  for (const f of v.files) {
    if (!isObj(f) || !isAssetPath(f.path) || !isInt(f.size, 0, LIMITS.maxAssetBytes) || !isStr(f.sha256, 64)) return null
    files.push({ path: f.path, size: f.size, sha256: f.sha256 })
  }
  return { build: v.build, pyodideVersion: v.pyodideVersion, sucraseVersion: v.sucraseVersion, pythonPackages: [...v.pythonPackages] as string[], files }
}

// ---------------------------------------------------------------- frame-side validation of host messages

export function parseHostToFrame(d: unknown): HostToFrame | null {
  if (!isObj(d)) return null
  switch (d.t) {
    case 'connect': {
      const manifest = validateManifest(d.manifest)
      if (d.protocol !== PROTOCOL_VERSION || !manifest || !isObj(d.options) || !isBool(d.options.forceBatchStdin)) return null
      return { t: 'connect', protocol: PROTOCOL_VERSION, manifest, options: { forceBatchStdin: d.options.forceBatchStdin } }
    }
    case 'run': {
      const files = validateFiles(d.files)
      const limits = validateLimits(d.limits)
      if (!isId(d.runId) || !isLanguage(d.language) || !files || !limits) return null
      if (!isWorkspacePath(d.entry) || !(d.entry in files)) return null
      if (d.stdin !== null && !(isStr(d.stdin, LIMITS.maxStdinBytes))) return null
      return { t: 'run', runId: d.runId, language: d.language, files, entry: d.entry, stdin: d.stdin as string | null, limits }
    }
    case 'input':
      if (!isId(d.runId) || !(d.line === null || isStr(d.line, LIMITS.maxInputLineBytes))) return null
      return { t: 'input', runId: d.runId, line: d.line as string | null }
    case 'stop':
      return isId(d.runId) ? { t: 'stop', runId: d.runId } : null
    case 'preload':
      return isLanguage(d.language) ? { t: 'preload', language: d.language } : null
    case 'asset':
      if (!isInt(d.reqId, 0, Number.MAX_SAFE_INTEGER) || !isAssetPath(d.path)) return null
      if (d.ok === true && d.buffer instanceof ArrayBuffer && d.buffer.byteLength <= LIMITS.maxAssetBytes) return { t: 'asset', reqId: d.reqId, ok: true, path: d.path, buffer: d.buffer }
      if (d.ok === false && isStr(d.error, 1000)) return { t: 'asset', reqId: d.reqId, ok: false, path: d.path, error: d.error }
      return null
    case 'ping':
      return isInt(d.n, 0, Number.MAX_SAFE_INTEGER) ? { t: 'ping', n: d.n } : null
    default:
      return null
  }
}

// ---------------------------------------------------------------- host-side validation of frame messages

function validateError(v: unknown): RunErrorInfo | null | undefined {
  if (v === null) return null
  if (!isObj(v)) return undefined
  const max = LIMITS.maxErrorTextChars
  if (!isStr(v.type, 200) || !isStr(v.message, max)) return undefined
  if (!(v.file === null || isWorkspacePath(v.file))) return undefined
  if (!(v.line === null || isInt(v.line, 1, 10_000_000)) || !(v.column === null || isInt(v.column, 0, 10_000_000))) return undefined
  if (!(v.traceback === null || isStr(v.traceback, max))) return undefined
  return { type: v.type, message: v.message, file: v.file as string | null, line: v.line as number | null, column: v.column as number | null, traceback: v.traceback as string | null }
}

function validateReportedFiles(v: unknown): ReportedFile[] | null {
  if (!Array.isArray(v) || v.length > LIMITS.maxReportedFiles) return null
  const out: ReportedFile[] = []
  let total = 0
  for (const f of v) {
    if (!isObj(f) || !isWorkspacePath(f.path) || !isInt(f.size, 0, Number.MAX_SAFE_INTEGER) || !isBool(f.truncated)) return null
    if (f.encoding !== 'utf-8' && f.encoding !== 'base64') return null
    if (!isStr(f.content, LIMITS.maxReportedFileBytes * 2)) return null
    total += f.content.length
    out.push({ path: f.path, size: f.size, encoding: f.encoding, content: f.content, truncated: f.truncated })
  }
  return total <= LIMITS.maxReportedTotalBytes * 2 ? out : null
}

function validateStreamSummary(v: unknown): StreamSummary | null {
  if (!isObj(v) || !isInt(v.bytes, 0, Number.MAX_SAFE_INTEGER) || !isBool(v.truncated)) return null
  if (typeof v.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(v.sha256)) return null
  if (!isStr(v.head, LIMITS.headBytes) || !isStr(v.tail, LIMITS.tailBytes)) return null
  return { bytes: v.bytes, truncated: v.truncated, sha256: v.sha256, head: v.head, tail: v.tail }
}

const isPackageList = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 200 && v.every((p) => isStr(p, 100))

export function validateDoneFields(d: Obj): Omit<FrameDoneMsg, 't' | 'runId' | 'status' | 'runnerMs' | 'startupMs' | 'warmStart' | 'stdout' | 'stderr' | 'stdinMode' | 'jspi' | 'detail' | 'filesReported'> | null {
  const error = validateError(d.error)
  const files = validateReportedFiles(d.files)
  if (error === undefined || !files) return null
  if (!(d.exitCode === null || isInt(d.exitCode, -2_147_483_648, 2_147_483_647))) return null
  if (!Array.isArray(d.deletedFiles) || d.deletedFiles.length > LIMITS.maxFiles || !d.deletedFiles.every(isWorkspacePath)) return null
  if (!isPackageList(d.packages)) return null
  return { exitCode: d.exitCode as number | null, error, files, deletedFiles: [...d.deletedFiles] as string[], packages: [...d.packages] }
}

export function parseFrameToHost(d: unknown): FrameToHost | null {
  if (!isObj(d)) return null
  switch (d.t) {
    case 'ready':
      return d.protocol === PROTOCOL_VERSION && isBool(d.jspi) && isStr(d.userAgent, 1000) ? { t: 'ready', protocol: PROTOCOL_VERSION, jspi: d.jspi, userAgent: d.userAgent } : null
    case 'asset-request':
      return isInt(d.reqId, 0, Number.MAX_SAFE_INTEGER) && isAssetPath(d.path) ? { t: 'asset-request', reqId: d.reqId, path: d.path } : null
    case 'started':
      if (!isId(d.runId) || !isBool(d.warmStart) || !isBool(d.jspi) || (d.stdinMode !== 'interactive' && d.stdinMode !== 'batch')) return null
      return { t: 'started', runId: d.runId, warmStart: d.warmStart, stdinMode: d.stdinMode, jspi: d.jspi }
    case 'output':
      return isId(d.runId) && isStream(d.stream) && isStr(d.text, LIMITS.headBytes) ? { t: 'output', runId: d.runId, stream: d.stream, text: d.text } : null
    case 'output-truncated':
      return isId(d.runId) && isStream(d.stream) ? { t: 'output-truncated', runId: d.runId, stream: d.stream } : null
    case 'input-request':
      return isId(d.runId) ? { t: 'input-request', runId: d.runId } : null
    case 'stdin-echo':
      return isId(d.runId) && isStr(d.text, LIMITS.maxInputLineBytes) ? { t: 'stdin-echo', runId: d.runId, text: d.text } : null
    case 'runtime':
      if (!isLanguage(d.language) || !['loading', 'ready', 'failed'].includes(d.state as string) || !isInt(d.ms, 0, 1e9) || !(d.detail === null || isStr(d.detail, 2000))) return null
      return { t: 'runtime', language: d.language, state: d.state as 'loading' | 'ready' | 'failed', ms: d.ms, detail: d.detail as string | null }
    case 'done': {
      if (!isId(d.runId) || !STATUSES.includes(d.status as RunStatus)) return null
      const rest = validateDoneFields(d)
      const stdout = validateStreamSummary(d.stdout)
      const stderr = validateStreamSummary(d.stderr)
      if (!rest || !stdout || !stderr) return null
      if (!isInt(d.runnerMs, 0, 1e9) || !isInt(d.startupMs, 0, 1e9) || !isBool(d.warmStart) || !isBool(d.jspi) || !isBool(d.filesReported)) return null
      if (d.stdinMode !== 'interactive' && d.stdinMode !== 'batch') return null
      if (!(d.detail === null || isStr(d.detail, 2000))) return null
      return {
        t: 'done', runId: d.runId, status: d.status as RunStatus, ...rest, runnerMs: d.runnerMs, startupMs: d.startupMs,
        warmStart: d.warmStart, stdout, stderr, stdinMode: d.stdinMode, jspi: d.jspi, detail: d.detail as string | null, filesReported: d.filesReported,
      }
    }
    case 'pong':
      return isInt(d.n, 0, Number.MAX_SAFE_INTEGER) ? { t: 'pong', n: d.n } : null
    default:
      return null
  }
}

// ---------------------------------------------------------------- frame-side validation of worker messages

export function parseWorkerToFrame(d: unknown): WorkerToFrame | null {
  if (!isObj(d)) return null
  switch (d.t) {
    case 'ready':
      return isBool(d.jspi) && isInt(d.ms, 0, 1e9) && isPackageList(d.packages) ? { t: 'ready', jspi: d.jspi, ms: d.ms, packages: [...d.packages] } : null
    case 'boot-failed':
      return isStr(d.message, 5000) ? { t: 'boot-failed', message: d.message } : null
    case 'output':
      return isStream(d.stream) && isStr(d.text, LIMITS.maxChunkChars) ? { t: 'output', stream: d.stream, text: d.text } : null
    case 'input-request':
      return { t: 'input-request' }
    case 'stdin-echo':
      return isStr(d.text, LIMITS.maxInputLineBytes) ? { t: 'stdin-echo', text: d.text } : null
    case 'asset-request':
      return isInt(d.reqId, 0, Number.MAX_SAFE_INTEGER) && isAssetPath(d.path) ? { t: 'asset-request', reqId: d.reqId, path: d.path } : null
    case 'done': {
      const rest = validateDoneFields(d)
      return rest ? { t: 'done', ...rest } : null
    }
    default:
      return null
  }
}

// ---------------------------------------------------------------- worker-side validation of frame messages

export function parseFrameToWorker(d: unknown): FrameToWorker | null {
  if (!isObj(d)) return null
  switch (d.t) {
    case 'run': {
      const files = validateFiles(d.files)
      if (!files || !isWorkspacePath(d.entry) || !(d.entry in files) || !isLanguage(d.language)) return null
      if (!(d.stdinLines === null || (Array.isArray(d.stdinLines) && d.stdinLines.every((l) => isStr(l, LIMITS.maxStdinBytes))))) return null
      return { t: 'run', files, entry: d.entry, language: d.language, stdinLines: d.stdinLines === null ? null : [...(d.stdinLines as string[])] }
    }
    case 'input':
      return d.line === null || isStr(d.line, LIMITS.maxInputLineBytes) ? { t: 'input', line: d.line as string | null } : null
    case 'warm':
      return isPackageList(d.packages) ? { t: 'warm', packages: [...d.packages] } : null
    case 'asset':
      if (!isInt(d.reqId, 0, Number.MAX_SAFE_INTEGER)) return null
      if (d.ok === true && d.buffer instanceof ArrayBuffer) return { t: 'asset', reqId: d.reqId, ok: true, buffer: d.buffer }
      if (d.ok === false && isStr(d.error, 1000)) return { t: 'asset', reqId: d.reqId, ok: false, error: d.error }
      return null
    default:
      return null
  }
}

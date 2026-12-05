/**
 * JavaScript/TypeScript run worker. No interpreter is bundled: student code is
 * evaluated by the browser's own engine inside this worker (opaque origin, no
 * network by CSP). Modules are CommonJS-style: every workspace file is passed
 * through sucrase (TypeScript type stripping and/or import/export -> require),
 * wrapped in a function and evaluated with a `//# sourceURL` so stack traces
 * name the student's files. sucrase keeps line numbers unchanged.
 *
 * Program-facing extras (documented in README.md):
 *   await input(prompt?)  -> next line of input, or null at end of input
 *   require('fs')         -> readFileSync/writeFileSync/appendFileSync/existsSync/readdirSync/unlinkSync on the workspace
 *   process.stdout.write, process.stderr.write, process.exit, process.argv, process.env
 * Top-level await is allowed in the entry file only.
 */
import { transform } from 'sucrase'
import type { BootMsg, RunErrorInfo, WorkerRunMsg } from './protocol'
import { LIMITS, isWorkspacePath } from './protocol'
import { format } from './js-inspect'
import { LineSource, onRun, post, pump, reportFiles } from './worker-common'

export async function start(_boot: BootMsg): Promise<void> {
  const t0 = performance.now()
  onRun((msg) => void run(msg))
  post({ t: 'ready', jspi: 'Suspending' in WebAssembly, ms: Math.round(performance.now() - t0), packages: [] })
}

class ExitSignal { constructor(readonly code: number) {} }

class CompileError extends Error {
  constructor(readonly info: RunErrorInfo) { super(info.message) }
}

const realSetTimeout = self.setTimeout.bind(self)
const realClearTimeout = self.clearTimeout.bind(self)
const realSetInterval = self.setInterval.bind(self)
const realClearInterval = self.clearInterval.bind(self)

function normalizePath(p: string): string | null {
  const out: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') { if (!out.length) return null; out.pop() } else out.push(seg)
  }
  return out.join('/')
}

function errorInfo(e: unknown, files: Set<string>): RunErrorInfo {
  if (e instanceof CompileError) return e.info
  if (!(e instanceof Error)) {
    const text = (typeof e === 'string' ? e : format([e])).slice(0, LIMITS.maxErrorTextChars - 20)
    return { type: 'Uncaught', message: text, file: null, line: null, column: null, traceback: `Uncaught ${text}\n` }
  }
  const stack = typeof e.stack === 'string' ? e.stack : ''
  const frames: { file: string; line: number; column: number; text: string }[] = []
  for (const raw of stack.split('\n').slice(1)) {
    const m = /^\s*at (?:(.*?) \()?(?:async )?(.+?):(\d+):(\d+)\)?$/.exec(raw)
    if (!m || !files.has(m[2])) continue
    frames.push({ file: m[2], line: Number(m[3]), column: Number(m[4]), text: `    at ${m[1] ? `${m[1]} ` : ''}(${m[2]}:${m[3]}:${m[4]})` })
  }
  const top = frames[0]
  const max = LIMITS.maxErrorTextChars
  const message = e.message.length > max ? `${e.message.slice(0, max - 20)} [... shortened]` : e.message
  const header = `${e.name || 'Error'}: ${message}`
  return {
    type: String(e.name || e.constructor?.name || 'Error').slice(0, 200),
    message,
    file: top?.file ?? null,
    line: top?.line ?? null,
    // Line 1 shares its text with the wrapper and sucrase's prologue, so its columns are shifted.
    column: top && top.line > 1 ? top.column : null,
    traceback: `Uncaught ${header}\n${frames.slice(0, 50).map((f) => f.text).join('\n')}${frames.length ? '\n' : ''}`.slice(0, max),
  }
}

async function run(msg: WorkerRunMsg): Promise<void> {
  const lines = new LineSource(msg.stdinLines)
  const workspace = new Map<string, string>(Object.entries(msg.files))
  const sourceFiles = new Set([...workspace.keys()].filter((p) => /\.(m?js|cjs|ts|mts|cts)$/.test(p)))
  let finished = false
  let mainSettled = false
  let exitCode: number | null = null
  let error: RunErrorInfo | null = null
  const pendingTimers = new Set<number>()

  const finish = () => {
    if (finished) return
    finished = true
    pump.flush()
    const enc = new TextEncoder()
    const current = new Map([...workspace].filter(([p]) => isWorkspacePath(p)).map(([p, c]) => [p, enc.encode(c)] as const))
    const report = reportFiles(msg.files, current)
    const pe = (g.process as { exitCode?: unknown }).exitCode
    if (exitCode === null && Number.isInteger(pe)) exitCode = pe as number
    const code = exitCode ?? (error ? 1 : 0)
    post({ t: 'done', exitCode: code & 0xff, error, files: report.files, deletedFiles: report.deletedFiles, packages: [] })
  }
  const fail = (e: unknown) => {
    if (finished) return
    if (e instanceof ExitSignal) { exitCode = e.code; finish(); return }
    error = errorInfo(e, sourceFiles)
    pump.write('stderr', error.traceback ?? `${error.type}: ${error.message}\n`)
    finish()
  }
  // Like Node: the program ends when the main module is done and nothing is pending (timers, or an
  // input() still waiting for the user).
  const maybeFinish = () => {
    if (!mainSettled || pendingTimers.size > 0) return
    realSetTimeout(() => { if (pendingTimers.size === 0 && !lines.waiting) finish() }, 0)
  }

  // ---- program-facing globals
  const write = (stream: 'stdout' | 'stderr') => (...args: unknown[]) => pump.write(stream, format(args) + '\n')
  const cons = {
    log: write('stdout'), info: write('stdout'), debug: write('stdout'), table: write('stdout'),
    error: write('stderr'), warn: write('stderr'), trace: write('stderr'),
    dir: (v: unknown) => pump.write('stdout', format([v]) + '\n'),
    assert: (cond: unknown, ...args: unknown[]) => { if (!cond) pump.write('stderr', `Assertion failed${args.length ? `: ${format(args)}` : ''}\n`) },
  }
  Object.assign(self.console, cons)

  const g = self as unknown as Record<string, unknown>
  g.input = async (prompt?: unknown): Promise<string | null> => {
    if (prompt !== undefined) pump.write('stdout', String(prompt))
    if (!lines.interactive) return lines.nextBatchLine()
    const line = await lines.requestLine()
    // The answer may be the last thing the program was waiting for.
    queueMicrotask(maybeFinish)
    return line
  }
  g.process = {
    argv: ['node', msg.entry], env: {}, platform: 'browser', exitCode: undefined as number | undefined,
    exit(code?: number) { throw new ExitSignal(Number.isInteger(code) ? (code as number) : 0) },
    stdout: { write: (s: unknown) => { pump.write('stdout', String(s)); return true } },
    stderr: { write: (s: unknown) => { pump.write('stderr', String(s)); return true } },
  }
  const wrapCallback = (fn: unknown, id: () => number, once: boolean) => (...a: unknown[]) => {
    if (once) pendingTimers.delete(id())
    try { if (typeof fn === 'function') fn(...a) } catch (e) { fail(e); return }
    if (once) maybeFinish()
  }
  g.setTimeout = (fn: unknown, ms?: number, ...a: unknown[]) => {
    let id = 0
    id = realSetTimeout(wrapCallback(fn, () => id, true), ms, ...a) as unknown as number
    pendingTimers.add(id)
    return id
  }
  g.setInterval = (fn: unknown, ms?: number, ...a: unknown[]) => {
    let id = 0
    id = realSetInterval(wrapCallback(fn, () => id, false), ms, ...a) as unknown as number
    pendingTimers.add(id)
    return id
  }
  g.clearTimeout = (id: number) => { realClearTimeout(id); if (pendingTimers.delete(id)) maybeFinish() }
  g.clearInterval = (id: number) => { realClearInterval(id); if (pendingTimers.delete(id)) maybeFinish() }
  self.addEventListener('unhandledrejection', (ev) => { ev.preventDefault(); fail(ev.reason) })
  self.addEventListener('error', (ev) => { ev.preventDefault(); fail(ev.error ?? ev.message) })

  // ---- workspace fs
  const wsPath = (p: unknown): string => {
    const n = typeof p === 'string' ? normalizePath(p.replace(/^\/workspace\//, '')) : null
    if (n === null || n === '') throw Object.assign(new Error(`ENOENT: no such file or directory, '${String(p)}'`), { code: 'ENOENT' })
    return n
  }
  const fs = {
    readFileSync(p: unknown): string {
      const path = wsPath(p)
      const c = workspace.get(path)
      if (c === undefined) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${String(p)}'`), { code: 'ENOENT' })
      return c
    },
    writeFileSync(p: unknown, data: unknown): void { workspace.set(wsPath(p), String(data)) },
    appendFileSync(p: unknown, data: unknown): void { const path = wsPath(p); workspace.set(path, (workspace.get(path) ?? '') + String(data)) },
    existsSync(p: unknown): boolean { try { const path = wsPath(p); return workspace.has(path) || [...workspace.keys()].some((k) => k.startsWith(path + '/')) } catch { return false } },
    readdirSync(p: unknown = '.'): string[] {
      const dir = typeof p === 'string' ? normalizePath(p) ?? '' : ''
      const prefix = dir ? dir + '/' : ''
      return [...new Set([...workspace.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length).split('/')[0]))].sort()
    },
    unlinkSync(p: unknown): void { workspace.delete(wsPath(p)) },
    mkdirSync(): void {},
  }

  // ---- module system
  const cache = new Map<string, { exports: unknown }>()
  const compile = (path: string, isEntry: boolean): ((...a: unknown[]) => unknown) => {
    const source = workspace.get(path) as string
    const ts = /\.(ts|mts|cts)$/.test(path)
    let code: string
    try {
      code = transform(source, { transforms: ts ? ['typescript', 'imports'] : ['imports'], filePath: path, production: true }).code
    } catch (e) {
      const loc = (e as { loc?: { line: number; column: number } }).loc
      const message = String((e as Error).message).replace(/^Error transforming [^:]*: /, '').replace(/ \(\d+:\d+\)$/, '')
      throw new CompileError({
        type: 'SyntaxError', message, file: path, line: loc?.line ?? null, column: loc?.column ?? null,
        traceback: `${path}${loc ? `:${loc.line}:${loc.column}` : ''}\nSyntaxError: ${message}\n`,
      })
    }
    const wrapper = `(${isEntry ? 'async ' : ''}function (exports, require, module, __filename, __dirname) {${code}\n})\n//# sourceURL=${path}`
    try {
      return (0, eval)(wrapper) as (...a: unknown[]) => unknown
    } catch (e) {
      const err = e as Error
      const hint = !isEntry && /await is only valid/.test(err.message) ? ' (top-level await is only allowed in the entry file)' : ''
      throw new CompileError({ type: err.name || 'SyntaxError', message: err.message + hint, file: path, line: null, column: null, traceback: `${path}\n${err.name}: ${err.message}${hint}\n` })
    }
  }
  const resolve = (from: string, spec: string): string | null => {
    if (!spec.startsWith('./') && !spec.startsWith('../') && !spec.startsWith('/')) return null
    const dir = from.includes('/') ? from.slice(0, from.lastIndexOf('/')) : ''
    const base = normalizePath(spec.startsWith('/') ? spec : `${dir}/${spec}`)
    if (base === null) return null
    const candidates = [base, ...['.js', '.ts', '.mjs', '.cjs', '.mts', '.cts', '.json'].map((x) => base + x), `${base}/index.js`, `${base}/index.ts`]
    // TypeScript sources often import "./x.js" meaning "./x.ts".
    if (/\.js$/.test(base)) candidates.push(base.replace(/\.js$/, '.ts'))
    return candidates.find((c) => workspace.has(c)) ?? null
  }
  const load = (path: string, isEntry: boolean): { exports: unknown; run?: unknown } => {
    const cached = cache.get(path)
    if (cached) return cached
    const module = { exports: {} as unknown }
    cache.set(path, module)
    if (path.endsWith('.json')) { module.exports = JSON.parse(workspace.get(path) as string); return module }
    const fn = compile(path, isEntry)
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    const result = fn(module.exports, makeRequire(path), module, path, dir)
    return isEntry ? { exports: module.exports, run: result } : module
  }
  const makeRequire = (from: string) => (spec: string): unknown => {
    if (spec === 'fs' || spec === 'node:fs') return fs
    const target = resolve(from, String(spec))
    if (target === null) {
      throw Object.assign(new Error(`Cannot find module '${spec}' (only workspace files and 'fs' can be required in the browser runner)`), { code: 'MODULE_NOT_FOUND' })
    }
    return load(target, false).exports
  }

  try {
    const entry = load(msg.entry, true)
    await entry.run
  } catch (e) {
    mainSettled = true
    fail(e)
    return
  }
  mainSettled = true
  maybeFinish()
}

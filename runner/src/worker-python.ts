/**
 * Python run worker: boots Pyodide from bytes handed over by the frame (the
 * frame cannot use the HTTP cache, see README.md), then runs one program.
 */
import type { loadPyodide as LoadPyodide, PyodideAPI } from 'pyodide'
import { isWorkspacePath, type BootMsg, type RunErrorInfo, type WorkerRunMsg } from './protocol'
import { blobModuleUrl, LineSource, onRun, post, pump, reportFiles, requestAsset } from './worker-common'
import supportSource from './python_support.py'

const WORKSPACE = '/workspace'

type Lock = { packages: Record<string, { imports: string[]; file_name: string }> }

/** Serve the Pyodide distribution from memory. Pyodide fetches its wasm, stdlib and wheels with fetch(). */
function installFetchShim(indexURL: string, assets: Record<string, ArrayBuffer>): void {
  const realFetch = self.fetch.bind(self)
  const types: Record<string, string> = { wasm: 'application/wasm', json: 'application/json', zip: 'application/zip', whl: 'application/zip' }
  self.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!url.startsWith(indexURL)) return realFetch(input, init)
    const path = 'pyodide/' + url.slice(indexURL.length).split(/[?#]/)[0]
    const bytes = assets[path] ?? (await requestAsset(path))
    const ext = path.split('.').pop() ?? ''
    return new Response(bytes, { status: 200, headers: { 'Content-Type': types[ext] ?? 'application/octet-stream' } })
  }
}

export async function start(boot: BootMsg): Promise<void> {
  const t0 = performance.now()
  if (boot.forceBatchStdin) {
    // Simulates a browser without JSPI. Must happen before Pyodide loads, since it feature-detects at load.
    delete (WebAssembly as { Suspending?: unknown }).Suspending
    delete (WebAssembly as { promising?: unknown }).promising
  }
  const jspi = 'Suspending' in WebAssembly && 'promising' in WebAssembly
  const indexURL = boot.baseUrl + 'pyodide/'
  installFetchShim(indexURL, boot.assets)
  const lockText = new TextDecoder().decode(boot.assets['pyodide/pyodide-lock.json'])
  const lock = JSON.parse(lockText) as Lock
  const { loadPyodide } = (await import(blobModuleUrl(boot.assets['pyodide/pyodide.mjs']))) as { loadPyodide: typeof LoadPyodide }
  const asm = (await import(blobModuleUrl(boot.assets['pyodide/pyodide.asm.mjs']))) as { default: unknown }
  const py: PyodideAPI = await loadPyodide({
    indexURL,
    lockFileContents: lockText,
    // Needed when the lock comes as contents: wheel file names are relative to this.
    packageBaseUrl: indexURL,
    stdLibURL: indexURL + 'python_stdlib.zip',
    createPyodideModule: asm.default as never,
    env: { HOME: '/home/pyodide', PYTHONHASHSEED: '0' },
  })
  // The core assets are no longer needed; let them be collected.
  for (const k of Object.keys(boot.assets)) delete boot.assets[k]

  const outDecoder = new TextDecoder()
  const errDecoder = new TextDecoder()
  py.setStdout({ write: (b: Uint8Array) => { pump.write('stdout', outDecoder.decode(b, { stream: true })); return b.length }, isatty: false })
  py.setStderr({ write: (b: Uint8Array) => { pump.write('stderr', errDecoder.decode(b, { stream: true })); return b.length }, isatty: false })

  let lines = new LineSource(null)
  py.registerJsModule('_drafttrace_runner', {
    flush: () => pump.flush(),
    echo: (line: string) => post({ t: 'stdin-echo', text: String(line).slice(0, 64_000) }),
    // undefined (not null) so Python sees None at EOF.
    requestLine: async () => (await lines.requestLine()) ?? undefined,
    sleep: (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, Math.min(ms, 2 ** 31 - 1)))),
  })
  py.FS.mkdirTree('/opt/drafttrace')
  py.FS.writeFile('/opt/drafttrace/_dt_support.py', supportSource)
  py.runPython('import sys; sys.path.append("/opt/drafttrace"); import _dt_support')

  /** Load and import packages the previous run used: loading compiles their wasm, importing runs their init (~1 s for numpy). */
  const warm = async (packages: string[]) => {
    const names = packages.filter((p) => p in lock.packages)
    if (!names.length) return
    try {
      await py.loadPackage(names, { messageCallback: () => {}, errorCallback: () => {} })
      for (const n of names) for (const imp of lock.packages[n].imports) { try { py.pyimport(imp) } catch { /* best effort */ } }
    } catch { /* warming is best effort */ }
  }
  await warm(boot.warmPackages)

  onRun(
    (msg) => void run(py, lock, msg, (l) => { lines = l }),
    // A run that starts meanwhile waits for the same load inside Pyodide.
    (packages) => void warm(packages),
  )
  post({ t: 'ready', jspi, ms: Math.round(performance.now() - t0), packages: Object.keys(py.loadedPackages) })
}

let currentPy: PyodideAPI | null = null

async function run(py: PyodideAPI, lock: Lock, msg: WorkerRunMsg, setLines: (l: LineSource) => void): Promise<void> {
  currentPy = py
  // Pyodide's fatal errors (e.g. "Maximum call stack size exceeded" in deep C recursion) surface as
  // unhandled rejections; they do not reach the frame's worker.onerror, so report them here.
  self.addEventListener('unhandledrejection', (ev) => { ev.preventDefault(); fatal(ev.reason) })
  self.addEventListener('error', (ev) => { ev.preventDefault(); fatal(ev.error ?? new Error(ev.message)) })
  const jspi = 'Suspending' in WebAssembly
  // Batch mode when the host supplied stdin, or when interactive input is impossible (no JSPI).
  const batch = msg.stdinLines ?? (jspi ? null : [])
  setLines(new LineSource(batch))

  py.FS.mkdirTree(WORKSPACE)
  for (const [path, content] of Object.entries(msg.files)) {
    const full = `${WORKSPACE}/${path}`
    py.FS.mkdirTree(full.slice(0, full.lastIndexOf('/')))
    py.FS.writeFile(full, content)
  }

  let error: RunErrorInfo | null = null
  let exitCode: number | null = null
  const pySources = Object.entries(msg.files).filter(([p]) => p.endsWith('.py')).map(([, c]) => c).join('\n')
  // Pyodide reports package load failures through errorCallback rather than by throwing.
  const loadErrors: string[] = []
  try {
    await py.loadPackagesFromImports(pySources, { messageCallback: () => {}, errorCallback: (m: string) => { loadErrors.push(m) } })
  } catch (e) {
    loadErrors.push(String((e as Error)?.message ?? e))
  }
  if (loadErrors.length) {
    const message = `could not load a package: ${loadErrors.join('; ')}`.slice(0, 2000)
    error = { type: 'PackageLoadError', message, file: null, line: null, column: null, traceback: `PackageLoadError: ${message}\n` }
    pump.write('stderr', error.traceback as string)
    exitCode = 1
  }

  if (!error) {
    const availableImports = Object.values(lock.packages).flatMap((p) => p.imports)
    try {
      // runPythonAsync makes the call stack "promising", which run_sync (JSPI) needs.
      py.globals.set('_dt_args', py.toPy([msg.entry, JSON.stringify(batch), JSON.stringify(availableImports)]))
      const json = (await py.runPythonAsync('import _dt_support\n_dt_support.run(*_dt_args)')) as string
      const result = JSON.parse(json) as { exitCode: number; error: RunErrorInfo | null }
      exitCode = result.exitCode
      error = result.error
    } catch (e) {
      // Not a Python exception (those are caught in Python): a fatal interpreter error.
      fatal(e)
      return
    }
  }
  let files: ReturnType<typeof reportFiles> = { files: [], deletedFiles: [] }
  try { files = reportFiles(msg.files, readWorkspace(py)) } catch { /* best effort */ }
  sendDone(exitCode, error, files)
}

let doneSent = false
function sendDone(exitCode: number | null, error: RunErrorInfo | null, files = { files: [], deletedFiles: [] } as ReturnType<typeof reportFiles>): void {
  if (doneSent) return
  doneSent = true
  pump.flush()
  let packages: string[] = []
  try { packages = currentPy ? Object.keys(currentPy.loadedPackages) : [] } catch { /* unusable after a fatal error */ }
  post({ t: 'done', exitCode, error, files: files.files, deletedFiles: files.deletedFiles, packages })
}

/** A JavaScript-level failure of the interpreter (e.g. wasm stack overflow). Pyodide is unusable afterwards; the worker is discarded anyway. */
function fatal(reason: unknown): void {
  const err = reason as Error
  const detail = String(err?.message ?? reason).split('\n').filter(Boolean).pop() ?? 'unknown error'
  const hint = /call stack/i.test(detail) ? ' (the program recursed too deeply)' : ''
  const error: RunErrorInfo = { type: err?.name || 'Error', message: `The Python runtime failed: ${detail}${hint}`.slice(0, 2000), file: null, line: null, column: null, traceback: null }
  pump.write('stderr', `${error.type}: ${error.message}\n`)
  sendDone(1, error)
}

function readWorkspace(py: PyodideAPI): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>()
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > 8) return
    for (const name of py.FS.readdir(dir) as string[]) {
      if (name === '.' || name === '..' || name === '__pycache__') continue
      const full = `${dir}/${name}`
      const relPath = rel ? `${rel}/${name}` : name
      const st = py.FS.stat(full)
      if (py.FS.isDir(st.mode)) walk(full, relPath, depth + 1)
      else if (py.FS.isFile(st.mode) && out.size < 500 && isWorkspacePath(relPath)) out.set(relPath, py.FS.readFile(full) as Uint8Array)
    }
  }
  walk(WORKSPACE, '', 0)
  return out
}

/**
 * Host-side client for the sandboxed code runner.
 *
 *   const runner = createCodeRunner({ baseUrl: '/code-runner/' })
 *   runner.preload('python')
 *   const run = runner.run({ language: 'python', files: { 'main.py': src }, entry: 'main.py' })
 *   run.on((e) => { if (e.type === 'output') term.write(e.text); if (e.type === 'input-request') askUser() })
 *   run.sendInput('42'); run.stop()
 *   const result = await run.done
 *
 * The runner lives in a hidden iframe with an opaque origin. This module talks
 * to it only over a MessageChannel port handed to the frame once, after a hello
 * whose event.source is that iframe's window, and validates every message it
 * receives. It also fetches the runner's static assets on the frame's behalf,
 * because an opaque-origin frame gets no HTTP cache reuse (README.md).
 */
import {
  DEFAULT_INPUT_IDLE_MS,
  DEFAULT_TIMEOUT_MS,
  LIMITS,
  LANGUAGES,
  PROTOCOL_VERSION,
  isAssetPath,
  isWorkspacePath,
  parseFrameToHost,
  validateFiles,
  type FrameDoneMsg,
  type FrameToHost,
  type HostToFrame,
  type Language,
  type Manifest,
  type StdinMode,
  type StreamName,
  type WorkspaceFiles,
} from './protocol'
import { Sha256 } from './sha256'

export type { Language, RunStatus, RunErrorInfo, ReportedFile, StreamSummary, StdinMode, StreamName, WorkspaceFiles, Manifest } from './protocol'

export interface CodeRunnerOptions {
  /** URL of the runner's static files, ending in "/" (e.g. "/code-runner/"). Must be served by the host page's origin. */
  baseUrl: string
  /** Element that receives the hidden iframe. Default: document.body. */
  container?: HTMLElement
  /** Pretend the browser has no JSPI (Python input() then reads batch stdin only). For testing the fallback. */
  forceBatchStdin?: boolean
  /** Declare the runner dead if a ping stays unanswered this long. Default 5000 ms. */
  livenessTimeoutMs?: number
  /** Give up on a frame that has not connected after this long, and try a new one (3 attempts; a run
   *  waiting through all three ends as 'crashed' with no 'started' event: it never started). Default 30000 ms. */
  startTimeoutMs?: number
}

export interface RunRequest {
  language: Language
  files: WorkspaceFiles
  /** Workspace path of the file to run, e.g. "main.py". */
  entry: string
  /** Batch stdin. When given, input() reads these lines and then gets end-of-input. */
  stdin?: string | null
  /** Wall-clock budget while the program runs (waiting for input excluded). Default 10 s. */
  timeoutMs?: number
  /** Longest wait for one line of input. Default 10 min. */
  inputIdleMs?: number
}

/**
 * Trust: `status` (as far as it is 'stopped' | 'timeout' | 'input-timeout' | 'output-limit' | 'crashed'),
 * `runnerMs`, `startupMs`, `durationMs`, `stdout`/`stderr` (bytes, hash, head, tail) and `stdinMode` are
 * measured by the runner frame or the host. `exitCode`, `error`, `files`, `deletedFiles`, `packages`, and
 * therefore the difference between 'ok' and 'error', are what the program's own worker reported: student
 * code can make them say anything. Treat them as the program's claims, never as verified facts.
 */
export interface RunResult extends Omit<FrameDoneMsg, 't'> {
  language: Language
  /** Measured by the host, from run() to the done event. */
  durationMs: number
}

export type RunEvent =
  | { type: 'started'; at: number; warmStart: boolean; stdinMode: StdinMode; jspi: boolean }
  | { type: 'output'; at: number; stream: StreamName; text: string }
  | { type: 'output-truncated'; at: number; stream: StreamName }
  | { type: 'input-request'; at: number }
  | { type: 'stdin'; at: number; text: string | null; mode: StdinMode }
  | { type: 'done'; at: number; result: RunResult }

export interface RunHandle {
  readonly runId: string
  /** Every event so far, in order. `at` is milliseconds since run() on the host's clock. */
  readonly events: readonly RunEvent[]
  /** Subscribe to events (past events are not replayed; read `events` for those). Returns an unsubscribe function. */
  on(listener: (e: RunEvent) => void): () => void
  /** Give the program one line of input. Lines typed before the program asks are queued, like a terminal. */
  sendInput(line: string): void
  /** Signal end of input (input() raises EOFError in Python, resolves null in JS). */
  closeInput(): void
  stop(): void
  readonly done: Promise<RunResult>
}

export interface RuntimeEvent { language: Language; state: 'loading' | 'ready' | 'failed'; ms: number; detail: string | null }

export interface RunnerInfo { protocol: number; jspi: boolean; userAgent: string; manifest: Manifest }

export interface CodeRunner {
  /** Resolves once the first frame is connected (does not wait for a language runtime). Rejects the
   *  first time the runner cannot start; later runs still try again (run() starts over), so a
   *  rejection says the runner failed once, not that it is broken for good. */
  readonly ready: Promise<RunnerInfo>
  run(request: RunRequest): RunHandle
  /** Start warming a worker for this language so the next run starts fast. */
  preload(language: Language): void
  onRuntime(listener: (e: RuntimeEvent) => void): () => void
  destroy(): void
}

interface ActiveRun {
  runId: string
  language: Language
  t0: number
  handle: RunHandle
  emit: (e: RunEvent) => void
  resolve: (r: RunResult) => void
  waitingForInput: boolean
  queuedInput: (string | null)[]
  stdinMode: StdinMode
  liveBytes: Record<StreamName, number>
  liveText: Record<StreamName, string>
  liveTruncated: Record<StreamName, boolean>
  deadline: ReturnType<typeof setTimeout> | null
  timeoutMs: number
  /** Sends the run to the current frame (again, if a frame died before the run started). */
  start: () => void
  startedSeen: boolean
  stopRequested: boolean
}

const MAX_EVENTS = 20_000
/** Longest wait for the runner's manifest before the start counts as failed. */
const MANIFEST_TIMEOUT_MS = 20_000
/** A runner page that has loaded says hello at once; this long after its load event without one, it never will. */
const NO_HELLO_AFTER_LOAD_MS = 4_000

/** Summary of only what the host received live (used when the frame died before reporting). */
function liveSummary(text: string, truncated: boolean) {
  const bytes = new TextEncoder().encode(text)
  return { bytes: bytes.length, truncated, sha256: new Sha256().update(bytes).hex(), head: text, tail: '' }
}

export function createCodeRunner(options: CodeRunnerOptions): CodeRunner {
  const baseUrl = new URL(options.baseUrl, location.href)
  if (!baseUrl.pathname.endsWith('/')) throw new Error('baseUrl must end with "/"')
  if (baseUrl.origin !== location.origin) throw new Error('the runner assets must be served by the host page origin')
  const livenessTimeoutMs = options.livenessTimeoutMs ?? 5000
  const startTimeoutMs = options.startTimeoutMs ?? 30_000
  let startAttempts = 0
  let startTimer: ReturnType<typeof setTimeout> | null = null
  let nonce = ''
  /** Incremented per frame, so a run is sent at most once to any one frame. */
  let frameGen = 0
  /** Set after 3 frames failed to connect; the next run() tries again from scratch. */
  let gaveUp = false
  const runtimeListeners = new Set<(e: RuntimeEvent) => void>()

  let manifest: Manifest | null = null
  let iframe: HTMLIFrameElement | null = null
  let port: MessagePort | null = null
  let connected = false
  let destroyed = false
  let info: RunnerInfo | null = null
  let active: ActiveRun | null = null
  let pendingStart: (() => void)[] = []
  let pingN = 0
  let pendingPing: { n: number; sentAt: number } | null = null
  let readyResolve: (i: RunnerInfo) => void = () => {}
  let readyReject: (e: Error) => void = () => {}
  const ready = new Promise<RunnerInfo>((res, rej) => { readyResolve = res; readyReject = rej })
  ready.catch(() => {})
  let preloadWanted = new Set<Language>()

  // The manifest is fetched again after a failure (offline, or the files missing on the server), when
  // the next run starts a new frame: a runner that could not load once is not broken until a reload.
  let manifestPromise: Promise<Manifest> | null = null
  function loadManifest(): Promise<Manifest> {
    if (manifest) return Promise.resolve(manifest)
    if (!manifestPromise) {
      // A fetch that never settles (a stalled connection) must fail too, or every later run would wait on it.
      // (AbortController and a timer rather than AbortSignal.timeout, which some browsers the workspace admits lack.)
      const abort = new AbortController()
      const timer = setTimeout(() => abort.abort(), MANIFEST_TIMEOUT_MS)
      const p = fetch(new URL('manifest.json', baseUrl), { cache: 'no-cache', credentials: 'omit', signal: abort.signal })
        .then((r) => { if (!r.ok) throw new Error(`manifest: HTTP ${r.status}`); return r.json() as Promise<Manifest> })
        .then((m) => { manifest = m; return m })
        .finally(() => clearTimeout(timer))
      manifestPromise = p
      p.catch((e: Error) => {
        if (manifestPromise === p) manifestPromise = null
        readyReject(e)
        failStart(`the code runner's files could not be loaded (${String(e.message).slice(0, 200)})`)
      })
    }
    return manifestPromise
  }

  const post = (msg: HostToFrame, transfer: Transferable[] = []) => port?.postMessage(msg, transfer)

  // ------------------------------------------------------------ frame lifecycle

  function createFrame(): void {
    connected = false
    info = null
    pendingPing = null
    port?.close()
    port = null
    iframe?.remove()
    // A fresh nonce per frame, in the URL fragment: only our own document can echo it in its hello.
    frameGen++
    nonce = Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => b.toString(16).padStart(2, '0')).join('')
    startAttempts++
    if (startTimer) clearTimeout(startTimer)
    startTimer = setTimeout(() => {
      if (info || destroyed) return
      if (startAttempts >= 3) {
        readyReject(new Error('the code runner did not start'))
        failStart('the code runner did not start')
        return
      }
      // A run waiting for this frame goes to the next one (recreate); after the third, it ends
      // as never started (failStart above).
      recreate('the code runner did not start in time')
    }, startTimeoutMs)
    iframe = document.createElement('iframe')
    iframe.setAttribute('sandbox', 'allow-scripts')
    iframe.setAttribute('referrerpolicy', 'no-referrer')
    iframe.setAttribute('aria-hidden', 'true')
    iframe.setAttribute('tabindex', '-1')
    iframe.title = 'Code runner'
    iframe.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden'
    iframe.src = `${new URL('runner.html', baseUrl).href}#${nonce}`
    // The page loaded but never said hello (an error page in its place: offline, blocked, missing):
    // this frame will not connect, so the next one is tried now rather than at the start timeout.
    const gen = frameGen
    // A load that fires during appendChild is the frame's initial about:blank (some browsers report
    // one), not the runner page: it is not watched. A later load replaces the watch it started.
    let appending = true
    let watch: ReturnType<typeof setTimeout> | null = null
    iframe.addEventListener('load', () => {
      if (appending) return
      if (watch) clearTimeout(watch)
      watch = setTimeout(() => {
        if (gen !== frameGen || connected || info || destroyed) return
        if (startAttempts >= 3) {
          readyReject(new Error('the code runner did not start'))
          failStart('the code runner page did not load')
          return
        }
        recreate('the code runner page did not load')
      }, NO_HELLO_AFTER_LOAD_MS)
    })
    ;(options.container ?? document.body).appendChild(iframe)
    appending = false
  }

  function onWindowMessage(e: MessageEvent): void {
    // Only the hello from our own iframe's window is ever read from the window channel.
    if (connected || !iframe || e.source !== iframe.contentWindow || e.origin !== 'null') return
    const d = e.data as { t?: unknown; protocol?: unknown; nonce?: unknown } | null
    if (!d || d.t !== 'runner-hello' || d.protocol !== PROTOCOL_VERSION || d.nonce !== nonce) return
    connected = true
    void loadManifest().then((m) => {
      if (!iframe || e.source !== iframe.contentWindow) return
      const channel = new MessageChannel()
      port = channel.port1
      port.onmessage = (ev) => onFrameMessage(ev.data)
      // targetOrigin must be '*': the frame's origin is opaque. The message carries no secret.
      iframe.contentWindow?.postMessage({ t: 'connect', protocol: PROTOCOL_VERSION, manifest: m, options: { forceBatchStdin: !!options.forceBatchStdin } }, '*', [channel.port2])
    }, () => { /* failStart has ended any waiting run */ })
  }

  /**
   * The runner could not be started (its files did not load, or no frame connected in time): a run
   * waiting for it ends at once as 'crashed' with no 'started' event, so the caller can tell it never
   * started, and the next run() starts over with a new frame and a new manifest fetch.
   */
  function failStart(detail: string): void {
    if (destroyed || info) return
    gaveUp = true
    if (startTimer) { clearTimeout(startTimer); startTimer = null }
    pendingStart = []
    if (active && !active.startedSeen) finish(active, syntheticDone(active, 'crashed', detail))
  }

  function onFrameMessage(data: unknown): void {
    const msg = parseFrameToHost(data)
    if (!msg) return
    switch (msg.t) {
      case 'ready':
        if (info) return
        startAttempts = 0
        gaveUp = false
        if (startTimer) clearTimeout(startTimer)
        info = { protocol: msg.protocol, jspi: msg.jspi, userAgent: msg.userAgent, manifest: manifest as Manifest }
        readyResolve(info)
        for (const l of preloadWanted) post({ t: 'preload', language: l })
        for (const start of pendingStart.splice(0)) start()
        return
      case 'asset-request': void serveAsset(msg.reqId, msg.path); return
      case 'runtime': for (const l of runtimeListeners) l({ language: msg.language, state: msg.state, ms: msg.ms, detail: msg.detail }); return
      case 'pong': if (pendingPing?.n === msg.n) pendingPing = null; return
      default: onRunMessage(msg)
    }
  }

  async function serveAsset(reqId: number, path: string): Promise<void> {
    const m = manifest
    if (!m || !isAssetPath(path) || !m.files.some((f) => f.path === path)) {
      post({ t: 'asset', reqId, ok: false, path: isAssetPath(path) ? path : 'invalid', error: 'unknown asset' })
      return
    }
    try {
      // Same-origin GET with a build-specific query, so the HTTP cache can keep it.
      const res = await fetch(new URL(`${path}?v=${encodeURIComponent(m.build)}`, baseUrl))
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const buffer = await res.arrayBuffer()
      post({ t: 'asset', reqId, ok: true, path, buffer }, [buffer])
    } catch (e) {
      post({ t: 'asset', reqId, ok: false, path, error: String((e as Error).message).slice(0, 500) })
    }
  }

  // ------------------------------------------------------------ runs

  function onRunMessage(msg: FrameToHost): void {
    const run = active
    if (!run || !('runId' in msg) || msg.runId !== run.runId) return
    const at = Math.round(performance.now() - run.t0)
    switch (msg.t) {
      case 'started':
        run.startedSeen = true
        run.stdinMode = msg.stdinMode
        run.emit({ type: 'started', at, warmStart: msg.warmStart, stdinMode: msg.stdinMode, jspi: msg.jspi })
        armDeadline(run)
        return
      case 'output': {
        // Defence in depth: never accept more live text than the frame's head cap.
        const n = run.liveBytes[msg.stream] + msg.text.length
        if (n > LIMITS.headBytes) return
        run.liveBytes[msg.stream] = n
        run.liveText[msg.stream] += msg.text
        run.emit({ type: 'output', at, stream: msg.stream, text: msg.text })
        return
      }
      case 'output-truncated': run.liveTruncated[msg.stream] = true; run.emit({ type: 'output-truncated', at, stream: msg.stream }); return
      case 'stdin-echo': if (run.stdinMode === 'batch') run.emit({ type: 'stdin', at, text: msg.text, mode: 'batch' }); return
      case 'input-request':
        if (run.waitingForInput) return
        run.waitingForInput = true
        clearDeadline(run)
        run.emit({ type: 'input-request', at })
        if (run.queuedInput.length) deliverInput(run, run.queuedInput.shift() as string | null)
        return
      case 'done': {
        const { t: _t, ...rest } = msg
        finish(run, { ...rest, language: run.language, durationMs: at })
        return
      }
    }
  }

  function deliverInput(run: ActiveRun, line: string | null): void {
    run.waitingForInput = false
    post({ t: 'input', runId: run.runId, line })
    run.emit({ type: 'stdin', at: Math.round(performance.now() - run.t0), text: line, mode: 'interactive' })
    armDeadline(run)
  }

  // A backstop in case the frame is alive but never ends the run.
  function armDeadline(run: ActiveRun): void {
    clearDeadline(run)
    run.deadline = setTimeout(() => {
      if (active !== run) return
      recreate('the runner did not end the run in time')
    }, run.timeoutMs + 5000)
  }
  function clearDeadline(run: ActiveRun): void { if (run.deadline) clearTimeout(run.deadline); run.deadline = null }

  function finish(run: ActiveRun, result: RunResult): void {
    if (active !== run) return
    active = null
    clearDeadline(run)
    run.emit({ type: 'done', at: result.durationMs, result })
    run.resolve(result)
  }

  function syntheticDone(run: ActiveRun, status: 'crashed' | 'stopped', detail: string): RunResult {
    return {
      runId: run.runId, status, exitCode: null, error: null, runnerMs: 0, startupMs: 0, warmStart: false,
      // Only what reached the host before the frame ended: the frame's own accounting is gone.
      stdout: liveSummary(run.liveText.stdout, run.liveTruncated.stdout), stderr: liveSummary(run.liveText.stderr, run.liveTruncated.stderr),
      files: [], deletedFiles: [], filesReported: false,
      stdinMode: run.stdinMode, jspi: info?.jspi ?? false, packages: [], detail: `${detail} (output summaries cover only what the host received)`,
      language: run.language, durationMs: Math.round(performance.now() - run.t0),
    }
  }

  /** Throw the frame away (and with it any stuck or crashed run) and start a new one. */
  function recreate(reason: string): void {
    const run = active
    if (run && run.stopRequested) finish(run, syntheticDone(run, 'stopped', `stopped; ${reason}`))
    else if (run && run.startedSeen) finish(run, syntheticDone(run, 'crashed', reason))
    // A run that never started (it was sent to a frame that had already died) is resent to the new frame.
    else if (run && !pendingStart.includes(run.start)) pendingStart.push(run.start)
    if (destroyed) return
    createFrame()
  }

  function run(request: RunRequest): RunHandle {
    const files = validateFiles(request.files)
    if (!files) throw new Error('invalid workspace files (paths, sizes or count)')
    if (!isWorkspacePath(request.entry) || !(request.entry in files)) throw new Error('entry must be one of the files')
    const stdin = request.stdin ?? null
    if (stdin !== null && stdin.length > LIMITS.maxStdinBytes) throw new Error('stdin too large')
    if (!(LANGUAGES as readonly unknown[]).includes(request.language)) throw new Error(`unknown language: ${String(request.language)}`)
    if (stdin !== null && typeof stdin !== 'string') throw new Error('stdin must be a string')
    const clamp = (v: unknown, def: number, max: number) => {
      const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : def
      return Math.min(Math.max(n, 100), max)
    }
    const timeoutMs = clamp(request.timeoutMs, DEFAULT_TIMEOUT_MS, LIMITS.maxTimeoutMs)
    const inputIdleMs = clamp(request.inputIdleMs, DEFAULT_INPUT_IDLE_MS, LIMITS.maxInputIdleMs)
    // Starting a run replaces the current one, which ends now as 'stopped'.
    if (active) {
      const prev = active
      post({ t: 'stop', runId: prev.runId })
      finish(prev, syntheticDone(prev, 'stopped', 'replaced by a new run'))
    }

    const runId = crypto.randomUUID()
    const events: RunEvent[] = []
    const listeners = new Set<(e: RunEvent) => void>()
    let resolve: (r: RunResult) => void = () => {}
    const done = new Promise<RunResult>((r) => { resolve = r })
    const handle: RunHandle = {
      runId, events, done,
      on(l) { listeners.add(l); return () => listeners.delete(l) },
      sendInput(line: string) { sendLine(runRec, String(line)) },
      closeInput() { sendLine(runRec, null) },
      stop() { handleStop(runRec) },
    }
    const runRec: ActiveRun = {
      runId, language: request.language, t0: performance.now(), handle, resolve,
      emit: (e) => {
        if (events.length >= MAX_EVENTS && e.type !== 'done') return
        events.push(e)
        for (const l of listeners) { try { l(e) } catch (err) { console.error(err) } }
      },
      waitingForInput: false, queuedInput: [], stdinMode: stdin !== null ? 'batch' : 'interactive',
      start: () => {}, startedSeen: false, stopRequested: false,
      liveBytes: { stdout: 0, stderr: 0 }, liveText: { stdout: '', stderr: '' }, liveTruncated: { stdout: false, stderr: false }, deadline: null, timeoutMs,
    }
    active = runRec
    let sentGen = -1
    const start = () => {
      if (active !== runRec || sentGen === frameGen) return
      sentGen = frameGen
      // The host deadline is armed on 'started': a cold runtime start can take longer than the run budget.
      post({ t: 'run', runId, language: request.language, files, entry: request.entry, stdin, limits: { timeoutMs, inputIdleMs } })
    }
    runRec.start = start
    if (info && port) start()
    else pendingStart.push(start)
    if (gaveUp && !info) {
      // Start over: a new frame, and the manifest fetched again (a failure ends this run at once).
      gaveUp = false
      startAttempts = 0
      createFrame()
      void loadManifest().catch(() => {})
    }
    return handle
  }

  function sendLine(run: ActiveRun, line: string | null): void {
    if (active !== run) return
    if (line !== null && line.length > LIMITS.maxInputLineBytes) line = line.slice(0, LIMITS.maxInputLineBytes)
    if (run.waitingForInput) deliverInput(run, line)
    else run.queuedInput.push(line)
  }

  function handleStop(run: ActiveRun): void {
    if (active !== run) return
    run.stopRequested = true
    if (port && info) {
      post({ t: 'stop', runId: run.runId })
      // If the frame does not confirm promptly, it is stuck: replace it.
      setTimeout(() => { if (active === run) recreate('the runner did not respond to stop') }, 3000)
    } else {
      pendingStart = []
      finish(run, syntheticDone(run, 'stopped', 'stopped before the runner was ready'))
    }
  }

  // ------------------------------------------------------------ liveness

  // Dead only when one specific ping has gone unanswered for livenessTimeoutMs. (Comparing against the
  // last pong would misfire in background tabs, where Chrome runs this timer only once a minute.)
  const pinger = setInterval(() => {
    if (!port || !info) return
    if (pendingPing) {
      if (performance.now() - pendingPing.sentAt > livenessTimeoutMs) {
        recreate('the runner frame stopped responding (it may have run out of memory)')
      }
      return
    }
    pendingPing = { n: ++pingN, sentAt: performance.now() }
    post({ t: 'ping', n: pendingPing.n })
  }, 1000)

  window.addEventListener('message', onWindowMessage)
  void loadManifest().catch(() => {})
  createFrame()

  return {
    ready,
    run,
    preload(language: Language) {
      preloadWanted = new Set([language])
      if (info) post({ t: 'preload', language })
    },
    onRuntime(l) { runtimeListeners.add(l); return () => runtimeListeners.delete(l) },
    destroy() {
      destroyed = true
      clearInterval(pinger)
      window.removeEventListener('message', onWindowMessage)
      if (active) finish(active, syntheticDone(active, 'stopped', 'runner destroyed'))
      port?.close()
      iframe?.remove()
      iframe = null
    },
  }
}

/**
 * Runner frame supervisor. Runs in runner.html, which is always an opaque
 * origin (iframe sandbox="allow-scripts" plus a `sandbox` CSP header) and has
 * no network access (CSP connect-src 'none'). No student code runs in this
 * document; it runs in workers this script creates, one worker per run.
 *
 * This script is the trust anchor for everything about a run that the host
 * relies on: which run a message belongs to (by worker identity, never by what
 * the message claims), output caps and hashes, timing, watchdog, stop and
 * crash detection. What a worker reports about its own program (exit code,
 * exception, changed files) is passed on as the program's claim.
 */
import {
  LIMITS,
  PROTOCOL_VERSION,
  parseHostToFrame,
  parseWorkerToFrame,
  splitStdin,
  workerKindFor,
  type FrameDoneMsg,
  type FrameOptions,
  type FrameToHost,
  type HostRunMsg,
  type Language,
  type Manifest,
  type RunStatus,
  type StdinMode,
  type StreamName,
  type WorkerDoneMsg,
  type WorkerKind,
  type WorkerToFrame,
} from './protocol'
import { StreamAccumulator } from './output'

const BASE_URL = new URL('.', location.href).href
// The host must be the origin that served this document (the app).
const HOST_ORIGIN = new URL(location.href).origin
const BOOT_TIMEOUT_MS = 90_000

const CORE_ASSETS: Record<WorkerKind, string[]> = {
  python: ['pyodide/pyodide.mjs', 'pyodide/pyodide.asm.mjs', 'pyodide/pyodide.asm.wasm', 'pyodide/python_stdlib.zip', 'pyodide/pyodide-lock.json'],
  js: [],
}
const WORKER_BUNDLE: Record<WorkerKind, string> = { python: 'worker-python.js', js: 'worker-js.js' }

// Worker bootstrap. A module worker from a data: URL is used because module
// workers from blob: URLs fail in opaque-origin documents (Chrome 157), and a
// worker cannot be created from the app's URL (cross-origin to "null").
const BOOTSTRAP = `self.onmessage = async (e) => {
  const d = e.data
  if (!d || d.t !== 'boot' || !(d.code instanceof ArrayBuffer)) return
  self.onmessage = null
  try {
    const m = await import(URL.createObjectURL(new Blob([d.code], { type: 'text/javascript' })))
    await m.start(d)
  } catch (err) {
    postMessage({ t: 'boot-failed', message: String((err && err.stack) || err).slice(0, 4000) })
  }
}`
const BOOT_URL = 'data:text/javascript,' + encodeURIComponent(BOOTSTRAP)

let port: MessagePort | null = null
let manifest: Manifest | null = null
let options: FrameOptions = { forceBatchStdin: false }
const manifestFiles = new Map<string, { size: number; sha256: string }>()

const send = (msg: FrameToHost, transfer: Transferable[] = []) => port?.postMessage(msg, transfer)

// ---------------------------------------------------------------- assets (fetched by the host, which has a real HTTP cache)

const assetCache = new Map<string, ArrayBuffer>()
const assetInflight = new Map<string, Promise<ArrayBuffer>>()
const assetWaiters = new Map<number, { resolve: (b: ArrayBuffer) => void; reject: (e: Error) => void }>()
let nextAssetReq = 1

function getAsset(path: string): Promise<ArrayBuffer> {
  const cached = assetCache.get(path)
  if (cached) return Promise.resolve(cached)
  const inflight = assetInflight.get(path)
  if (inflight) return inflight
  const expected = manifestFiles.get(path)
  if (!expected) return Promise.reject(new Error(`not a runner asset: ${path}`))
  const p = new Promise<ArrayBuffer>((resolve, reject) => {
    const reqId = nextAssetReq++
    assetWaiters.set(reqId, { resolve, reject })
    send({ t: 'asset-request', reqId, path })
  }).then(async (buf) => {
    if (buf.byteLength !== expected.size) throw new Error(`asset ${path} has the wrong size`)
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf))
    const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
    if (hex !== expected.sha256) throw new Error(`asset ${path} does not match the manifest hash`)
    assetCache.set(path, buf)
    return buf
  }).finally(() => assetInflight.delete(path))
  assetInflight.set(path, p)
  return p
}

// ---------------------------------------------------------------- worker slots

interface Slot {
  kind: WorkerKind
  worker: Worker
  state: 'booting' | 'ready' | 'failed' | 'disposed'
  ready: Promise<void>
  /** Terminate the worker and cancel its boot timeout. */
  dispose: () => void
  jspi: boolean
  failure: string | null
  /** Set while a run owns the slot. Messages from this worker go only here. */
  onRunMessage: ((msg: WorkerToFrame | null, raw: unknown) => void) | null
  onCrash: ((detail: string) => void) | null
}

let spare: Slot | null = null
let warmPackages: string[] = []

function spawn(kind: WorkerKind): Slot {
  const worker = new Worker(BOOT_URL, { type: 'module', name: `${kind}-run` })
  const t0 = performance.now()
  const language: Language = kind === 'python' ? 'python' : 'javascript'
  send({ t: 'runtime', language, state: 'loading', ms: 0, detail: null })
  let bootTimer: ReturnType<typeof setTimeout> | null = null
  const slot: Slot = {
    kind, worker, state: 'booting', ready: Promise.resolve(), jspi: false, failure: null, onRunMessage: null, onCrash: null,
    dispose: () => {
      if (bootTimer) clearTimeout(bootTimer)
      slot.state = 'disposed'
      slot.onRunMessage = null
      slot.onCrash = null
      worker.terminate()
    },
  }
  slot.ready = new Promise<void>((resolve, reject) => {
    const fail = (why: string) => {
      if (slot.state !== 'booting') return
      slot.state = 'failed'
      slot.failure = why
      worker.terminate()
      send({ t: 'runtime', language, state: 'failed', ms: Math.round(performance.now() - t0), detail: why.slice(0, 2000) })
      reject(new Error(why))
    }
    const timer = setTimeout(() => fail('timed out while starting'), BOOT_TIMEOUT_MS)
    bootTimer = timer
    worker.onmessage = (e) => {
      const msg = parseWorkerToFrame(e.data)
      // Asset requests are served in every state (a spare may warm packages while idle).
      if (msg?.t === 'asset-request') { serveWorkerAsset(worker, msg.reqId, msg.path); return }
      if (slot.state === 'booting') {
        if (msg?.t === 'ready') {
          clearTimeout(timer)
          slot.state = 'ready'
          slot.jspi = msg.jspi
          send({ t: 'runtime', language, state: 'ready', ms: Math.round(performance.now() - t0), detail: null })
          resolve()
        } else if (msg?.t === 'boot-failed') {
          clearTimeout(timer)
          fail(msg.message)
        }
        return
      }
      slot.onRunMessage?.(msg, e.data)
    }
    const crashed = (detail: string) => {
      if (slot.state === 'booting') { clearTimeout(timer); fail(detail) } else slot.onCrash?.(detail)
    }
    worker.onerror = (e) => { e.preventDefault(); crashed(`worker error: ${e.message || 'unknown'}`) }
    worker.onmessageerror = () => crashed('worker sent a message that could not be deserialized')
    void (async () => {
      try {
        const [code, ...core] = await Promise.all([getAsset(WORKER_BUNDLE[kind]), ...CORE_ASSETS[kind].map(getAsset)])
        const assets: Record<string, ArrayBuffer> = {}
        CORE_ASSETS[kind].forEach((p, i) => { assets[p] = core[i].slice(0) })
        const copy = code.slice(0)
        worker.postMessage(
          { t: 'boot', kind, code: copy, baseUrl: BASE_URL, assets, warmPackages: kind === 'python' ? warmPackages : [], forceBatchStdin: options.forceBatchStdin },
          [copy, ...Object.values(assets)],
        )
      } catch (e) {
        clearTimeout(timer)
        fail(`could not load runner assets: ${(e as Error).message}`)
      }
    })()
  })
  slot.ready.catch(() => {})
  return slot
}

const usable = (slot: Slot | null, kind: WorkerKind): boolean => !!slot && slot.kind === kind && (slot.state === 'booting' || slot.state === 'ready')

function ensureSpare(kind: WorkerKind): void {
  if (usable(spare, kind)) return
  spare?.dispose()
  spare = spawn(kind)
}

function serveWorkerAsset(worker: Worker, reqId: number, path: string): void {
  // Only package files from the self-hosted distribution; anything else is refused.
  if (!path.startsWith('pyodide/') || !manifestFiles.has(path)) {
    worker.postMessage({ t: 'asset', reqId, ok: false, error: 'not available' })
    return
  }
  getAsset(path).then(
    (buf) => { const copy = buf.slice(0); worker.postMessage({ t: 'asset', reqId, ok: true, buffer: copy }, [copy]) },
    (e: Error) => worker.postMessage({ t: 'asset', reqId, ok: false, error: e.message.slice(0, 500) }),
  )
}

// ---------------------------------------------------------------- runs

interface ActiveRun {
  runId: string
  kind: WorkerKind
  slot: Slot
  streams: Record<StreamName, StreamAccumulator>
  stdinMode: StdinMode
  warmStart: boolean
  startupMs: number
  startedAt: number
  /** Watchdog bookkeeping: running time used so far, and since when the program has been running. */
  usedMs: number
  runningSince: number | null
  waitingForInput: boolean
  timer: ReturnType<typeof setTimeout> | null
  limits: HostRunMsg['limits']
  invalidMessages: number
  /** Batch lines, and how many the program has consumed (echoes are only accepted in order). */
  stdinLines: string[] | null
  echoed: number
}

let active: ActiveRun | null = null

function armWatchdog(run: ActiveRun): void {
  if (run.timer) clearTimeout(run.timer)
  if (run.waitingForInput) {
    run.timer = setTimeout(() => finalize(run, 'input-timeout', null, 'no input received in time'), run.limits.inputIdleMs)
  } else {
    run.runningSince = performance.now()
    const left = Math.max(0, run.limits.timeoutMs - run.usedMs)
    run.timer = setTimeout(() => finalize(run, 'timeout', null, `ran for more than ${run.limits.timeoutMs} ms`), left)
  }
}

async function startRun(msg: HostRunMsg): Promise<void> {
  if (active) finalize(active, 'stopped', null, 'replaced by a new run')
  const kind = workerKindFor(msg.language)
  const t0 = performance.now()
  let slot: Slot
  let warmStart = false
  if (spare && usable(spare, kind)) {
    slot = spare
    warmStart = spare.state === 'ready'
    spare = null
  } else {
    spare?.dispose()
    spare = null
    slot = spawn(kind)
  }
  const run: ActiveRun = {
    runId: msg.runId, kind, slot,
    streams: { stdout: new StreamAccumulator(LIMITS.headBytes, LIMITS.tailBytes), stderr: new StreamAccumulator(LIMITS.headBytes, LIMITS.tailBytes) },
    stdinMode: 'interactive', warmStart, startupMs: 0, startedAt: 0, usedMs: 0, runningSince: null,
    waitingForInput: false, timer: null, limits: msg.limits, invalidMessages: 0, stdinLines: null, echoed: 0,
  }
  active = run
  slot.onCrash = (detail) => finalize(run, 'crashed', null, detail)
  try {
    await slot.ready
  } catch (e) {
    if (active === run) finalize(run, 'crashed', null, `runtime failed to start: ${(e as Error).message}`)
    return
  }
  if (active !== run) return
  run.startupMs = Math.round(performance.now() - t0)
  const stdinLines = splitStdin(msg.stdin)
  run.stdinMode = stdinLines !== null || (kind === 'python' && !slot.jspi) ? 'batch' : 'interactive'
  run.stdinLines = stdinLines ?? []
  slot.onRunMessage = (msg, raw) => onWorkerMessage(run, msg, raw)
  slot.worker.postMessage({ t: 'run', files: msg.files, entry: msg.entry, language: msg.language, stdinLines })
  run.startedAt = performance.now()
  send({ t: 'started', runId: run.runId, warmStart, stdinMode: run.stdinMode, jspi: slot.jspi })
  armWatchdog(run)
  // Warm the next worker shortly after this run is under way.
  setTimeout(() => ensureSpare(kind), 300)
}

function onWorkerMessage(run: ActiveRun, msg: WorkerToFrame | null, raw: unknown): void {
  if (active !== run) return
  if (!msg) {
    // A completion report we cannot read still means the program is over; do not wait for the watchdog.
    if ((raw as { t?: unknown } | null)?.t === 'done') { finalize(run, 'error', null, 'the program\'s result could not be read (invalid done message)'); return }
    run.invalidMessages++
    return
  }
  switch (msg.t) {
    case 'output': {
      const acc = run.streams[msg.stream]
      const { live, justTruncated } = acc.push(msg.text)
      if (live) send({ t: 'output', runId: run.runId, stream: msg.stream, text: live })
      if (justTruncated) send({ t: 'output-truncated', runId: run.runId, stream: msg.stream })
      if (acc.bytes > LIMITS.killBytes) finalize(run, 'output-limit', null, `${msg.stream} exceeded ${LIMITS.killBytes} bytes`)
      return
    }
    case 'input-request':
      if (run.stdinMode !== 'interactive' || run.waitingForInput) return
      if (run.runningSince !== null) run.usedMs += performance.now() - run.runningSince
      run.runningSince = null
      run.waitingForInput = true
      armWatchdog(run)
      send({ t: 'input-request', runId: run.runId })
      return
    case 'stdin-echo':
      // Only real batch lines, in order: a program cannot inject "typed" input into the transcript.
      if (run.stdinMode !== 'batch' || !run.stdinLines || run.echoed >= run.stdinLines.length || msg.text !== run.stdinLines[run.echoed].slice(0, LIMITS.maxInputLineBytes)) {
        run.invalidMessages++
        return
      }
      run.echoed++
      send({ t: 'stdin-echo', runId: run.runId, text: msg.text })
      return
    case 'done': {
      const status: RunStatus = msg.error || (msg.exitCode !== null && msg.exitCode !== 0) ? 'error' : 'ok'
      finalize(run, status, msg, null)
      return
    }
    default:
      run.invalidMessages++
  }
}

function finalize(run: ActiveRun, status: RunStatus, done: WorkerDoneMsg | null, detail: string | null): void {
  if (active !== run) return
  active = null
  if (run.timer) clearTimeout(run.timer)
  // One worker per run: whatever the program did to its realm dies with it.
  run.slot.dispose()
  if (done && run.kind === 'python') {
    const bundled = new Set(manifest?.pythonPackages ?? [])
    warmPackages = done.packages.filter((p) => bundled.has(p)).slice(0, 20)
    // A spare that is already up gets the hint too (it was spawned before this run reported its packages).
    if (warmPackages.length && spare?.kind === 'python') {
      const s = spare
      s.ready.then(() => { if (spare === s) s.worker.postMessage({ t: 'warm', packages: warmPackages }) }, () => {})
    }
  }
  const extra = run.invalidMessages ? `${run.invalidMessages} invalid message(s) from the worker were ignored` : null
  const msg: FrameDoneMsg = {
    t: 'done', runId: run.runId, status,
    exitCode: done ? done.exitCode : null,
    error: done ? done.error : null,
    runnerMs: run.startedAt ? Math.round(performance.now() - run.startedAt) : 0,
    startupMs: run.startupMs, warmStart: run.warmStart,
    stdout: run.streams.stdout.summary(), stderr: run.streams.stderr.summary(),
    files: done ? done.files : [], deletedFiles: done ? done.deletedFiles : [], filesReported: done !== null,
    stdinMode: run.stdinMode, jspi: run.slot.jspi,
    packages: done ? done.packages : [],
    detail: [detail, extra].filter(Boolean).join('; ').slice(0, 2000) || null,
  }
  send(msg)
  ensureSpare(run.kind)
}

// ---------------------------------------------------------------- host connection

function onHostMessage(e: MessageEvent): void {
  const msg = parseHostToFrame(e.data)
  if (!msg) return
  switch (msg.t) {
    case 'run': void startRun(msg); return
    case 'input':
      if (!active || active.runId !== msg.runId || !active.waitingForInput) return
      active.waitingForInput = false
      active.slot.worker.postMessage({ t: 'input', line: msg.line })
      armWatchdog(active)
      return
    case 'stop':
      if (active && active.runId === msg.runId) finalize(active, 'stopped', null, null)
      return
    case 'preload': ensureSpare(workerKindFor(msg.language)); return
    case 'asset': {
      const w = assetWaiters.get(msg.reqId)
      if (!w) return
      assetWaiters.delete(msg.reqId)
      if (msg.ok) w.resolve(msg.buffer)
      else w.reject(new Error(msg.error))
      return
    }
    case 'ping': send({ t: 'pong', n: msg.n }); return
    case 'connect': return // only accepted once, on the window channel
  }
}

function onWindowMessage(e: MessageEvent): void {
  if (port || e.source !== window.parent || e.origin !== HOST_ORIGIN) return
  const msg = parseHostToFrame(e.data)
  if (!msg || msg.t !== 'connect' || e.ports.length !== 1) return
  port = e.ports[0]
  manifest = msg.manifest
  options = msg.options
  for (const f of msg.manifest.files) manifestFiles.set(f.path, { size: f.size, sha256: f.sha256 })
  window.removeEventListener('message', onWindowMessage)
  clearInterval(helloTimer)
  port.onmessage = onHostMessage
  send({ t: 'ready', protocol: PROTOCOL_VERSION, jspi: 'Suspending' in WebAssembly, userAgent: navigator.userAgent })
}

window.addEventListener('message', onWindowMessage)
// Announce ourselves until the host hands over a port. The hello carries nothing secret.
// The host put a random nonce in our URL fragment. Only a document the host itself loaded knows it, so a
// document swapped into this iframe by another page (e.g. the LMS navigating it) cannot pass as the runner.
const NONCE = /^#([A-Za-z0-9_-]{16,64})$/.exec(location.hash)?.[1] ?? ''
const hello = () => window.parent.postMessage({ t: 'runner-hello', protocol: PROTOCOL_VERSION, nonce: NONCE }, '*')
const helloTimer = setInterval(hello, 250)
hello()

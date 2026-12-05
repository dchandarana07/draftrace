/**
 * Shared plumbing for run workers. A run worker hosts exactly one student run
 * and is then terminated by the frame; nothing here is a security boundary
 * (student code shares this realm and can call or replace any of it). It only
 * has to be correct for honest programs; the frame re-checks everything.
 */
import {
  parseFrameToWorker,
  type FrameToWorker,
  type ReportedFile,
  type StreamName,
  type WorkerRunMsg,
  type WorkerToFrame,
  LIMITS,
} from './protocol'

// Captured before any student code runs, so a program that replaces
// self.postMessage only breaks its own output.
const rawPost = self.postMessage.bind(self) as (msg: unknown, transfer?: Transferable[]) => void

export function post(msg: WorkerToFrame): void {
  rawPost(msg)
}

// ---------------------------------------------------------------- output

const FLUSH_BYTES = 8 * 1024
const FLUSH_MS = 20

/** Batches program output into few messages while keeping it timely. */
export class OutputPump {
  private buf = ''
  private stream: StreamName = 'stdout'
  private lastFlush = performance.now()
  private timer: ReturnType<typeof setTimeout> | null = null

  write(stream: StreamName, text: string): void {
    if (!text) return
    if (stream !== this.stream) { this.flush(); this.stream = stream }
    this.buf += text
    if (this.buf.length >= FLUSH_BYTES || performance.now() - this.lastFlush >= FLUSH_MS) this.flush()
    else if (this.timer === null) this.timer = setTimeout(() => this.flush(), FLUSH_MS)
  }

  flush(): void {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null }
    this.lastFlush = performance.now()
    if (!this.buf) return
    // Keep each message under the frame's per-message cap, without splitting a surrogate pair.
    let i = 0
    while (i < this.buf.length) {
      let end = Math.min(i + LIMITS.maxChunkChars, this.buf.length)
      const c = this.buf.charCodeAt(end - 1)
      if (end < this.buf.length && c >= 0xd800 && c <= 0xdbff) end--
      post({ t: 'output', stream: this.stream, text: this.buf.slice(i, end) })
      i = end
    }
    this.buf = ''
  }
}

export const pump = new OutputPump()

// ---------------------------------------------------------------- messages from the frame

type Handler = (msg: FrameToWorker) => void
let handler: Handler = () => {}
const pendingAssets = new Map<number, { resolve: (b: ArrayBuffer) => void; reject: (e: Error) => void }>()
let pendingLine: ((line: string | null) => void) | null = null
let nextAssetReq = 1

self.onmessage = (e: MessageEvent) => {
  const msg = parseFrameToWorker(e.data)
  if (!msg) return
  if (msg.t === 'asset') {
    const p = pendingAssets.get(msg.reqId)
    if (!p) return
    pendingAssets.delete(msg.reqId)
    if (msg.ok) p.resolve(msg.buffer)
    else p.reject(new Error(msg.error))
    return
  }
  if (msg.t === 'input') {
    const resolve = pendingLine
    pendingLine = null
    resolve?.(msg.line)
    return
  }
  handler(msg)
}

export function onRun(fn: (msg: WorkerRunMsg) => void, onWarm?: (packages: string[]) => void): void {
  let started = false
  handler = (msg) => {
    if (msg.t === 'run' && !started) { started = true; fn(msg) }
    else if (msg.t === 'warm' && !started) onWarm?.(msg.packages)
  }
}

/** Ask the frame for an asset below the runner base (e.g. a package wheel). */
export function requestAsset(path: string): Promise<ArrayBuffer> {
  const reqId = nextAssetReq++
  return new Promise((resolve, reject) => {
    pendingAssets.set(reqId, { resolve, reject })
    post({ t: 'asset-request', reqId, path })
  })
}

// ---------------------------------------------------------------- stdin

/** Line source for input(): batch lines, or interactive lines requested from the host. */
export class LineSource {
  constructor(private batch: string[] | null) {}
  get interactive(): boolean { return this.batch === null }

  /** Batch mode only: next line or null at EOF. Echoes the consumed line so transcripts show it. */
  nextBatchLine(): string | null {
    if (this.batch === null) throw new Error('not in batch mode')
    const line = this.batch.length ? (this.batch.shift() as string) : null
    if (line !== null) post({ t: 'stdin-echo', text: line.slice(0, LIMITS.maxInputLineBytes) })
    return line
  }

  /** True while an interactive request is waiting for the user (keeps a JS program alive). */
  get waiting(): boolean { return pendingLine !== null }

  /** Interactive mode: resolves with the next line typed by the user, or null for EOF. */
  requestLine(): Promise<string | null> {
    pump.flush()
    if (this.batch !== null) return Promise.resolve(this.nextBatchLine())
    if (pendingLine) return Promise.reject(new Error('input() is already waiting for a line'))
    return new Promise((resolve) => {
      pendingLine = resolve
      post({ t: 'input-request' })
    })
  }
}

// ---------------------------------------------------------------- files

const fatalDecoder = new TextDecoder('utf-8', { fatal: true })

function toBase64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

/** Build the "files the program created or changed" report, size-capped. */
export function reportFiles(
  original: Record<string, string>,
  current: Map<string, Uint8Array>,
): { files: ReportedFile[]; deletedFiles: string[] } {
  const enc = new TextEncoder()
  const files: ReportedFile[] = []
  let total = 0
  for (const [path, bytes] of current) {
    if (files.length >= LIMITS.maxReportedFiles) break
    const before = original[path]
    if (before !== undefined) {
      const b = enc.encode(before)
      if (b.length === bytes.length && b.every((x, i) => x === bytes[i])) continue
    }
    const budget = Math.min(LIMITS.maxReportedFileBytes, LIMITS.maxReportedTotalBytes - total)
    const kept = bytes.subarray(0, Math.max(0, budget))
    const truncated = kept.length < bytes.length
    let content: string | null = null
    let encoding: ReportedFile['encoding'] = 'utf-8'
    // A truncated text file may end inside a multi-byte character: retry without its last 1-3 bytes.
    for (let cut = 0; cut <= (truncated ? 3 : 0) && content === null; cut++) {
      try { content = fatalDecoder.decode(kept.subarray(0, kept.length - cut)) } catch { /* try a shorter cut */ }
    }
    if (content === null) { content = toBase64(kept); encoding = 'base64' }
    total += kept.length
    files.push({ path, size: bytes.length, encoding, content, truncated })
  }
  const deletedFiles = Object.keys(original).filter((p) => !current.has(p))
  return { files, deletedFiles }
}

export function blobModuleUrl(source: ArrayBuffer | string): string {
  return URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
}

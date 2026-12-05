/** Bounded replay worker. Overload fails retryably instead of moving CPU work
 * onto the event-ingestion thread. A timed-out worker is terminated, so queued
 * or executing jobs cannot continue invisibly after callers have given up. */
import { Worker } from 'node:worker_threads'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { log } from './log'

export class HeavyUnavailableError extends Error {
  readonly status = 503
  constructor(message = 'Document processing is busy. Please retry shortly.') { super(message); this.name = 'HeavyUnavailableError' }
}
/** metrics: the full post-submit job (session + category metrics, replay
 *  comparison). sessionMetrics: only the session_metrics row (no replay), for
 *  a view that needs one cohort row now. buildDoc: one replayed document. */
export type HeavyKind = 'metrics' | 'sessionMetrics' | 'buildDoc'
type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; release: () => void }
let worker: Worker | null = null
let starting: Promise<boolean> | null = null
let stopped = process.env.HEAVY_WORKER === '0'
let nextId = 1
let admitted = 0
let restarts = 0
let retryAfter = 0
const pending = new Map<number, Pending>()
const MAX_PENDING = 16
const JOB_TIMEOUT_MS = 120_000
const READY_TIMEOUT_MS = 30_000

async function workerEntry(): Promise<string | null> {
  const bundled = path.join(path.dirname(fileURLToPath(import.meta.url)), 'heavy-worker.mjs')
  if (existsSync(bundled)) return bundled
  const src = path.resolve(process.cwd(), 'server/lib/heavyWorker.ts')
  if (!existsSync(src)) return null
  const esbuild = await import('esbuild')
  const outDir = path.resolve(process.cwd(), 'node_modules/.cache/drafttrace')
  mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, 'heavy-worker.mjs')
  await esbuild.build({ entryPoints: [src], outfile: out, bundle: true, platform: 'node', target: 'node20', format: 'esm', packages: 'external', sourcemap: 'inline', logLevel: 'silent' })
  return out
}

function rejectPending(error: Error) {
  for (const p of pending.values()) { clearTimeout(p.timer); p.release(); p.reject(error) }
  pending.clear()
}
function retire(w: Worker, error: Error) {
  if (worker !== w) return
  worker = null
  restarts += 1
  retryAfter = Date.now() + Math.min(30_000, 1000 * 2 ** Math.min(restarts, 5))
  rejectPending(error)
  void w.terminate().catch(() => undefined)
  log.error('heavy_worker_unavailable', { err: error, restarts })
}

async function spawn(): Promise<boolean> {
  const entry = await workerEntry()
  if (!entry || stopped) return false
  return new Promise<boolean>((resolve) => {
    const w = new Worker(entry, { env: process.env as Record<string, string> })
    let settled = false
    let failed = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    const timer = setTimeout(() => {
      retryAfter = Date.now() + 5000
      finish(false)
      void w.terminate().catch(() => undefined)
    }, READY_TIMEOUT_MS)
    w.on('message', (m: { id: number; ok?: boolean; started?: boolean; cancelled?: boolean; result?: unknown; error?: string }) => {
      if (m.id === 0) {
        if (settled || stopped) { void w.terminate(); return }
        worker = w
        finish(true)
        return
      }
      if (worker !== w) return
      const p = pending.get(m.id)
      if (!p) return
      if (m.started) {
        clearTimeout(p.timer)
        p.timer = setTimeout(() => retire(w, new HeavyUnavailableError('Document processing timed out. Please retry.')), JOB_TIMEOUT_MS)
        return
      }
      pending.delete(m.id)
      clearTimeout(p.timer)
      p.release()
      if (m.cancelled) p.reject(new HeavyUnavailableError('Document processing queue timed out. Please retry.'))
      else if (m.ok) p.resolve(m.result)
      else p.reject(new Error(m.error ?? 'Document processing failed'))
    })
    const fail = () => {
      if (failed) return
      failed = true
      if (worker === w) retire(w, new HeavyUnavailableError())
      else if (!settled) {
        restarts += 1
        retryAfter = Date.now() + Math.min(30_000, 1000 * 2 ** Math.min(restarts, 5))
      }
      finish(false)
    }
    w.on('error', (err) => { log.error('heavy_worker_error', { err }); fail() })
    w.on('exit', fail)
  })
}

export function start(): Promise<boolean> {
  if (stopped || Date.now() < retryAfter) return Promise.resolve(false)
  if (worker) return Promise.resolve(true)
  if (!starting) {
    starting = spawn().catch((err) => {
      retryAfter = Date.now() + 5000
      log.error('heavy_start_failed', { err })
      return false
    }).finally(() => { starting = null })
  }
  return starting
}
export const startHeavy = start

export async function runHeavy<T>(kind: HeavyKind, payload: Record<string, unknown>): Promise<T> {
  // Reserve before awaiting startup: a cold worker cannot accumulate an
  // unbounded number of callers waiting outside the pending-job map.
  if (stopped || admitted >= MAX_PENDING) throw new HeavyUnavailableError()
  admitted += 1
  let transferred = false
  try {
    if (!(await start()) || !worker) throw new HeavyUnavailableError()
    const w = worker
    const id = nextId++
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        // A timeout is not cancellation acknowledgement. Retain both the
        // reservation and tracking until the worker confirms removal or ends
        // the job; a concurrent started message must still get a watchdog.
        const p = pending.get(id)
        if (!p) return
        p.timer = setTimeout(() => retire(w, new HeavyUnavailableError('Document cancellation timed out. Please retry.')), JOB_TIMEOUT_MS)
        reject(new HeavyUnavailableError('Document processing queue timed out. Please retry.'))
        try { w.postMessage({ cancel: id }) }
        catch { retire(w, new HeavyUnavailableError()) }
      }, JOB_TIMEOUT_MS)
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, release: () => { admitted -= 1 } })
      transferred = true
      try { w.postMessage({ id, kind, payload }) }
      catch (err) { pending.delete(id); clearTimeout(timer); admitted -= 1; reject(err) }
    })
  } finally { if (!transferred) admitted -= 1 }
}
export function heavyStatus() {
  return { mode: worker ? 'worker' : starting ? 'starting' : 'unavailable', restarts, pending: admitted, capacity: MAX_PENDING }
}
export function stopHeavy() {
  stopped = true
  const w = worker
  worker = null
  rejectPending(new HeavyUnavailableError())
  if (w) void w.terminate().catch(() => undefined)
}

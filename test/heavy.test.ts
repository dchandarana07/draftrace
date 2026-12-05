import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const workers = vi.hoisted(() => [] as any[])
vi.mock('node:fs', () => ({ existsSync: () => true, mkdirSync: vi.fn() }))
vi.mock('node:worker_threads', () => ({ Worker: class extends EventEmitter {
  messages: any[] = []
  terminate = vi.fn(async () => 0)
  constructor() { super(); workers.push(this) }
  postMessage(m: unknown) { this.messages.push(m) }
} }))
vi.mock('../server/lib/log', () => ({ log: { error: vi.fn() } }))
beforeEach(() => { vi.resetModules(); workers.length = 0; vi.useFakeTimers(); vi.stubEnv('HEAVY_WORKER', '1') })
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })
async function boot(h: typeof import('../server/lib/heavy')) {
  const start = h.start()
  await Promise.resolve()
  workers[0].emit('message', { id: 0, ok: true })
  await start
}
describe('heavy work admission', () => {
  it('backs off after failures before readiness instead of respawning on every request', async () => {
    const h = await import('../server/lib/heavy')
    const starting = h.start()
    await Promise.resolve()
    workers[0].emit('error', new Error('import failed'))
    workers[0].emit('exit', 1)
    expect(await starting).toBe(false)
    expect(h.heavyStatus().restarts).toBe(1)
    expect(await h.start()).toBe(false)
    expect(workers).toHaveLength(1)
    h.stopHeavy()
  })
  it('bounds callers waiting for a cold worker', async () => {
    const h = await import('../server/lib/heavy')
    const pending = Array.from({ length: 16 }, (_, i) => h.runHeavy('buildDoc', { sessionId: String(i) }).catch(e => e))
    await expect(h.runHeavy('buildDoc', {})).rejects.toMatchObject({ status: 503 })
    expect(h.heavyStatus().pending).toBe(16)
    await Promise.resolve()
    workers[0].emit('message', { id: 0, ok: true })
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    h.stopHeavy()
    await Promise.all(pending)
    expect(h.heavyStatus().pending).toBe(0)
  })
  it('terminates timed-out work and rejects every queued caller without inline fallback', async () => {
    const h = await import('../server/lib/heavy')
    await boot(h)
    const a = h.runHeavy('buildDoc', {}).catch(e => e)
    const b = h.runHeavy('metrics', {}).catch(e => e)
    await Promise.resolve()
    workers[0].emit('message', { id: workers[0].messages[0].id, started: true })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await a).toBeInstanceOf(h.HeavyUnavailableError)
    expect(await b).toBeInstanceOf(h.HeavyUnavailableError)
    expect(workers[0].terminate).toHaveBeenCalledOnce()
    expect(h.heavyStatus().pending).toBe(0)
  })
  it('expires queued work without terminating a healthy worker', async () => {
    const h = await import('../server/lib/heavy')
    await boot(h)
    const result = h.runHeavy('buildDoc', {}).catch(e => e)
    await Promise.resolve()
    const id = workers[0].messages[0].id
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await result).toBeInstanceOf(h.HeavyUnavailableError)
    expect(workers[0].messages).toContainEqual({ cancel: id })
    expect(workers[0].terminate).not.toHaveBeenCalled()
    expect(h.heavyStatus().pending).toBe(1)
    workers[0].emit('message', { id, cancelled: true })
    expect(h.heavyStatus().pending).toBe(0)
    h.stopHeavy()
  })
  it('keeps a watchdog when a queue timeout races with execution starting', async () => {
    const h = await import('../server/lib/heavy')
    await boot(h)
    const result = h.runHeavy('buildDoc', {}).catch(e => e)
    await Promise.resolve()
    const id = workers[0].messages[0].id
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await result).toBeInstanceOf(h.HeavyUnavailableError)
    workers[0].emit('message', { id, started: true })
    expect(h.heavyStatus().pending).toBe(1)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(workers[0].terminate).toHaveBeenCalledOnce()
    expect(h.heavyStatus().pending).toBe(0)
  })
  it('returns a successful result and frees admission', async () => {
    const h = await import('../server/lib/heavy')
    await boot(h)
    const result = h.runHeavy('buildDoc', {})
    await Promise.resolve()
    const m = workers[0].messages[0]
    workers[0].emit('message', { id: m.id, ok: true, result: { plainText: 'answer' } })
    await expect(result).resolves.toEqual({ plainText: 'answer' })
    expect(h.heavyStatus().pending).toBe(0)
    h.stopHeavy()
  })
})

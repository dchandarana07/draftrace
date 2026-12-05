/**
 * A stale-engine refresh (metricsQueue requeueStaleCategories) rewrites the
 * category rows only: it never recomputes session_metrics and never re-decides
 * a stored replay_mismatch verdict (server/lib/heavyWorker.ts).
 */
import { EventEmitter } from 'node:events'
import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ replay: vi.fn(), aggregate: vi.fn(), categories: vi.fn(), select: vi.fn(), update: vi.fn() }))
const port = new EventEmitter() as EventEmitter & { postMessage: ReturnType<typeof vi.fn> }
port.postMessage = vi.fn()
vi.mock('dotenv/config', () => ({}))
vi.mock('node:worker_threads', () => ({ get parentPort() { return port } }))
vi.mock('../server/lib/exportDoc', () => ({ buildSessionDoc: mocks.replay }))
vi.mock('../server/lib/cohort', () => ({ upsertSessionMetrics: mocks.aggregate }))
vi.mock('../server/lib/categoryMetrics', () => ({ upsertCategoryMetrics: mocks.categories }))
vi.mock('../server/db/client', async () => ({ db: { select: mocks.select, update: mocks.update }, schema: await import('../server/db/schema') }))

const complete = { stepsSkipped: 0, plainText: 'replayed text differs', content: { type: 'doc' }, eventCount: 1, maxEventId: 1, prov: { stepsSkipped: 0 } }
beforeEach(() => {
  vi.resetModules()
  port.removeAllListeners()
  vi.clearAllMocks()
  mocks.aggregate.mockResolvedValue(undefined)
  mocks.categories.mockResolvedValue(undefined)
  mocks.replay.mockResolvedValue(complete)
  mocks.select.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [{ id: 'sub', plainText: 'submitted text', auto: false }] }) }) })
  mocks.update.mockReturnValue({ set: () => ({ where: async () => undefined }) })
})
const result = async (id: number) => {
  await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ id, ok: true })), { timeout: 20_000 })
  return port.postMessage.mock.calls.find(([m]) => m.id === id && m.ok)?.[0].result
}

it('a categories-only refresh rewrites the category rows and nothing else', async () => {
  await import('../server/lib/heavyWorker')
  port.emit('message', { id: 1, kind: 'metrics', payload: { sessionId: 's', assignmentId: 'a', userId: 'u', categoriesOnly: true } })
  expect(await result(1)).toEqual({ errors: [], mismatch: null, stepsSkipped: 0 })
  expect(mocks.categories).toHaveBeenCalledOnce()
  expect(mocks.aggregate).not.toHaveBeenCalled()
  expect(mocks.select).not.toHaveBeenCalled() // the submission is not even read
  expect(mocks.update).not.toHaveBeenCalled() // replay_mismatch untouched
}, 60_000)

it('a normal metrics job still compares the replay with the submission', async () => {
  await import('../server/lib/heavyWorker')
  port.emit('message', { id: 1, kind: 'metrics', payload: { sessionId: 's', assignmentId: 'a', userId: 'u' } })
  expect(await result(1)).toMatchObject({ errors: [], mismatch: true })
  expect(mocks.aggregate).toHaveBeenCalledOnce()
  expect(mocks.update).toHaveBeenCalledOnce()
}, 60_000)

it('a categories-only refresh of an incomplete replay keeps the old rows and reports the failure', async () => {
  mocks.replay.mockResolvedValue({ ...complete, stepsSkipped: 2 })
  await import('../server/lib/heavyWorker')
  port.emit('message', { id: 1, kind: 'metrics', payload: { sessionId: 's', categoriesOnly: true } })
  const r = await result(1)
  expect(r.errors).toContain('replay: incomplete reconstruction')
  expect(mocks.categories).not.toHaveBeenCalled()
}, 60_000)

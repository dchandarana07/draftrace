/**
 * Reopening a launch link after submitting must show the submitted attempt,
 * not silently start an empty new one (which then hid the submission from
 * the instructor's default view); and renaming a document must not send a
 * request per keystroke (src/store/doc.ts).
 */
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
const h = vi.hoisted(() => ({
  docs: [] as any[], put: vi.fn(), update: vi.fn(),
  getSession: vi.fn(), sessionForAssignment: vi.fn(), getSessionDoc: vi.fn(), myAssignments: vi.fn(), patchSession: vi.fn(),
  postEvents: vi.fn(), postSnapshot: vi.fn(), http: vi.fn(),
}))
vi.mock('../src/db/dexie', () => ({ db: {
  transaction: async (_mode: unknown, _table: unknown, fn: () => unknown) => fn(),
  docs: { get: async (id: string) => h.docs.find(d => d.id === id), where: () => ({ equals: (sid: string) => ({ first: async () => h.docs.find(d => d.sessionId === sid) }) }), put: h.put, update: h.update },
  pending: { where: () => ({ equals: () => ({ toArray: async () => [] }) }), bulkDelete: vi.fn() },
} }))
vi.mock('../src/lib/api', () => ({ api: h, http: h.http }))
beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks()
  h.docs = []
  h.put.mockImplementation(async (d) => { h.docs.push(d) })
  h.update.mockImplementation(async (id, patch) => { const doc = h.docs.find(d => d.id === id); if (doc) Object.assign(doc, patch); return doc ? 1 : 0 })
  h.patchSession.mockResolvedValue({}); h.http.mockResolvedValue({})
  vi.stubGlobal('document', { documentElement: { classList: { toggle: vi.fn() } } })
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

const sealed = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'My submitted essay' }] }] }
const assignment = (attempts: Array<{ sessionId: string; attempt: number; submittedAt: string | null }>) =>
  ({ assignments: [{ id: 'a1', title: 'Essay', attempts: attempts.map(t => ({ ...t, startedAt: '', lastSeenAt: '' })) }] })

it('a relaunch after submitting opens the latest submitted attempt and creates nothing', async () => {
  h.myAssignments.mockResolvedValue(assignment([
    { sessionId: 's1', attempt: 1, submittedAt: '2026-11-01' },
    { sessionId: 's2', attempt: 2, submittedAt: '2026-11-02' },
  ]))
  h.getSession.mockResolvedValue({ session: { id: 's2', title: 'Essay', submittedAt: '2026-11-02' } })
  h.getSessionDoc.mockResolvedValue({ content: sealed })
  const { useDocStore } = await import('../src/store/doc')
  const attempt = await useDocStore.getState().openAssignment('a1', { reopenSubmitted: true })
  expect(attempt).toBe(2)
  expect(h.sessionForAssignment).not.toHaveBeenCalled()
  expect(h.getSession).toHaveBeenCalledWith('s2')
  expect(h.put.mock.calls[0][0]).toMatchObject({ sessionId: 's2', assignmentId: 'a1', content: sealed })
}, 30_000)

it.each([
  ['an attempt is still open', () => h.myAssignments.mockResolvedValue(assignment([{ sessionId: 's1', attempt: 1, submittedAt: '2026-11-01' }, { sessionId: 's2', attempt: 2, submittedAt: null }]))],
  ['nothing was started yet', () => h.myAssignments.mockResolvedValue(assignment([]))],
  ['the list cannot be loaded', () => h.myAssignments.mockRejectedValue(new Error('503 down'))],
])('a launch still asks the server for the working session when %s', async (_why, arrange) => {
  arrange()
  h.sessionForAssignment.mockResolvedValue({ session: { id: 's2', title: 'Essay', submittedAt: null }, attempt: 2 })
  h.getSessionDoc.mockResolvedValue({ content: sealed })
  const { useDocStore } = await import('../src/store/doc')
  await useDocStore.getState().openAssignment('a1', { reopenSubmitted: true })
  expect(h.sessionForAssignment).toHaveBeenCalledWith('a1')
}, 30_000)

it('an explicit open (Start attempt N, confirmed) still goes to the server, which starts the attempt', async () => {
  h.myAssignments.mockResolvedValue(assignment([{ sessionId: 's1', attempt: 1, submittedAt: '2026-11-01' }]))
  h.sessionForAssignment.mockResolvedValue({ session: { id: 's3', title: 'Essay', submittedAt: null }, attempt: 2 })
  h.getSessionDoc.mockResolvedValue({ content: { type: 'doc', content: [{ type: 'paragraph' }] } })
  const { useDocStore } = await import('../src/store/doc')
  expect(await useDocStore.getState().openAssignment('a1')).toBe(2)
  expect(h.myAssignments).not.toHaveBeenCalled()
  expect(h.sessionForAssignment).toHaveBeenCalledWith('a1')
}, 30_000)

it('renaming saves locally at once but sends the title to the server once typing pauses', async () => {
  vi.useFakeTimers()
  h.docs = [{ id: 'd1', sessionId: 's1', title: 'Untitled document', content: sealed }]
  const { useDocStore, flushTitlePatches } = await import('../src/store/doc')
  useDocStore.setState({ docs: [...h.docs] })
  for (const t of ['M', 'My', 'My ', 'My e', 'My essay ']) await useDocStore.getState().rename('d1', t)
  expect(h.docs[0].title).toBe('My essay')
  expect(h.patchSession).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1000)
  expect(h.patchSession).toHaveBeenCalledTimes(1)
  expect(h.patchSession).toHaveBeenCalledWith('s1', { title: 'My essay' })
  await useDocStore.getState().rename('d1', 'Final')
  flushTitlePatches()
  // Flushed because the page is being hidden or left: sent with keepalive,
  // which survives the unload a plain request may not.
  expect(h.http).toHaveBeenLastCalledWith('/api/sessions/s1', { method: 'PATCH', body: JSON.stringify({ title: 'Final' }), keepalive: true })
  expect(h.patchSession).toHaveBeenCalledTimes(1)
}, 30_000)

it('a title typed just before the page is hidden or reloaded reaches the server at once, with keepalive', async () => {
  vi.useFakeTimers()
  const docListeners: Record<string, Array<() => void>> = {}
  const winListeners: Record<string, Array<() => void>> = {}
  const doc = {
    visibilityState: 'visible', documentElement: { classList: { toggle: vi.fn() } },
    addEventListener: (t: string, f: () => void) => { (docListeners[t] ??= []).push(f) },
  }
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', { addEventListener: (t: string, f: () => void) => { (winListeners[t] ??= []).push(f) } })
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
  h.docs = [{ id: 'd1', sessionId: 's1', title: 'Untitled document', content: sealed }]
  const { useDocStore } = await import('../src/store/doc')
  useDocStore.setState({ docs: [...h.docs] })
  const keepalive = (title: string) => ['/api/sessions/s1', { method: 'PATCH', body: JSON.stringify({ title }), keepalive: true }]
  // Typed, then reloaded at once: pagehide (still 'visible'), then hidden.
  await useDocStore.getState().rename('d1', 'Quick title')
  winListeners.pagehide.forEach((f) => f())
  expect(h.http).toHaveBeenLastCalledWith(...keepalive('Quick title'))
  // A rename that lands while the page is being left (the editor's last
  // keystroke handler) is sent at once too, not left to a timer.
  await useDocStore.getState().rename('d1', 'Quick title 2')
  expect(h.http).toHaveBeenLastCalledWith(...keepalive('Quick title 2'))
  expect(h.docs[0].title).toBe('Quick title 2')
  // Back from the page cache: ordinary debounced sends again.
  winListeners.pageshow.forEach((f) => f())
  await useDocStore.getState().rename('d1', 'Later')
  expect(h.http).toHaveBeenCalledTimes(2)
  doc.visibilityState = 'hidden'; docListeners.visibilitychange.forEach((f) => f())
  expect(h.http).toHaveBeenLastCalledWith(...keepalive('Later'))
  expect(h.patchSession).not.toHaveBeenCalled()
}, 30_000)

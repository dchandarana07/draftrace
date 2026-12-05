import { beforeEach, afterEach, expect, it, vi } from 'vitest'
const h = vi.hoisted(() => ({
  docs: [] as any[], pending: [] as any[], put: vi.fn(), update: vi.fn(), read: vi.fn(),
  getSession: vi.fn(), createSession: vi.fn(), sessionForAssignment: vi.fn(), getSessionDoc: vi.fn(), postEvents: vi.fn(), postSnapshot: vi.fn(), bulkDelete: vi.fn(),
  // db.pending.update (recovery re-keys an unsendable row instead of deleting
  // it). Separate from h.update, which is db.docs.update.
  pendingUpdate: vi.fn(),
}))
vi.mock('../src/db/dexie', () => ({ db: {
  transaction: async (_mode: unknown, _table: unknown, fn: () => unknown) => fn(),
  docs: { get: async (id: string) => h.docs.find(d => d.id === id), where: () => ({ equals: (sid: string) => ({ first: async () => h.docs.find(d => d.sessionId === sid) }) }), orderBy: () => ({ reverse: () => ({ toArray: h.read }) }), put: h.put, update: h.update },
  pending: { where: () => ({ equals: () => ({ toArray: async () => h.pending }) }), bulkDelete: h.bulkDelete, update: h.pendingUpdate },
} }))
vi.mock('../src/lib/api', () => ({ api: h }))
beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks()
  h.docs = []; h.pending = []
  h.read.mockImplementation(async () => h.docs)
  h.put.mockImplementation(async (d) => { h.docs.push(d) })
  h.update.mockImplementation(async (id, patch) => { const doc = h.docs.find(d => d.id === id); if (doc) Object.assign(doc, patch); return doc ? 1 : 0 })
  h.postSnapshot.mockResolvedValue({ ok: true })
  h.bulkDelete.mockResolvedValue(undefined)
  h.postEvents.mockResolvedValue({ ok: true })
  h.pendingUpdate.mockResolvedValue(1)
  vi.stubGlobal('document', { documentElement: { classList: { toggle: vi.fn() } } })
})
afterEach(() => vi.unstubAllGlobals())
/** A durable-queue row as the recorder writes it: one typed character, with
 *  the ts / source / delta / clientSeq every recorded event carries. */
const typedEvent = {
  ts: 1_790_000_000_000, source: 'input', delta: 1, clientSeq: 9,
  steps: [{ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text: 'a' }] } }],
}
const content = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Existing recorded answer' }] }] }
it.each(['503 unavailable', '404 missing', 'network error'])('preserves an existing session binding on %s', async error => {
  h.docs = [{ id: 'local', sessionId: 'original', title: 'Draft', content }]
  h.getSession.mockRejectedValue(new Error(error))
  const { useDocStore } = await import('../src/store/doc')
  await useDocStore.getState().init()
  expect(useDocStore.getState().docs[0].sessionId).toBe('original')
  expect(h.createSession).not.toHaveBeenCalled()
  expect(h.update).not.toHaveBeenCalled()
})
it('drains durable events before restoring a missing local assignment document', async () => {
  h.sessionForAssignment.mockResolvedValue({ session: { id: 'saved', title: 'Assignment', submittedAt: null }, attempt: 1 })
  h.pending = [{ id: 1, sessionId: 'saved', ev: typedEvent }]
  h.getSessionDoc.mockResolvedValue({ content })
  const { useDocStore } = await import('../src/store/doc')
  await useDocStore.getState().openAssignment('assignment')
  expect(h.postEvents).toHaveBeenCalledWith('saved', [h.pending[0].ev])
  expect(h.postEvents.mock.invocationCallOrder[0]).toBeLessThan(h.getSessionDoc.mock.invocationCallOrder[0])
  expect(h.bulkDelete).toHaveBeenCalledWith([1])
  // A well-formed event is sent, never set aside.
  expect(h.pendingUpdate).not.toHaveBeenCalled()
  expect(h.put.mock.calls[0][0].content).toEqual(content)
})
it('does not publish an empty local replacement when server recovery fails', async () => {
  h.sessionForAssignment.mockResolvedValue({ session: { id: 'saved', title: 'Assignment' }, attempt: 1 })
  h.getSessionDoc.mockRejectedValue(new Error('503 recovery unavailable'))
  const { useDocStore } = await import('../src/store/doc')
  await expect(useDocStore.getState().openAssignment('assignment')).rejects.toThrow('503')
  expect(h.put).not.toHaveBeenCalled()
  expect(useDocStore.getState().currentDocId).toBeNull()
})
it('opens the exact sealed answer without uploading or deleting retained local events', async () => {
  h.sessionForAssignment.mockResolvedValue({ session: { id: 'saved', title: 'Assignment', submittedAt: '2026-09-01' }, attempt: 1 })
  h.pending = [{ id: 1, sessionId: 'saved', ev: typedEvent }]
  h.getSessionDoc.mockResolvedValue({ content })
  const { useDocStore } = await import('../src/store/doc')
  await useDocStore.getState().openAssignment('assignment')
  expect(h.postEvents).not.toHaveBeenCalled()
  expect(h.bulkDelete).not.toHaveBeenCalled()
  expect(h.pendingUpdate).not.toHaveBeenCalled()
  expect(h.put.mock.calls[0][0].content).toEqual(content)
})
it('allows initialization to retry after a storage failure', async () => {
  h.read.mockRejectedValueOnce(new Error('storage busy')).mockResolvedValueOnce([])
  const { useDocStore } = await import('../src/store/doc')
  await expect(useDocStore.getState().init({ skipDefaultDoc: true })).rejects.toThrow('storage busy')
  await useDocStore.getState().init({ skipDefaultDoc: true })
  expect(h.read).toHaveBeenCalledTimes(2)
})

it('explicitly reconnects an unbound local document after installing its initial snapshot', async () => {
  h.docs = [{ id: 'local', sessionId: null, title: 'Offline draft', content }]
  h.createSession.mockResolvedValue({ session: { id: 'new-recording' } })
  const { useDocStore } = await import('../src/store/doc')
  useDocStore.setState({ docs: h.docs })
  await useDocStore.getState().bindSession('local')
  expect(h.postSnapshot).toHaveBeenCalledWith('new-recording', expect.any(Number), content)
  expect(h.postSnapshot.mock.invocationCallOrder[0]).toBeLessThan(h.update.mock.invocationCallOrder[0])
  expect(useDocStore.getState().docs[0].sessionId).toBe('new-recording')
})
it('retains unbound text when the initial snapshot cannot be saved', async () => {
  h.docs = [{ id: 'local', sessionId: null, title: 'Offline draft', content }]
  h.createSession.mockResolvedValue({ session: { id: 'new-recording' } })
  h.postSnapshot.mockRejectedValue(new Error('offline'))
  const { useDocStore } = await import('../src/store/doc')
  useDocStore.setState({ docs: h.docs })
  await expect(useDocStore.getState().bindSession('local')).rejects.toThrow('Reconnect')
  expect(h.update).not.toHaveBeenCalled()
  expect(h.docs[0]).toMatchObject({ sessionId: null, content })
})

it('coalesces initialization and reconnect for the same unbound document', async () => {
  h.docs = [{ id: 'local', sessionId: null, title: 'Draft', content }]
  let release!: (v: unknown) => void
  h.createSession.mockReturnValue(new Promise(resolve => { release = resolve }))
  const { useDocStore } = await import('../src/store/doc')
  const init = useDocStore.getState().init()
  const reconnect = useDocStore.getState().bindSession('local')
  await vi.waitFor(() => expect(h.createSession).toHaveBeenCalledTimes(1))
  release({ session: { id: 'one-session' } })
  await Promise.all([init, reconnect])
  expect(h.createSession).toHaveBeenCalledTimes(1)
  expect(h.docs[0].sessionId).toBe('one-session')
})

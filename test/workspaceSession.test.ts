import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { getSchema } from '@tiptap/core'
import type { Editor } from '@tiptap/react'
import { extensions } from '../src/editor/extensions'
import type { DocRecord } from '../src/db/dexie'
const h = vi.hoisted(() => ({
  values: [] as unknown[], effects: [] as Array<() => (() => void) | undefined>,
  status: vi.fn(), doc: vi.fn(), post: vi.fn(), read: vi.fn(), remove: vi.fn(),
}))
vi.mock('react', () => ({
  useState: (initial: unknown) => {
    const i = h.values.length; h.values.push(initial)
    return [initial, (value: unknown) => { h.values[i] = value }]
  },
  useEffect: (fn: () => (() => void) | undefined) => h.effects.push(fn),
}))
vi.mock('../src/lib/api', () => ({ api: { getSession: h.status, getSessionDoc: h.doc, postEvents: h.post } }))
vi.mock('../src/db/dexie', () => ({ db: { pending: {
  where: () => ({ equals: () => ({ sortBy: h.read }) }), bulkDelete: h.remove,
} } }))
import { useWorkspaceSession } from '../src/hooks/useWorkspaceSession'

let cleanup: (() => void) | undefined
beforeEach(() => {
  vi.clearAllMocks(); h.values = []; h.effects = []
  h.status.mockResolvedValue({ session: { submittedAt: null } })
  h.read.mockResolvedValue([]); h.post.mockResolvedValue({}); h.remove.mockResolvedValue(undefined)
  vi.stubGlobal('window', { setTimeout, clearTimeout })
  vi.stubGlobal('localStorage', { setItem: vi.fn() })
})
afterEach(() => { cleanup?.(); cleanup = undefined; vi.unstubAllGlobals() })
function setup(localContent?: DocRecord['content']) {
  const schema = getSchema(extensions)
  const content = schema.nodeFromJSON({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'local' }] }] }).toJSON()
  let installed = content, grant!: () => Promise<void>
  h.doc.mockResolvedValue({ content })
  vi.stubGlobal('navigator', { locks: { request: vi.fn((_key, _options, callback) => {
    grant = callback; return Promise.resolve()
  }) } })
  const editor = { schema, setEditable: vi.fn(), getJSON: () => installed, chain: () => {
    const chain = { setMeta: () => chain, setContent: (value: typeof content) => { installed = value; return chain }, run: () => true }
    return chain
  } }
  const barriers = new WeakMap<object, () => Promise<unknown>>()
  const onError = vi.fn()
  useWorkspaceSession(editor as unknown as Editor, { id: 'A', sessionId: 'sidA', content: localContent ?? content } as DocRecord, barriers, onError)
  cleanup = h.effects[0]()
  return { editor, barriers, onError, grant: () => grant(), content }
}

it('does not recover or publish a base before obtaining the browser writer lock', async () => {
  setup()
  expect(h.status).not.toHaveBeenCalled()
  expect(h.doc).not.toHaveBeenCalled()
  expect(h.values[0]).toBeNull()
})

it('does not archive a fresh blank document solely because schema defaults were missing', async () => {
  const raw = { type: 'doc', content: [{ type: 'paragraph' }] }
  const s = setup(raw)
  h.doc.mockResolvedValue({ content: s.editor.schema.nodeFromJSON(raw).toJSON() })
  void s.grant()
  await vi.waitFor(() => expect(h.values[0]).toMatchObject({ sid: 'sidA' }))
  expect(h.values[2]).toBeNull()
  expect(localStorage.setItem).not.toHaveBeenCalled()
})

it('preserves the exact raw local copy when normalized content really differs', async () => {
  const raw = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'unsent local answer' }] }] }
  const s = setup(raw)
  void s.grant()
  await vi.waitFor(() => expect(h.values[0]).toMatchObject({ sid: 'sidA' }))
  expect(h.values[2]).toBe(JSON.stringify(raw))
  expect(localStorage.setItem).toHaveBeenCalledWith(expect.stringMatching(/^workspace-recovery-A-/), JSON.stringify(raw))
})

it('drains pending evidence before loading the main document base', async () => {
  const s = setup(), order: string[] = []
  h.read.mockResolvedValue([{ id: 1, ev: { clientSeq: 1, steps: [], source: 'input', ts: 1, delta: 1 } }])
  h.post.mockImplementation(async () => { order.push('events') })
  h.doc.mockImplementation(async () => { order.push('doc'); return { content: s.content } })
  void s.grant()
  await vi.waitFor(() => expect(h.values[0]).toMatchObject({ sid: 'sidA', locked: false }))
  expect(order).toEqual(['events', 'doc'])
})

it('loads sealed answers without trying to ingest retained evidence', async () => {
  const s = setup()
  h.status.mockResolvedValue({ session: { submittedAt: 'now' } })
  void s.grant()
  await vi.waitFor(() => expect(h.values[0]).toMatchObject({ locked: true }))
  expect(h.read).not.toHaveBeenCalled()
  expect(h.post).not.toHaveBeenCalled()
})

it('holds the lock until outgoing recorder writes are durable', async () => {
  const s = setup()
  let persisted!: () => void, released = false
  s.barriers.set(s.editor, () => new Promise<void>(resolve => { persisted = resolve }))
  const lock = s.grant().then(() => { released = true })
  await vi.waitFor(() => expect(h.values[0]).toMatchObject({ sid: 'sidA' }))
  cleanup!(); cleanup = undefined
  await Promise.resolve()
  expect(released).toBe(false)
  persisted(); await lock
  expect(released).toBe(true)
})

it('does not enable a speculative base when the durable queue fails offline', async () => {
  const s = setup()
  h.read.mockRejectedValue(new Error('offline storage'))
  void s.grant()
  await vi.waitFor(() => expect(h.values[1]).toMatch(/Could not verify/))
  expect(h.values[0]).toBeNull()
  expect(h.values[2]).toBe(JSON.stringify(s.content))
  expect(h.doc).not.toHaveBeenCalled()
})

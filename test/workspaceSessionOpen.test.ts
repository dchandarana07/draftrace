/** Opening a writing document (useWorkspaceSession) when this browser's
 *  copy differs from the server's, when storage is full, and when the
 *  assignment closed with changes still unsent. None of these may pause an
 *  honest student behind "check your internet connection". */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getSchema } from '@tiptap/core'
import type { Editor } from '@tiptap/react'
import { extensions } from '../src/editor/extensions'
import type { DocRecord } from '../src/db/dexie'
const h = vi.hoisted(() => ({
  values: [] as unknown[], effects: [] as Array<() => (() => void) | undefined>,
  status: vi.fn(), doc: vi.fn(), post: vi.fn(), read: vi.fn(), remove: vi.fn(), update: vi.fn(),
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
  where: () => ({ equals: () => ({ sortBy: h.read }) }), bulkDelete: h.remove, update: h.update,
} } }))
import { useWorkspaceSession } from '../src/hooks/useWorkspaceSession'
import { archiveLocalCopy } from '../src/lib/quizRecovery'
import { recorderStoppedCopy } from '../src/lib/recorderStopped'

/** localStorage with a character quota, like a browser's. */
class QuotaStorage {
  map = new Map<string, string>()
  constructor(public quota = Infinity) {}
  get length() { return this.map.size }
  key(i: number) { return [...this.map.keys()][i] ?? null }
  getItem(k: string) { return this.map.get(k) ?? null }
  removeItem(k: string) { this.map.delete(k) }
  setItem(k: string, v: string) {
    const used = [...this.map].reduce((n, [key, val]) => n + (key === k ? 0 : key.length + val.length), 0)
    if (used + k.length + v.length > this.quota) throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' })
    this.map.set(k, v)
  }
}

let storage: QuotaStorage
let cleanup: (() => void) | undefined
beforeEach(() => {
  vi.clearAllMocks(); h.values = []; h.effects = []
  h.status.mockResolvedValue({ session: { submittedAt: null } })
  h.read.mockResolvedValue([]); h.post.mockResolvedValue({}); h.remove.mockResolvedValue(undefined); h.update.mockResolvedValue(1)
  vi.stubGlobal('window', { setTimeout, clearTimeout })
  storage = new QuotaStorage()
  vi.stubGlobal('localStorage', storage)
})
afterEach(() => { cleanup?.(); cleanup = undefined; vi.unstubAllGlobals() })

const schema = getSchema(extensions)
const server = schema.nodeFromJSON({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'server' }] }] }).toJSON()
function open(local: DocRecord['content']) {
  h.effects = []; h.values = []
  let installed: unknown = null, grant!: () => Promise<void>
  h.doc.mockResolvedValue({ content: server })
  vi.stubGlobal('navigator', { locks: { request: vi.fn((_k, _o, cb) => { grant = cb; return Promise.resolve() }) } })
  const editor = { schema, setEditable: vi.fn(), getJSON: () => installed, chain: () => {
    const chain = { setMeta: () => chain, setContent: (v: unknown) => { installed = v; return chain }, run: () => true }
    return chain
  } }
  useWorkspaceSession(editor as unknown as Editor, { id: 'A', sessionId: 'sidA', content: local } as DocRecord, new WeakMap(), vi.fn())
  cleanup?.()
  cleanup = h.effects[0]()
  void grant()
  return { base: () => h.values[0], issue: () => h.values[1], localCopy: () => h.values[2] }
}
const differing = (text: string, image = '') => ({ type: 'doc', content: [
  { type: 'paragraph', content: [{ type: 'text', text }] },
  ...(image ? [{ type: 'image', attrs: { src: image } }] : []),
] })
const archives = () => [...storage.map.keys()].filter((k) => k.startsWith('workspace-recovery-A-'))

it('opening the same differing copy again does not store another full copy', async () => {
  for (let i = 0; i < 5; i++) {
    const s = open(differing('local words'))
    await vi.waitFor(() => expect(s.base()).toMatchObject({ sid: 'sidA' }))
  }
  expect(archives()).toHaveLength(1)
})

it('storage that is full no longer pauses writing: the verified document opens and the copy is offered', async () => {
  storage.quota = 1_000_000
  const image = 'data:image/png;base64,' + 'A'.repeat(1_200_000) // larger than the whole quota
  const s = open(differing('local words', image))
  await vi.waitFor(() => expect(s.base()).toMatchObject({ sid: 'sidA', locked: false }))
  expect(s.issue()).toBeNull()
  expect(s.localCopy()).toContain('local words') // the banner's download still has it
})

it('keeps every differing copy of a document (an earlier one may be the only copy of its text), and never touches other documents\' copies', () => {
  storage.setItem('workspace-recovery-A1-5', 'other document')
  for (let i = 0; i < 6; i++) expect(archiveLocalCopy('workspace-recovery-A', `copy ${i}`, 1_000 + i)).toBe(true)
  const mine = archives().sort()
  expect(mine).toHaveLength(6)
  expect(storage.getItem(mine[0])).toBe('copy 0') // the first visit's writing is still here
  expect(storage.getItem(mine.at(-1)!)).toBe('copy 5')
  expect(storage.getItem('workspace-recovery-A1-5')).toBe('other document')
})

it('when full, removes only as many of this document\'s oldest copies as the new one needs', () => {
  storage.quota = 230
  storage.setItem('workspace-recovery-A-1', 'w'.repeat(40))
  storage.setItem('workspace-recovery-A-2', 'x'.repeat(40))
  storage.setItem('workspace-recovery-A-3', 'y'.repeat(40))
  expect(archiveLocalCopy('workspace-recovery-A', 'z'.repeat(40), 4)).toBe(true)
  expect(archives().sort()).toEqual(['workspace-recovery-A-2', 'workspace-recovery-A-3', 'workspace-recovery-A-4'])
})

it('when full, makes room from this document\'s own older copies first', () => {
  storage.quota = 170
  storage.setItem('workspace-recovery-A-1', 'x'.repeat(40))
  storage.setItem('workspace-recovery-A-2', 'y'.repeat(40))
  expect(archiveLocalCopy('workspace-recovery-A', 'z'.repeat(40), 3)).toBe(true)
  expect(archives().sort()).toEqual(['workspace-recovery-A-2', 'workspace-recovery-A-3'])
})

it('a copy that still cannot be stored does not cost the older copies (they may be the only ones)', () => {
  storage.quota = 1_000_000
  storage.setItem('other-big-item', 'x'.repeat(900_000))
  const p = 'workspace-recovery-doc1'
  expect(archiveLocalCopy(p, 'A'.repeat(20_000), 1000)).toBe(true)
  expect(archiveLocalCopy(p, 'B'.repeat(20_000), 2000)).toBe(true)
  expect(archiveLocalCopy(p, 'C'.repeat(20_000), 3000)).toBe(true)
  expect(archiveLocalCopy(p, 'D'.repeat(400_000), 4000)).toBe(false)
  const kept = [...storage.map.keys()].filter((k) => k.startsWith(`${p}-`)).sort()
  expect(kept).toEqual([`${p}-1000`, `${p}-2000`, `${p}-3000`])
  expect(storage.getItem(`${p}-1000`)).toBe('A'.repeat(20_000))
  expect(storage.getItem(`${p}-2000`)).toBe('B'.repeat(20_000))
})

const closedErr = () => Object.assign(new Error('403 this assignment is closed.'), { status: 403, code: 'assignment_closed' })
const row = (id: number, ts: number) => ({ id, sessionId: 'sidA', ev: { clientSeq: id, steps: [], source: 'input', ts, delta: 1 } })

it('an assignment that closed with changes unsent says so, keeps them, and does not blame the connection', async () => {
  h.read.mockResolvedValue([row(1, new Date('2026-11-19T14:41:00').getTime()), row(2, new Date('2026-11-19T14:42:00').getTime())])
  h.post.mockRejectedValue(closedErr())
  const s = open(differing('local words with the last changes'))
  await vi.waitFor(() => expect(s.issue()).toMatch(/closed/))
  expect(s.issue()).not.toMatch(/internet connection/)
  expect(s.issue()).toMatch(/^This assignment has closed\. 2 changes made in this browser after .+ did not reach the server/)
  expect(s.localCopy()).toContain('the last changes')
  expect(s.base()).toBeNull() // read-only: nothing is installed over the local copy
  // the rows stay queued under the session: sent if the instructor reopens it
  expect(h.remove).not.toHaveBeenCalled()
  expect(h.update).not.toHaveBeenCalled()
})

const blurRow = (id: number, ts: number) => ({ id, sessionId: 'sidA', ev: { clientSeq: id, steps: [], source: 'blur', attention: 'visibility', ts, delta: 0 } })

it('a tab switch recorded after the close is not reported as missing writing: the server document opens', async () => {
  // The student left the page open past the close and switched tabs: the
  // recorder kept the departure, the server refused it, and nothing they
  // wrote is missing.
  h.read.mockResolvedValue([blurRow(1, new Date('2026-11-19T17:02:00').getTime())])
  h.post.mockRejectedValue(closedErr())
  const s = open(server)
  await vi.waitFor(() => expect(s.base()).toMatchObject({ sid: 'sidA', locked: false }))
  expect(s.issue()).toBeNull()
  expect(s.localCopy()).toBeNull()
  // nothing removed or re-keyed: the row stays queued under the session
  expect(h.remove).not.toHaveBeenCalled()
  expect(h.update).not.toHaveBeenCalled()
})

it('with edits and tab switches both unsent at the close, only the edits are counted, from the first edit', async () => {
  h.read.mockResolvedValue([
    // Today's date: the message names only the time for a change made today.
    row(1, new Date().setHours(14, 41, 0, 0)),
    blurRow(2, new Date().setHours(17, 2, 0, 0)),
  ])
  h.post.mockRejectedValue(closedErr())
  const s = open(differing('local words with the last change'))
  await vi.waitFor(() => expect(s.issue()).toMatch(/closed/))
  expect(s.issue()).toMatch(/^This assignment has closed\. One change made in this browser after (?:\w{3} \d{1,2}, )?2:41\sPM did not reach the server/)
})

it('an assignment that became a coding assignment says so and where to go, keeps the copy and the queued changes', async () => {
  // The server's refusal (server/routes/sessions.ts CODE_ASSIGNMENT), for the queued changes and for the session itself.
  const moved = () => Object.assign(new Error('403 This is a coding assignment. Open it from your course or its link.'), { status: 403, code: 'code_assignment' })
  h.read.mockResolvedValue([row(1, 1)])
  h.post.mockRejectedValue(moved())
  h.status.mockResolvedValueOnce({ session: { submittedAt: null } }).mockRejectedValue(moved())
  const s = open(differing('local words typed before the change'))
  await vi.waitFor(() => expect(s.issue()).toMatch(/coding assignment/))
  expect(s.issue()).toBe('This assignment is now a coding assignment, so this document can no longer be saved and writing is paused. '
    + 'What you wrote here is only in this browser: download the copy below, then open the coding assignment from your course.')
  expect(s.issue()).not.toMatch(/internet connection/)
  expect(s.localCopy()).toContain('typed before the change')
  expect(s.base()).toBeNull()
  expect(h.remove).not.toHaveBeenCalled()
  expect(h.update).not.toHaveBeenCalled()
})

it('a 403 that is not about the assignment closing still asks to retry', async () => {
  h.read.mockResolvedValue([row(1, 1)])
  h.post.mockRejectedValue(Object.assign(new Error('403 forbidden'), { status: 403, code: 'forbidden' }))
  const s = open(differing('local'))
  await vi.waitFor(() => expect(s.issue()).toMatch(/Could not verify/))
})

it('the stopped-recorder note for a closed assignment mentions changes that were still waiting', () => {
  expect(recorderStoppedCopy('closed', 'document').message).not.toMatch(/reached the server/)
  const msg = recorderStoppedCopy('closed', 'document', 3).message
  expect(msg).toMatch(/Everything saved before then is kept\. 3 changes made in this browser had not reached the server when the assignment closed/)
  expect(recorderStoppedCopy('closed', 'quiz', 1).message).toMatch(/One change made in this browser had not been saved when time ran out; it is still on your screen/)
})

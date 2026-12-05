/** The recovery drain (src/lib/quizRecovery.ts) must leave the durable queue
 *  in the same state the live recorder does: a row it sends as a stand-in,
 *  skips as malformed, or cannot send is RE-KEYED out of the session's queue
 *  (kept in this browser, never deleted), so the next open does not post it
 *  again, repeat the notice, or pause writing when that redundant post fails.
 *  And a stand-in is small enough to upload on a slow link. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { recoverQuizBase } from '../src/lib/quizRecovery'
import { STAND_IN_TARGET_BYTES, subscribeSetAside, type SetAsideState } from '../src/lib/recorderQuarantine'
import { IMAGE_NOT_STORED_SRC_PREFIX } from '../server/lib/oversizeImages'

type Ev = { ts: number; clientSeq: number; steps: Array<Record<string, unknown>>; source: string; delta: number }
type Row = { id: number; sessionId: string; ev: Ev }
const refusal = (status: number, error: string, code?: string) =>
  Object.assign(new Error(`${status} ${error}`), { status, code })
const textStep = (text: string) => ({ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text }] } })
const imageStep = (srcs: string[]) => ({ stepType: 'replace', from: 1, to: 1, slice: { content: srcs.map((src) => ({ type: 'image', attrs: { src, alt: null, title: null } })) } })
const dataUrl = (chars: number) => 'data:image/heic;base64,' + 'A'.repeat(chars)
const row = (id: number, ev: Partial<Ev> = {}): Row => ({ id, sessionId: 's', ev: { ts: 1, clientSeq: id, source: 'input', delta: 1, steps: [textStep('a')], ...ev } })
const fiveImages = () => imageStep([dataUrl(4_000_000), dataUrl(4_000_000), dataUrl(4_000_000), dataUrl(4_000_000), dataUrl(4_000_000)])

/** A durable queue the drain reads by session id, like db.pending. */
function store(rows: Row[]) {
  const all = rows.map((r) => ({ ...r }))
  return {
    all,
    read: async () => all.filter((r) => r.sessionId === 's'),
    remove: async (ids: number[]) => { for (const id of ids) all.splice(all.findIndex((r) => r.id === id), 1) },
    quarantine: async (ids: number[], reason: string) => {
      for (const r of all) if (ids.includes(r.id)) r.sessionId = `quarantined:${reason}:${r.sessionId}`
    },
  }
}
const seqs = (post: ReturnType<typeof vi.fn>) => post.mock.calls.flatMap((c) => (c[0] as Ev[]).map((e) => e.clientSeq))

let off: (() => void) | undefined
afterEach(() => { off?.(); off = undefined })
function notices() {
  const seen: SetAsideState[] = []
  off = subscribeSetAside((sid, n) => { if (sid === 's') seen.push(n) })
  seen.length = 0 // notices held from earlier tests (nobody was listening)
  return seen
}

describe('recovery drain re-keys what it does not remove', { timeout: 60_000 }, () => {
  it('a second open neither re-posts the stand-in nor pauses writing when that post would fail', async () => {
    const s = store([row(1), row(2, { source: 'history', steps: [fiveImages()] }), row(3, { ts: -5 })])
    const post1 = vi.fn(async (_events: Ev[]) => ({ ok: true }))
    await recoverQuizBase({ read: s.read, post: post1, remove: s.remove, quarantine: s.quarantine, doc: async () => ({ content: {} }) })
    // 1, the stand-in for 2, and the set-aside marker for the malformed 3.
    expect(seqs(post1).sort()).toEqual([1, 2, 3])
    expect(post1.mock.calls.flatMap((c) => c[0] as Ev[]).filter((e) => e.clientSeq === 3).map((e) => e.source)).toEqual(['set_aside:invalid'])
    // Kept in this browser, out of the session's queue.
    expect(s.all.map((r) => [r.id, r.sessionId])).toEqual([[2, 'quarantined:images:s'], [3, 'quarantined:invalid:s']])

    // Visit 2: any upload would time out. Nothing is left to upload.
    const post2 = vi.fn(async () => { throw new DOMException('signal timed out', 'TimeoutError') })
    await expect(recoverQuizBase({ read: s.read, post: post2, remove: s.remove, quarantine: s.quarantine, doc: async () => ({ content: { ok: 2 } }) }))
      .resolves.toEqual({ ok: 2 })
    expect(post2).not.toHaveBeenCalled()
  })

  it('re-keys a row refused for its content, and the earlier-visit notice is not repeated on the next open', async () => {
    const seen = notices()
    const s = store([row(1), row(2, { steps: [textStep('q'.repeat(2_000_000))] }), row(3)])
    const post = vi.fn(async (events: Ev[]) => {
      if (events.some((e) => e.clientSeq === 2)) throw refusal(413, 'payload too large')
      return { ok: true }
    })
    await recoverQuizBase({ read: s.read, post, remove: s.remove, quarantine: s.quarantine, doc: async () => ({ content: {} }) })
    expect(s.all.map((r) => [r.id, r.sessionId])).toEqual([[2, 'quarantined:too_large:s']])
    await recoverQuizBase({ read: s.read, post, remove: s.remove, quarantine: s.quarantine, doc: async () => ({ content: {} }) })
    expect(seen).toEqual([{ count: 1, recovered: true }])
  })

  it('a stand-in that cannot be delivered right now is retried next time (row kept under the session), and recovery fails for a retry', async () => {
    const s = store([row(1), row(2, { source: 'history', steps: [fiveImages()] })])
    const post = vi.fn(async (events: Ev[]) => {
      if (events.some((e) => e.clientSeq === 2)) throw new Error('503 unavailable')
      return { ok: true }
    })
    await expect(recoverQuizBase({ read: s.read, post, remove: s.remove, quarantine: s.quarantine, doc: async () => ({ content: {} }) }))
      .rejects.toThrow('503')
    expect(s.all.map((r) => [r.id, r.sessionId])).toEqual([[2, 's']])
  })

  it('a document fetch that fails once still gives exactly one notice, with the true count', async () => {
    const seen = notices()
    const s = store([row(1, { ts: -1 }), row(2, { ts: -2 }), row(3)])
    const post = vi.fn(async () => ({ ok: true }))
    const doc = vi.fn().mockRejectedValueOnce(new Error('503')).mockResolvedValue({ content: {} })
    await expect(recoverQuizBase({ read: s.read, post, remove: s.remove, quarantine: s.quarantine, doc })).rejects.toThrow('503')
    await recoverQuizBase({ read: s.read, post, remove: s.remove, quarantine: s.quarantine, doc })
    expect(seen).toEqual([{ count: 2, recovered: true }])
  })

  it('an upload that fails after a row was re-keyed still gives exactly one notice', async () => {
    // Row 1 is re-keyed, then row 2's upload fails: the retry no longer sees
    // row 1, so the notice must not wait for the drain to finish.
    const seen = notices()
    const s = store([row(1, { ts: -1 }), row(2)])
    const post = vi.fn().mockRejectedValueOnce(new Error('503 unavailable')).mockResolvedValue({ ok: true })
    await expect(recoverQuizBase({ read: s.read, post, remove: s.remove, quarantine: s.quarantine, doc: async () => ({ content: {} }) })).rejects.toThrow('503')
    await recoverQuizBase({ read: s.read, post, remove: s.remove, quarantine: s.quarantine, doc: async () => ({ content: {} }) })
    expect(seen).toEqual([{ count: 1, recovered: true }])
  })

  it('a row that could not be re-keyed is announced only once the document loaded', async () => {
    const seen = notices()
    const s = store([row(1, { ts: -1 })])
    const quarantine = vi.fn(async () => { throw new Error('IndexedDB is wedged') })
    const doc = vi.fn().mockRejectedValueOnce(new Error('503')).mockResolvedValue({ content: {} })
    await expect(recoverQuizBase({ read: s.read, post: vi.fn(), remove: s.remove, quarantine, doc })).rejects.toThrow('503')
    expect(seen).toEqual([])
    await recoverQuizBase({ read: s.read, post: vi.fn(), remove: s.remove, quarantine, doc })
    expect(seen).toEqual([{ count: 1, recovered: true }])
  })

  it('without a quarantine dependency it re-keys through the browser queue itself', async () => {
    const update = vi.fn(async () => 1)
    vi.doMock('../src/db/dexie', () => ({ db: { pending: { update } } }))
    try {
      await recoverQuizBase({ read: async () => [row(4, { ts: -1 })], post: vi.fn(), remove: vi.fn(), doc: async () => ({ content: {} }) })
      expect(update).toHaveBeenCalledWith(4, { sessionId: 'quarantined:invalid:s' })
    } finally { vi.doUnmock('../src/db/dexie') }
  })
})

describe('stand-in size', { timeout: 60_000 }, () => {
  it('a recovery stand-in is no bigger than an ordinary upload, so a slow link can carry it', async () => {
    const s = store([row(2, { source: 'history', steps: [fiveImages()] })])
    const post = vi.fn(async (_events: Ev[]) => ({ ok: true }))
    await recoverQuizBase({ read: s.read, post, remove: s.remove, quarantine: s.quarantine, doc: async () => ({ content: {} }) })
    const [stand] = post.mock.calls[0][0]
    expect(JSON.stringify(stand)).toContain(IMAGE_NOT_STORED_SRC_PREFIX)
    expect(JSON.stringify({ events: [stand] }).length).toBeLessThanOrEqual(STAND_IN_TARGET_BYTES + 1024)
  })

  it('a large-text event whose images alone cannot bring it to the target is still sent within the storage limit', async () => {
    const s = store([row(2, { source: 'history', steps: [textStep('t'.repeat(5_000_000)), fiveImages()] })])
    const post = vi.fn(async (_events: Ev[]) => ({ ok: true }))
    await recoverQuizBase({ read: s.read, post, remove: s.remove, quarantine: s.quarantine, doc: async () => ({ content: {} }) })
    const [stand] = post.mock.calls[0][0]
    expect(JSON.stringify(stand)).toContain('t'.repeat(5_000_000))
    expect(JSON.stringify(stand).length).toBeLessThanOrEqual(8 * 1024 * 1024)
  })
})

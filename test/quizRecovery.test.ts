import { afterEach, describe, expect, it, vi } from 'vitest'
import { bounded, recoverQuizBase, removeAcknowledged } from '../src/lib/quizRecovery'

afterEach(() => vi.useRealTimers())

describe('quiz recovery', () => {
  it('removes only acknowledged identities when hydration prepends old work', () => {
    const old = { ev: { clientSeq: 1 } }, recent = { ev: { clientSeq: 2 } }
    expect(removeAcknowledged([old, recent], [recent])).toEqual([old])
  })

  it('drains recovered steps before reading the authoritative document', async () => {
    const calls: string[] = []
    const content = { type: 'doc', content: [{ type: 'paragraph' }] }
    const result = await recoverQuizBase({
      read: async () => [{ id: 7, sessionId: 's', ev: { clientSeq: 1, ts: 1, steps: [], source: 'input', delta: 1 } }],
      post: async () => { calls.push('post') },
      remove: async ids => { expect(ids).toEqual([7]); calls.push('ack') },
      doc: async () => { calls.push('doc'); return { content } },
    })
    expect(calls).toEqual(['post', 'ack', 'doc'])
    expect(result).toBe(content)
  })

  it('tells the student when the server kept a placeholder for an image in recovered work', async () => {
    // A closed tab's last events went only by beacon, whose answer nobody
    // read; the recovery drain is the first answer, and the page it rebuilds
    // from the record shows the placeholder.
    const { subscribeImageNotices } = await import('../src/editor/imageNotices')
    const seen: unknown[] = []
    const off = subscribeImageNotices((n) => seen.push(n))
    try {
      await recoverQuizBase({
        read: async () => [{ id: 7, sessionId: 's', ev: { clientSeq: 1, ts: 1, steps: [], source: 'image', delta: 1 } }],
        post: async () => ({ ok: true, ingested: 0, duplicates: 1, ids: [], imagesNotStored: [1], imagesNotStoredCount: 2 }),
        remove: async () => undefined,
        doc: async () => ({ content: null }),
      })
      expect(seen).toEqual([{ kind: 'not-stored', count: 2, recovered: true }])
    } finally { off() }
  })

  it('never loads a base or removes rows when the drain fails offline', async () => {
    const remove = vi.fn(), doc = vi.fn()
    await expect(recoverQuizBase({
      read: async () => [{ id: 7, sessionId: 's', ev: { clientSeq: 1, ts: 1, steps: [], source: 'input', delta: 1 } }],
      post: async () => { throw new Error('offline') }, remove, doc,
    })).rejects.toThrow('offline')
    expect(remove).not.toHaveBeenCalled()
    expect(doc).not.toHaveBeenCalled()
  })

  it('times out wedged storage without loading a speculative base', async () => {
    vi.useFakeTimers()
    const doc = vi.fn()
    const result = recoverQuizBase({ read: () => new Promise(() => {}), post: vi.fn(), remove: vi.fn(), doc })
    const check = expect(result).rejects.toThrow('timed out')
    await vi.advanceTimersByTimeAsync(8_000)
    await check
    expect(doc).not.toHaveBeenCalled()
  })

  it('clears timeout timers on successful recovery', async () => {
    vi.useFakeTimers()
    expect(await bounded(Promise.resolve('ok'))).toBe('ok')
    expect(vi.getTimerCount()).toBe(0)
  })
})

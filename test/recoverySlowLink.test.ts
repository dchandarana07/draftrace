/** The recovery drain on open (recoverQuizBase) over an uplink too slow for
 *  its usual 3.5 MB batch: before, every open timed out on the same batch and
 *  the student was paused behind "check your internet connection". */
import { expect, it, vi } from 'vitest'
import { recoverQuizBase } from '../src/lib/quizRecovery'
import { IMAGE_NOT_STORED_SRC_PREFIX } from '../server/lib/oversizeImages'
import type { PendingEvent } from '../src/db/dexie'

type Ev = PendingEvent['ev']
const UPLINK_15S = 1_875_000
const timeout = () => new DOMException('signal timed out', 'TimeoutError')
const imageRow = (id: number, chars: number): PendingEvent => ({ id, sessionId: 's', ev: {
  ts: id, clientSeq: id, source: 'image', delta: 1,
  steps: [{ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'image', attrs: { src: 'data:image/png;base64,' + 'A'.repeat(chars) } }] } }],
} as unknown as Ev })
const textRow = (id: number): PendingEvent => ({ id, sessionId: 's', ev: { ts: id, clientSeq: id, source: 'input', delta: 1, steps: [] } as unknown as Ev })
const slowPost = () => vi.fn(async (events: Ev[]) => {
  if (JSON.stringify({ events }).length > UPLINK_15S) throw timeout()
  return { ok: true }
})

it('splits a batch the uplink cannot carry in time, and every row arrives whole', { timeout: 30_000 }, async () => {
  const rows = [...Array.from({ length: 6 }, (_, i) => imageRow(i + 1, 500_000)), textRow(7)]
  const post = slowPost(), remove = vi.fn(async () => undefined), quarantine = vi.fn(async () => undefined)
  await expect(recoverQuizBase({ read: async () => rows, post, remove, quarantine, doc: async () => ({ content: { ok: true } }) }))
    .resolves.toEqual({ ok: true })
  expect(remove.mock.calls.flatMap((c) => c[0] as number[]).sort()).toEqual([1, 2, 3, 4, 5, 6, 7])
  expect(quarantine).not.toHaveBeenCalled()
})

it('a lone figure the uplink cannot carry is sent as a placeholder once the server is seen to answer, original kept', { timeout: 30_000 }, async () => {
  const rows = [imageRow(1, 2_500_000), textRow(2)]
  const post = slowPost(), remove = vi.fn(async () => undefined), quarantine = vi.fn(async () => undefined)
  await recoverQuizBase({ read: async () => rows, post, remove, quarantine, doc: async () => ({ content: {} }) })
  const sent = post.mock.calls.flatMap((c) => c[0] as Ev[])
  expect(sent.some((e) => e.clientSeq === 1 && JSON.stringify(e).includes(IMAGE_NOT_STORED_SRC_PREFIX))).toBe(true)
  expect(quarantine).toHaveBeenCalledWith([1], 'images')
  expect(remove.mock.calls.flatMap((c) => c[0] as number[])).toEqual([2])
})

it('a dead link still fails fast and replaces nothing', { timeout: 30_000 }, async () => {
  const rows = [imageRow(1, 2_500_000), ...Array.from({ length: 4 }, (_, i) => imageRow(i + 2, 500_000))]
  const post = vi.fn(async () => { throw timeout() })
  const quarantine = vi.fn(async () => undefined)
  await expect(recoverQuizBase({ read: async () => rows, post, remove: vi.fn(), quarantine, doc: async () => { throw timeout() } }))
    .rejects.toThrow()
  expect(post.mock.calls.length).toBeLessThanOrEqual(2)
  expect(quarantine).not.toHaveBeenCalled()
})

it('one timeout on a figure is not enough: it is sent whole again, and a congested moment does not cost the figure', { timeout: 30_000 }, async () => {
  // One 15-20 s stall while reopening (a congested moment, not a slow
  // link): the live recorder needs SLOW_LINK_TIMEOUTS_BEFORE_STAND_IN lone
  // timeouts before it swaps a figure, and so does the drain.
  const rows = [imageRow(1, 1_200_000)]
  let calls = 0
  const post = vi.fn(async () => { if (calls++ === 0) throw timeout(); return { ok: true } })
  const remove = vi.fn(async () => undefined), quarantine = vi.fn(async () => undefined)
  await recoverQuizBase({ read: async () => rows, post, remove, quarantine, doc: async () => ({ content: {} }) })
  const sent = post.mock.calls.flatMap((c) => c[0] as Ev[])
  expect(sent.some((e) => JSON.stringify(e).includes(IMAGE_NOT_STORED_SRC_PREFIX))).toBe(false)
  expect(quarantine).not.toHaveBeenCalled()
  expect(remove.mock.calls.flatMap((c) => c[0] as number[])).toEqual([1])
})

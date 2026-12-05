import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const h = vi.hoisted(() => ({ values: [] as any[], i: 0, effect: null as any, update: vi.fn() }))
vi.mock('react', () => ({
  useState: (initial: unknown) => {
    const i = h.i++
    if (!(i in h.values)) h.values[i] = initial
    return [h.values[i], (value: unknown) => { h.values[i] = value }]
  },
  useEffect: (fn: () => void, deps: unknown[]) => {
    if (!h.effect || deps.some((v, i) => v !== h.effect.deps[i])) {
      h.effect?.cleanup?.(); h.effect = { deps, cleanup: fn() }
    }
  },
}))
vi.mock('../src/db/dexie', () => ({ db: { docs: { update: h.update } } }))
import { useAutosave } from '../src/hooks/useAutosave'
class Editor extends EventEmitter {
  text = ''
  getJSON() { return { text: this.text } }
  edit(text: string) { this.text = text; this.emit('update') }
}
const render = (editor: Editor, doc: string) => { h.i = 0; return useAutosave(editor as any, doc) }
const deferred = () => {
  let resolve!: (v: number) => void
  const promise = new Promise<number>(r => { resolve = r })
  return { promise, resolve }
}
const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
beforeEach(() => {
  vi.useFakeTimers(); h.values = []; h.i = 0; h.effect = null; h.update.mockReset()
  h.update.mockResolvedValue(1)
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout: (...a: any[]) => (setTimeout as any)(...a), clearTimeout: (id: any) => clearTimeout(id) }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'hidden' }))
})
afterEach(async () => { h.effect?.cleanup?.(); await tick(); vi.useRealTimers(); vi.unstubAllGlobals() })
it('an older save cannot clear a newer edit before the unload flush', async () => {
  const first = deferred(); h.update.mockReturnValueOnce(first.promise)
  const editor = new Editor(); render(editor, 'A')
  editor.edit('first'); await vi.advanceTimersByTimeAsync(600)
  editor.edit('newer')
  first.resolve(1); await tick()
  expect(h.values[0]).toBe('saving')
  window.dispatchEvent(new Event('beforeunload')); await tick()
  expect(h.update.mock.calls.map(([id, row]) => [id, row.content.text])).toEqual([['A', 'first'], ['A', 'newer']])
  expect(h.values[0]).toBe('saved')
})
it('cleanup writes remain bound to their original document and cannot mark the next one saved', async () => {
  const first = deferred(); h.update.mockReturnValueOnce(first.promise)
  const a = new Editor(), b = new Editor()
  render(a, 'A'); a.edit('answer A')
  render(b, 'B'); b.edit('answer B'); await tick()
  first.resolve(1); await tick()
  expect(h.values[0]).toBe('saving')
  window.dispatchEvent(new Event('beforeunload')); await tick()
  expect(h.update.mock.calls.map(([id, row]) => [id, row.content.text])).toEqual([['A', 'answer A'], ['B', 'answer B']])
})
it('flushes captured content after editor destruction and cancels its old timer', async () => {
  const editor = new Editor(); render(editor, 'A'); editor.edit('retained')
  editor.getJSON = () => { throw new Error('editor destroyed') }
  h.effect.cleanup(); h.effect = null; await tick()
  await vi.advanceTimersByTimeAsync(1000)
  expect(h.update).toHaveBeenCalledTimes(1)
  expect(h.update.mock.calls[0][1].content).toEqual({ text: 'retained' })
})
it('shows failure when the local document was not written', async () => {
  h.update.mockResolvedValue(0)
  const editor = new Editor(); render(editor, 'A'); editor.edit('not saved')
  await vi.advanceTimersByTimeAsync(600)
  expect(h.values[0]).toBe('error')
})

it('serializes older cleanup writes before saves from a reopened document', async () => {
  const first = deferred(); h.update.mockReturnValueOnce(first.promise)
  const oldA = new Editor(), b = new Editor(), newA = new Editor()
  render(oldA, 'reopen-A'); oldA.edit('initial A'); await vi.advanceTimersByTimeAsync(600)
  oldA.edit('old A cleanup')
  render(b, 'B'); render(newA, 'reopen-A'); newA.edit('newest A')
  await vi.advanceTimersByTimeAsync(600)
  expect(h.update).toHaveBeenCalledTimes(1)
  first.resolve(1); await tick()
  expect(h.update.mock.calls.map(([id, row]) => [id, row.content.text])).toEqual([
    ['reopen-A', 'initial A'], ['reopen-A', 'old A cleanup'], ['reopen-A', 'newest A'],
  ])
})

/** PasteCapture's stash (the text and time the recorder attaches to a paste
 *  or drop event): stamped on the recorder's own clock, and filled for text
 *  dragged in from outside the editor (e.g. the Ask AI panel) but never for
 *  a drag inside the document. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getSchema } from '@tiptap/core'
import { Fragment, Slice } from '@tiptap/pm/model'
import { EditorState, type Plugin } from '@tiptap/pm/state'
import { extensions } from '../src/editor/extensions'
import { PasteCapture, consumeRecentPaste, clearPending } from '../src/editor/extensions/PasteCapture'
import { recorderNow, resetRecorderClock } from '../src/lib/recorderClock'

const schema = getSchema(extensions)
const para = (t: string) => schema.nodes.paragraph.create(null, schema.text(t))
let perf = 0
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(new Date('2026-11-19T10:00:00Z'))
  perf = 0
  vi.stubGlobal('performance', { now: () => perf })
  resetRecorderClock(); clearPending()
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); clearPending(); resetRecorderClock() })

function setup() {
  const state = EditorState.create({ schema, doc: schema.nodes.doc.create(null, [para('start')]) })
  const view = { state, isDestroyed: false, editable: true, dragging: null as unknown, dispatch: vi.fn(), posAtCoords: () => ({ pos: 1 }) }
  const plugins = (PasteCapture.config.addProseMirrorPlugins as (this: unknown) => Plugin[]).call({ options: { onPaste: undefined } })
  const props = plugins[0].props as {
    handlePaste: (v: unknown, e: unknown, s: Slice) => boolean
    handleDrop: (v: unknown, e: unknown, s: Slice, moved: boolean) => boolean
  }
  return { view, props }
}
const textSlice = (t: string) => new Slice(Fragment.from(para(t)), 0, 0)
const dropEvent = { dataTransfer: { files: [] }, clientX: 0, clientY: 0 }

it('a paste after the device clock stepped back is still handed over, at the recorder clock\'s time', () => {
  const { view, props } = setup()
  recorderNow() // the tab has recorded before
  vi.setSystemTime(Date.now() - 30_000); perf += 50
  const expected = recorderNow() // what the recorder's clock reads now
  expect(props.handlePaste(view, { clipboardData: { files: [] } }, textSlice('quoted words'))).toBe(false)
  const got = consumeRecentPaste()
  expect(got?.text).toBe('quoted words')
  expect(got!.ts).toBeGreaterThanOrEqual(expected)
})

it('a text drop from outside the editor is stashed as a drop, for the drop only', () => {
  const { view, props } = setup()
  expect(props.handleDrop(view, dropEvent, textSlice('an answer'), false)).toBe(false)
  expect(consumeRecentPaste()).toBeNull() // a paste does not take it
  expect(consumeRecentPaste(500, 'drop')?.text).toBe('an answer')
})

it('a drag that started in this editor (copy or move) stashes nothing', () => {
  const { view, props } = setup()
  view.dragging = { slice: textSlice('my own words'), move: false }
  props.handleDrop(view, dropEvent, textSlice('my own words'), false)
  props.handleDrop(view, dropEvent, textSlice('my own words'), true)
  expect(consumeRecentPaste(500, 'drop')).toBeNull()
})

it('a stale drop stash expires', () => {
  const { view, props } = setup()
  props.handleDrop(view, dropEvent, textSlice('an answer'), false)
  vi.setSystemTime(Date.now() + 2_000); perf += 2_000
  expect(consumeRecentPaste(500, 'drop')).toBeNull()
})

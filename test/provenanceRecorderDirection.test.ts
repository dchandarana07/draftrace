/**
 * The undo / redo direction travels from the recorder to the engine inside
 * the stored steps JSON (historyDir). Pins each hop: the recorder writes it
 * from prosemirror-history's meta, the server's ingest keeps it, EditSim
 * records it the same way, and a session recorded partly before the field
 * existed still replays correctly.
 */
import { describe, expect, it, vi } from 'vitest'
vi.mock('../src/db/dexie', () => ({ db: { pending: {} } }))
vi.mock('../src/lib/api', () => ({ api: {} }))
import { EditorState, TextSelection, type Transaction } from '@tiptap/pm/state'
import { history, undo, redo } from '@tiptap/pm/history'
import { stepsJson } from '../src/hooks/useSessionRecorder'
import { storableJson } from '../server/lib/requestValidation'
import { omitOversizedImages } from '../server/lib/oversizeImages'
import { EditSim, schema, BODY, S2 } from './helpers/editSim'
import { computeProvenance } from '../src/lib/provenance'

function editor() {
  let state = EditorState.create({ schema, plugins: [history()] })
  const trs: Transaction[] = []
  const run = (tr: Transaction) => { trs.push(tr); state = state.apply(tr) }
  return {
    trs,
    type(text: string, time: number) { const tr = state.tr.insertText(text); tr.setTime(time); run(tr) },
    del(n: number, time: number) {
      const p = state.selection.from
      const tr = state.tr.setSelection(TextSelection.create(state.doc, p - n, p)).deleteSelection(); tr.setTime(time); run(tr)
    },
    undo() { undo(state, run) },
    redo() { redo(state, run) },
  }
}

describe('recorder: history steps carry their direction', () => {
  it('undo steps get historyDir undo, redo steps redo, everything else nothing', () => {
    const e = editor()
    e.type('hello world', 1000)
    e.del(5, 5000)
    e.undo(); e.redo(); e.undo(); e.undo()
    const rec = e.trs.map((tr) => stepsJson(tr, tr.getMeta('history$') ? 'history' : 'input') as Array<Record<string, unknown>>)
    expect(rec[0][0].historyDir).toBeUndefined()
    expect(rec[1][0].historyDir).toBeUndefined()
    expect(rec.slice(2).map((steps) => steps.map((st) => st.historyDir))).toEqual([['undo'], ['redo'], ['undo'], ['undo']])
    // the step itself is untouched
    const { historyDir: _, ...plain } = rec[2][0]
    expect(plain).toEqual(e.trs[2].steps[0].toJSON())
  })
  it('a history-sourced transaction without the history meta records plain steps', () => {
    const e = editor()
    e.type('abc', 1000)
    expect((stepsJson(e.trs[0], 'history') as Array<Record<string, unknown>>)[0].historyDir).toBeUndefined()
  })
  it('EditSim records exactly what the recorder does', () => {
    const s = new EditSim(); s.type('abc def'); s.wait(3000); s.backspace(3); s.wait(3000); s.undo(); s.redo()
    for (const ev of s.events.filter((x) => x.source === 'history')) {
      const dir = (ev.steps as Array<Record<string, unknown>>)[0].historyDir
      expect(dir === 'undo' || dir === 'redo').toBe(true)
    }
    const e = editor()
    e.type('x', 1000); e.undo()
    expect(stepsJson(e.trs[1], 'history')).toEqual([{ ...e.trs[1].steps[0].toJSON(), historyDir: 'undo' }])
  })
})

describe('server ingest keeps the direction', () => {
  it('storableJson and the oversized-image pass leave historyDir on the steps', () => {
    const src = 'data:image/png;base64,' + 'A'.repeat(20_000)
    const steps = [
      { stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text: 'a\u0000b' }] }, historyDir: 'redo' },
      { stepType: 'replace', from: 4, to: 4, slice: { content: [{ type: 'image', attrs: { src } }] }, historyDir: 'redo' },
    ]
    const stored = storableJson(JSON.parse(JSON.stringify(steps))) as Array<Record<string, unknown>>
    // a tiny budget forces the image-replacement path
    expect(omitOversizedImages(stored, 2_000).imagesOmitted).toBe(1)
    expect(JSON.stringify(stored)).not.toContain('AAAAAAAA')
    expect(stored.map((st) => st.historyDir)).toEqual(['redo', 'redo'])
  })
})

describe('a session recorded across the change', () => {
  const strip = (ev: { source: string; steps: unknown }) =>
    ev.source === 'history' ? { ...ev, steps: (ev.steps as Array<Record<string, unknown>>).map(({ historyDir: _, ...st }) => st) } : ev
  it('legacy undos followed by recorded redos come back to the forward state', () => {
    const s = new EditSim(); s.type(BODY)
    const p = s.find(S2)
    s.wait(3000); const t = s.cut(p, p + S2.length)
    s.wait(3000); s.sel(p); s.paste(t)
    s.wait(3000); s.sel(p); s.type('Yes. ', 120)
    const forward = computeProvenance(schema, [], s.events).totals
    for (let i = 0; i < 3; i++) { s.wait(3000); s.undo() }
    const cut = s.events.length
    for (let i = 0; i < 3; i++) { s.wait(3000); s.redo() }
    const events = s.events.map((ev, i) => (i < cut ? strip(ev) : ev)) as typeof s.events
    const prov = computeProvenance(schema, [], events)
    expect(prov.stepsSkipped).toBe(0)
    expect(prov.totals).toEqual(forward)
  })
  it('recorded undos followed by legacy redos come back to the forward state', () => {
    const s = new EditSim(); s.type(BODY)
    const p = s.find(S2)
    s.wait(3000); s.sel(p); s.paste(S2)
    s.wait(3000); s.cut(p, p + S2.length)
    s.wait(3000); s.sel(p); s.type(S2, 120)
    const forward = computeProvenance(schema, [], s.events).totals
    s.wait(3000); s.undo()
    const cut = s.events.length
    s.wait(3000); s.redo()
    const events = s.events.map((ev, i) => (i >= cut ? strip(ev) : ev)) as typeof s.events
    expect(computeProvenance(schema, [], events).totals).toEqual(forward)
  })
})

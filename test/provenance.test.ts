import { describe, it, expect } from 'vitest'
import { getSchema } from '@tiptap/core'
import { EditorState } from '@tiptap/pm/state'
import type { Schema } from '@tiptap/pm/model'
import { extensions } from '../src/editor/extensions'
import { alignReplace, computeProvenance, type CharMeta } from '../src/lib/provenance'

const schema = getSchema(extensions) as Schema

type Ev = { ts: number; source: string; delta: number; steps: unknown[] }

const ai = (ts = 1000): CharMeta => ({ origin: 'ai', ts })
const ty = (ts = 2000): CharMeta => ({ origin: 'typed', ts })
const metasFor = (text: string, m: CharMeta) => Array.from(text, () => m)

// ── alignReplace: the core of the laundering fix ─────────────────────────────
describe('alignReplace', () => {
  it('preserves an unchanged interior run when edits happen on BOTH sides (the demo bug)', () => {
    // removed = [typed "AA"] + [ai "MIDDLE_TEXT_HERE"] + [typed "ZZ"]
    const mid = 'MIDDLE_TEXT_HERE'
    const removed = 'AA' + mid + 'ZZ'
    const removedMetas = [...metasFor('AA', ty()), ...metasFor(mid, ai()), ...metasFor('ZZ', ty())]
    // ins edits the first and last char but keeps the AI middle verbatim
    const ins = 'AX' + mid + 'YZ'
    const r = alignReplace(removed, removedMetas, ins)
    // every char of the AI middle survives with origin 'ai'
    const midStart = ins.indexOf(mid)
    for (let i = 0; i < mid.length; i++) {
      expect(r.survivors[midStart + i]?.origin).toBe('ai')
    }
    expect(r.anySurvivor).toBe(true)
  })

  it('a pure deletion reports the removed text and no survivors', () => {
    const removed = 'deleted words here'
    const r = alignReplace(removed, metasFor(removed, ty()), '')
    expect(r.netText).toBe(removed)
    expect(r.anySurvivor).toBe(false)
  })

  it('a single-char middle insertion preserves everything around it', () => {
    const removed = 'hello world'
    const ins = 'hello, world'
    const r = alignReplace(removed, metasFor(removed, ai()), ins)
    // only the inserted comma is new; all other chars survive as 'ai'
    const newCount = r.survivors.filter((s) => s === null).length
    expect(newCount).toBe(1)
  })

  it('never invents survivors when nothing matches', () => {
    const r = alignReplace('aaaa', metasFor('aaaa', ai()), 'zzzz')
    expect(r.anySurvivor).toBe(false)
    expect(r.netText).toBe('aaaa')
  })
})

// ── computeProvenance: end-to-end on synthetic event streams ─────────────────
/** Build a recorder-shaped event stream by applying ops to a real EditorState. */
function record(ops: Array<{ source: string; mutate: (s: EditorState) => EditorState; ts: number }>) {
  let state = EditorState.create({ schema })
  const events: Ev[] = []
  for (const op of ops) {
    const before = state
    state = op.mutate(state)
    events.push({
      ts: op.ts,
      source: op.source,
      delta: state.doc.nodeSize - before.doc.nodeSize,
      steps: stepsBetween(before, state),
    })
  }
  return { state, events }
}

/** Steps that transform `before` into `after` (single replace of the changed span). */
function stepsBetween(before: EditorState, after: EditorState) {
  const tr = before.tr.replaceWith(0, before.doc.content.size, after.doc.content)
  return tr.steps.map((s) => s.toJSON())
}

const insertText = (text: string, at: number) => (s: EditorState) =>
  s.apply(s.tr.insertText(text, at))

const insertImageAtEnd = () => (s: EditorState) => {
  const node = schema.nodes.image.create({ src: 'data:image/png;base64,iVBORw0KGgo=' })
  return s.apply(s.tr.insert(s.doc.content.size, node))
}

describe('computeProvenance (end-to-end)', () => {
  it('plain typing is all typed', () => {
    const { events } = record([
      { source: 'input', ts: 1, mutate: insertText('I wrote this myself.', 1) },
    ])
    const prov = computeProvenance(schema, [], events as never)
    const typed = prov.spans.filter((s) => s.origin === 'typed').length
    expect(typed).toBeGreaterThan(0)
    expect(prov.spans.every((s) => s.origin === 'typed' || s.origin === 'prior')).toBe(true)
  })

  it('an Ask-AI insert stays internal AI even after typing edits around it', () => {
    const aiText = 'In conclusion, attention is the gateway to memory and focus matters most.'
    const { events } = record([
      { source: 'input', ts: 1, mutate: insertText('Intro sentence here. ', 1) },
      { source: 'ai', ts: 2, mutate: (s) => insertText(aiText, s.doc.content.size - 1)(s) },
      // edit BEFORE and AFTER the AI text in one replace (the laundering trigger)
      {
        source: 'input',
        ts: 3,
        mutate: (s) => {
          // change the intro and append a char at the very end
          let st = s.apply(s.tr.insertText('X', 1))
          st = st.apply(st.tr.insertText('Y', st.doc.content.size - 1))
          return st
        },
      },
    ])
    const prov = computeProvenance(schema, [], events as never)
    const text = prov.finalDoc.textBetween(0, prov.finalDoc.content.size, '\n')
    expect(text).toContain('In conclusion')
    // the AI sentence must NOT be laundered into typed
    const aiChars = prov.liveMetas.filter((m) => m?.origin === 'ai').length
    expect(aiChars).toBeGreaterThan(aiText.length * 0.8)
  })

  it('a paste duplicating existing typed text stays paste — not laundered to typed (A1 whitewash)', () => {
    // Real insert steps (not the full-doc-replace harness) so the paste is a
    // pure insertion and hits findTransplant — the exact path that used to
    // launder a duplicate into the surrounding text's clean origin.
    let state = EditorState.create({ schema })
    const dup = 'This exact sentence is already present in the document body verbatim.'
    const events: Ev[] = []
    const push = (text: string, at: number, source: string, ts: number) => {
      const tr = state.tr.insertText(text, at)
      const after = state.apply(tr)
      events.push({ ts, source, delta: after.doc.nodeSize - state.doc.nodeSize, steps: tr.steps.map((s) => s.toJSON()) })
      state = after
    }
    push(dup + ' ', 1, 'input', 1) // type the original
    push(dup, state.doc.content.size - 1, 'paste', 2) // paste a verbatim duplicate
    const prov = computeProvenance(schema, [], events as never)
    const pasteChars = prov.liveMetas.filter((m) => m?.origin === 'paste').length
    // the pasted copy must remain 'paste', not inherit the typed original's origin
    expect(pasteChars).toBeGreaterThan(dup.length * 0.8)
  })

  it('an inserted image carries no text origin and does not corrupt surrounding typed text', () => {
    const body = 'This is my own analysis of the circuit.'
    const { state, events } = record([
      { source: 'input', ts: 1, mutate: insertText(body, 1) },
      { source: 'image', ts: 2, mutate: insertImageAtEnd() },
      // edit the typed text AFTER the image exists — must stay typed
      { source: 'input', ts: 3, mutate: (s) => s.apply(s.tr.insertText('Note: ', 1)) },
    ])
    // the document really does contain an image node
    let hasImage = false
    state.doc.descendants((n) => {
      if (n.type.name === 'image') hasImage = true
    })
    expect(hasImage).toBe(true)

    const prov = computeProvenance(schema, [], events as never)
    // every text character is typed — the image contributes nothing to totals,
    // and editing near it never laundered or corrupted the surrounding text.
    expect(prov.totals.typed).toBe(body.length + 'Note: '.length)
    expect(prov.totals.unknown).toBe(0)
    expect(prov.totals.paste).toBe(0)
    expect(prov.spans.every((s) => s.origin === 'typed' || s.origin === 'prior')).toBe(true)
  })
})


describe('replay integrity signals', () => {
  const typed = (ts: number, from: number, text: string) => ({
    id: ts, ts, source: 'input', delta: text.length,
    steps: [{ stepType: 'replace', from, to: from, slice: { content: [{ type: 'text', text }] } }],
  })

  it('counts a step that cannot apply instead of dying — and keeps replaying', () => {
    const events = [typed(1, 1, 'ab'), typed(2, 999, 'zz'), typed(3, 3, 'c')]
    const prov = computeProvenance(schema, [], events as never)
    expect(prov.stepsSkipped).toBe(1)
    expect(prov.finalDoc.textContent).toBe('abc')
  })

  it('reports 0 skipped steps for a clean record', () => {
    const prov = computeProvenance(schema, [], [typed(1, 1, 'ok')] as never)
    expect(prov.stepsSkipped).toBe(0)
  })

  it('a client clock older than every snapshot still replays from the earliest snapshot, not an empty doc', () => {
    const anchor = { id: 's1', ts: 1_000_000, content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Q1 ' }] }, { type: 'paragraph' }] } }
    // event.ts far BEFORE the anchor's ts (a laptop clock days behind)
    const events = [typed(5, 6, 'answer')] // position 6 = inside the second paragraph of the anchor
    const prov = computeProvenance(schema, [anchor], events as never)
    expect(prov.stepsSkipped).toBe(0)
    expect(prov.finalDoc.textContent).toContain('answer')
    expect(prov.finalDoc.textContent).toContain('Q1')
  })
})

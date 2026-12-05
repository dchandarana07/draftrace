/**
 * Moving, undoing and re-pasting the student's own text, driven through a real
 * editor. Two rules, tested together because each is the other's risk:
 *   1. text the student typed in this session keeps its typed origin when it
 *      is moved or restored by undo;
 *   2. no sequence of edits makes more characters "typed" than were keyed, and
 *      pasted or assistant text keeps its origin wherever it goes.
 */
import { describe, expect, it } from 'vitest'
import { EditSim, schema, BODY, S1, S2, S3, S4 } from './helpers/editSim'
import { computeProvenance, ProvenancePainter, type OriginType } from '../src/lib/provenance'

const EXTERNAL = 'When the flood finally came in the night the people of the town moved their things to the roof and waited there. '

function analyse(s: EditSim) {
  const prov = computeProvenance(schema, [], s.events)
  // Time Flow paints with the incremental engine: it must agree with the report.
  const painter = new ProvenancePainter(schema, [], s.events)
  painter.seek(s.events.length - 1)
  expect(painter.spans().map((x) => [x.from, x.to, x.origin])).toEqual(prov.spans.map((x) => [x.from, x.to, x.origin]))
  expect(prov.stepsSkipped).toBe(0)
  expect(prov.finalDoc.textContent).toBe(s.text())
  // Rule 2, checked on every scenario: typed-labelled characters never exceed
  // the characters actually keyed.
  const keyed = s.events.filter((e) => e.source === 'input' && e.delta > 0).length
  expect(prov.totals.typed).toBeLessThanOrEqual(keyed)
  // one metadata object per character: the same one twice would be a duplicated character
  const metas = prov.liveMetas.filter(Boolean)
  expect(new Set(metas).size).toBe(metas.length)
  return prov
}
/** Origin of every character of the first occurrence of `text` in the final doc. */
function originsOf(s: EditSim, text: string, occurrence = 0): Set<OriginType> {
  const prov = computeProvenance(schema, [], s.events)
  const out = new Set<OriginType>()
  let seen = 0
  prov.finalDoc.descendants((n, p) => {
    if (!n.isText) return
    let i = -1
    while ((i = n.text!.indexOf(text, i + 1)) !== -1) {
      if (seen++ === occurrence) for (let k = 0; k < text.length; k++) out.add(prov.liveMetas[p + i + k]?.origin ?? 'prior')
    }
  })
  return out
}
// Every scenario runs twice: with undo / redo direction recorded on the steps,
// and as a legacy recording without it (every session before historyDir), in
// which the engine infers the direction.
describe.each([false, true])('legacy history recording: %s', (legacyHistory) => {
  const typedBody = () => { const s = new EditSim(undefined, { legacyHistory }); s.type(BODY); return s }

  describe('moving your own typed text keeps it typed', () => {
    it('copy a sentence, paste it elsewhere, delete the original', () => {
      const s = typedBody()
      const p = s.find(S2)
      s.sel(s.end()); s.paste(S2)
      s.cut(p, p + S2.length)
      const prov = analyse(s)
      expect(prov.totals.paste).toBe(0)
      expect(prov.totals.typed).toBe(BODY.length)
    })
    it('copy, paste, then backspace the original away character by character', () => {
      const s = typedBody()
      const p = s.find(S2)
      s.sel(s.end()); s.paste(S2)
      s.sel(p + S2.length); s.backspace(S2.length)
      const prov = analyse(s)
      expect(prov.totals.paste).toBe(0)
      expect(prov.totals.typed).toBe(BODY.length)
    })
    it('cut a sentence and paste it back three minutes later', () => {
      const s = typedBody()
      const p = s.find(S2)
      const text = s.cut(p, p + S2.length)
      s.wait(180_000)
      s.sel(s.end()); s.paste(text)
      const prov = analyse(s)
      expect(prov.totals.paste).toBe(0)
      expect(prov.totals.typed).toBe(BODY.length)
    })
    it('cut a sentence and paste it over another selected sentence', () => {
      const s = typedBody()
      const p = s.find(S2)
      const text = s.cut(p, p + S2.length)
      const q = s.find(S4)
      s.sel(q, q + S4.length); s.paste(text)
      const prov = analyse(s)
      expect(prov.totals.paste).toBe(0)
      expect(prov.totals.typed).toBe(S1.length + S2.length + S3.length)
    })
  })

  describe('a move cannot multiply or launder text', () => {
    it('a duplicate stays paste while the original is still in the document', () => {
      const s = typedBody()
      s.sel(s.end()); s.paste(S2)
      const prov = analyse(s)
      expect(prov.totals.paste).toBe(S2.length)
      expect(prov.totals.typed).toBe(BODY.length)
    })
    it('text that was never typed stays paste however it is duplicated and deleted', () => {
      const s = typedBody()
      s.sel(s.end()); s.paste(EXTERNAL)
      const p = s.find(EXTERNAL)
      s.sel(s.end()); s.paste(EXTERNAL) // a second copy of the outside text
      s.cut(p, p + EXTERNAL.length) // delete the first
      const prov = analyse(s)
      expect(prov.totals.paste).toBe(EXTERNAL.length)
      expect(prov.totals.typed).toBe(BODY.length)
    })
    it('two pasted copies and one deleted original credit one copy, not two', () => {
      const s = typedBody()
      const p = s.find(S2)
      s.sel(s.end()); s.paste(S2)
      s.sel(s.end()); s.paste(S2)
      s.cut(p, p + S2.length)
      const prov = analyse(s)
      expect(prov.totals.typed).toBe(BODY.length)
      expect(prov.totals.paste).toBe(S2.length)
    })
    it('one cut pasted twice credits one copy', () => {
      const s = typedBody()
      const p = s.find(S2)
      const text = s.cut(p, p + S2.length)
      s.sel(s.end()); s.paste(text)
      s.sel(s.end()); s.paste(text)
      const prov = analyse(s)
      expect(prov.totals.typed).toBe(BODY.length)
      expect(prov.totals.paste).toBe(S2.length)
    })
    it('cut, undo, then paste the clipboard: the paste is a duplicate, not a move', () => {
      const s = typedBody()
      const p = s.find(S2)
      const text = s.cut(p, p + S2.length)
      s.undo()
      s.sel(s.end()); s.paste(text)
      const prov = analyse(s)
      expect(prov.totals.typed).toBe(BODY.length)
      expect(prov.totals.paste).toBe(S2.length)
    })
    it('copy, paste, delete the original, undo: still one typed copy', () => {
      const s = typedBody()
      const p = s.find(S2)
      s.sel(s.end()); s.paste(S2)
      s.cut(p, p + S2.length)
      s.undo()
      const prov = analyse(s)
      expect(prov.totals.typed).toBe(BODY.length)
      expect(prov.totals.paste).toBe(S2.length)
      expect([...originsOf(s, S2, 0)]).toEqual(['typed']) // the restored original is the typed one
    })
    it('a paste that wraps a typed sentence in outside text is all paste', () => {
      const s = typedBody()
      const p = s.find(S2)
      s.sel(s.end()); s.paste(S2 + EXTERNAL)
      s.cut(p, p + S2.length)
      const prov = analyse(s)
      expect(prov.totals.paste).toBe(S2.length + EXTERNAL.length)
    })
    it('an edited original does not release its copy', () => {
      const s = typedBody()
      const p = s.find(S2)
      s.sel(s.end()); s.paste(S2)
      s.sel(p + 3); s.type('x') // the original no longer matches, but it is still there
      const prov = analyse(s)
      expect(prov.totals.paste).toBe(S2.length)
    })
    it('assistant text stays assistant text when copied and the original deleted', () => {
      const s = new EditSim(undefined, { legacyHistory })
      s.type(S1)
      s.paste(EXTERNAL, 'ai')
      const p = s.find(EXTERNAL)
      s.sel(s.end()); s.type(S3)
      s.sel(s.end()); s.paste(EXTERNAL)
      s.cut(p, p + EXTERNAL.length)
      const prov = analyse(s)
      expect([...originsOf(s, EXTERNAL)]).toEqual(['ai'])
      expect(prov.totals.typed).toBe(S1.length + S3.length)
    })
    it('pasted text stays pasted when cut and pasted back', () => {
      const s = typedBody()
      s.sel(s.end()); s.paste(EXTERNAL)
      const p = s.find(EXTERNAL)
      const text = s.cut(p, p + EXTERNAL.length)
      s.wait(60_000)
      s.sel(1); s.paste(text)
      const prov = analyse(s)
      expect(prov.totals.paste).toBe(EXTERNAL.length)
      expect(prov.totals.typed).toBe(BODY.length)
    })
    it('an outside paste over a selected typed sentence keeps none of it typed', () => {
      const s = typedBody()
      const q = s.find(S4)
      s.sel(q, q + S4.length); s.paste(EXTERNAL)
      const prov = analyse(s)
      // Words the two sentences share ("in the", "and the") used to align as
      // unchanged and stay typed (24 characters here); an outside paste keeps
      // survivors only when it is an edit of the selection (provenancePasteOver).
      expect(prov.totals.paste).toBe(EXTERNAL.length)
      expect(prov.totals.typed).toBe(BODY.length - S4.length)
    })
  })

  describe('undo restores the original origins', () => {
    it('backspace a sentence character by character, then undo', () => {
      const s = typedBody()
      s.wait(3000); s.backspace(S4.length); s.wait(2000)
      s.undo()
      expect(s.text()).toBe(BODY)
      const prov = analyse(s)
      expect(prov.totals.typed).toBe(BODY.length)
      expect(prov.totals.history + prov.totals.unknown).toBe(0)
    })
    it('forward-delete a sentence character by character, then undo', () => {
      const s = typedBody()
      const p = s.find(S2)
      s.wait(3000)
      for (let i = 0; i < S2.length; i++) { s.sel(p + 1); s.backspace(1) }
      s.wait(2000); s.undo()
      expect(s.text()).toBe(BODY)
      expect(analyse(s).totals.typed).toBe(BODY.length)
    })
    it('delete a short word and undo', () => {
      const s = typedBody()
      s.wait(3000)
      const p = s.find('grandmother')
      s.cut(p, p + 11); s.wait(2000); s.undo()
      expect(analyse(s).totals.typed).toBe(BODY.length)
    })
    it('type a few characters, undo, redo', () => {
      const s = typedBody()
      s.wait(3000); s.type('ok then. '); s.wait(2000)
      s.undo(); s.wait(1000); s.redo()
      expect(s.text()).toBe(BODY + 'ok then. ')
      const prov = analyse(s)
      expect(prov.totals.typed).toBe(BODY.length + 9)
      expect(prov.totals.history).toBe(0)
    })
    it('undo gives each restored character the origin it had, not a neighbour’s', () => {
      // Outside text and typed text are both deleted a character at a time, in
      // different places, then both restored. Matching restored characters to
      // deletions by text alone could hand a typed "e" to a pasted one.
      const s = typedBody()
      s.sel(s.end()); s.paste(EXTERNAL)
      s.wait(3000)
      s.sel(s.end()); s.backspace(30) // 30 pasted characters
      s.wait(3000)
      const p = s.find(S2)
      s.sel(p + 30); s.backspace(30) // 30 typed characters
      s.wait(3000)
      s.undo(); s.wait(1000); s.undo()
      expect(s.text()).toBe(BODY + EXTERNAL)
      const prov = analyse(s)
      expect(prov.totals.typed).toBe(BODY.length)
      expect(prov.totals.paste).toBe(EXTERNAL.length)
    })
    it('undoing the deletion of pasted text restores it as pasted', () => {
      const s = typedBody()
      s.sel(s.end()); s.paste(EXTERNAL)
      s.wait(3000); s.backspace(EXTERNAL.length); s.wait(2000); s.undo()
      const prov = analyse(s)
      expect(prov.totals.paste).toBe(EXTERNAL.length)
      expect(prov.totals.typed).toBe(BODY.length)
    })
    it('undoing a paste-over restores the replaced sentence as typed', () => {
      const s = typedBody()
      const q = s.find(S4)
      s.wait(3000)
      s.sel(q, q + S4.length); s.paste(EXTERNAL); s.wait(2000); s.undo()
      expect(s.text()).toBe(BODY)
      const prov = analyse(s)
      expect(prov.totals.typed).toBe(BODY.length)
      expect(prov.totals.paste + prov.totals.history).toBe(0)
    })
  })

  // ── found by an independent adversarial review of the engine ────────────────
  describe('undo and redo after moves cannot duplicate typed text', () => {
    it('cut, paste, paste a copy at the old place, undo, redo', () => {
      const s = typedBody()
      const p = s.find(S2)
      const text = s.cut(p, p + S2.length)
      s.sel(s.end()); s.paste(text)
      s.sel(p); s.paste(text)
      s.undo(); s.redo()
      const prov = analyse(s)
      expect(prov.totals.typed).toBe(BODY.length)
      expect(prov.totals.paste).toBe(S2.length)
    })
    it('the same cycle three times over', () => {
      const s = typedBody()
      for (let n = 0; n < 3; n++) {
        const p = s.find(S2)
        const text = s.cut(p, p + S2.length)
        s.sel(s.end()); s.paste(text)
        s.sel(p); s.paste(text)
        s.undo(); s.redo()
      }
      expect(analyse(s).totals.typed).toBeLessThanOrEqual(BODY.length)
    })
    it('a copy, two overlapping deletions in the original, both undone', () => {
      const s = typedBody()
      const p = s.find(S2)
      s.sel(s.end()); s.paste(S2)
      s.wait(3000); s.cut(p + 20, p + 60)
      s.wait(3000); s.cut(p - 10, p + 30)
      s.wait(3000); s.undo(); s.wait(1000); s.undo()
      expect(s.text()).toBe(BODY + S2)
      const prov = analyse(s)
      expect(prov.totals.typed).toBe(BODY.length)
      expect(prov.totals.paste).toBe(S2.length)
    })
  })

  describe('undo after edits made at different times around one spot', () => {
    const NATURAL = [S1, S2, S3, S4, EXTERNAL,
      'She counted the steps twice because the second count never matched the first one. ',
      'Nobody had told the baker that the bridge on the north road was already under water. ',
      'By noon the radio only played the same warning and then a long hiss of static. ',
    ]
    it('paste over a selected sentence by mistake, undo: every sentence pair restores as typed', () => {
      for (const mine of NATURAL.slice(0, 4)) for (const other of NATURAL) {
        if (mine === other) continue
        const s = typedBody(); s.wait(3000)
        const q = s.find(mine)
        s.sel(q, q + mine.length); s.paste(other); s.wait(2000); s.undo()
        expect(s.text()).toBe(BODY)
        const t = computeProvenance(schema, [], s.events).totals
        expect([t.typed, t.paste, t.history]).toEqual([BODY.length, 0, 0])
        s.wait(1000); s.redo() // and redo puts the outside text back as paste
        const again = computeProvenance(schema, [], s.events).totals
        expect([again.typed, again.paste, again.history]).toEqual([BODY.length - mine.length, other.length, 0])
      }
    })
    it('delete a word, then backspace across the gap, undo twice', () => {
      const s = typedBody(); s.wait(3000)
      const p = s.find('grandmother ')
      s.cut(p, p + 12); s.wait(2000)
      s.sel(p + 5); s.backspace(9); s.wait(2000)
      s.undo()
      expect(analyse(s).totals.history).toBe(0)
      s.undo()
      expect(s.text()).toBe(BODY)
      expect(analyse(s).totals.typed).toBe(BODY.length)
    })
    it('backspace inside a sentence, then delete the sentence around it, undo twice', () => {
      const s = typedBody(); const p = s.find(S2); s.wait(3000)
      s.sel(p + 30); s.backspace(20); s.wait(3000)
      s.cut(p, p + S2.length - 20); s.wait(3000)
      s.undo(); s.wait(1000); s.undo()
      expect(s.text()).toBe(BODY)
      expect(analyse(s).totals.typed).toBe(BODY.length)
    })
  })

  describe('text from the base snapshot is not relabelled by being touched', () => {
    function onBase() {
      const base = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: BODY }] }] }
      const s = new EditSim(base, { legacyHistory })
      const totals = () => computeProvenance(schema, [{ id: 'b', ts: 0, content: base }], s.events).totals
      return { s, totals }
    }
    it('cut and paste keeps it prior, not paste', () => {
      const { s, totals } = onBase()
      const p = s.find(S2)
      const text = s.cut(p, p + S2.length)
      s.sel(s.end()); s.paste(text)
      expect(totals().prior).toBe(BODY.length)
      expect(totals().paste).toBe(0)
    })
    it('delete and undo keeps it prior, and typing next to it never makes it typed', () => {
      const { s, totals } = onBase()
      const p = s.find(S2)
      s.cut(p, p + S2.length); s.wait(2000); s.undo()
      s.sel(s.end()); s.type('more')
      expect(totals().prior).toBe(BODY.length)
      expect(totals().typed).toBe(4)
    })
  })
})

/**
 * Moving a word or a short phrase (under the 15-character floor of the move
 * ring). Every such move used to come back as uncited paste or drop: a
 * writer who cut "grandmother " and pasted it two words later was shown
 * pasting outside text.
 *
 * Short moves are matched more strictly than sentence-sized ones, because a
 * short string is easy to meet by coincidence. The WHOLE pasted or dropped
 * text must equal (up to surrounding spaces) text that one edit step purely
 * removed (a cut, select + Delete, the delete half of a drag, or an undo
 * that took it out), 2+ characters, in the last two minutes, and the paste
 * removes no text (a collapsed selection, or one over paragraph breaks only);
 * each removal is claimed once; Ask AI inserts never claim one; single-key
 * Backspace / Delete removals and text typed or pasted over are not
 * candidates; and a removal whose characters an undo put back is set aside
 * until one step removes all of them again. Metadata only moves, one for
 * one, from characters that left the document, so nothing typed is ever
 * invented.
 *
 * Known residual: copy, paste, delete the original of a short phrase stays
 * paste. Copies keep the 15-character floor: pairing a short paste with the
 * one place the document holds that text was tried, and broke undo / redo
 * consistency in review fuzzing on short alphabets (an outside paste of a
 * short string met by coincidence turned typed when the writer later deleted
 * their own).
 */
import { describe, expect, it } from 'vitest'
import { EditSim, schema, BODY, S2, S4 } from './helpers/editSim'
import { computeProvenance, ProvenancePainter, type OriginType } from '../src/lib/provenance'

function analyse(s: EditSim) {
  const prov = computeProvenance(schema, [], s.events)
  const painter = new ProvenancePainter(schema, [], s.events)
  painter.seek(s.events.length - 1)
  expect(painter.spans().map((x) => [x.from, x.to, x.origin])).toEqual(prov.spans.map((x) => [x.from, x.to, x.origin]))
  expect(prov.stepsSkipped).toBe(0)
  expect(prov.finalDoc.textContent).toBe(s.text())
  const keyed = s.events.filter((e) => e.source === 'input' && e.delta > 0).length
  expect(prov.totals.typed).toBeLessThanOrEqual(keyed)
  const metas = prov.liveMetas.filter(Boolean)
  expect(new Set(metas).size).toBe(metas.length)
  return prov
}
/** Origins of the characters of occurrence `n` of `text` in the final doc. */
function originsOf(s: EditSim, text: string, n = 0): OriginType[] {
  const prov = computeProvenance(schema, [], s.events)
  const out: OriginType[] = []
  let seen = 0
  prov.finalDoc.descendants((node, p) => {
    if (!node.isText) return
    let i = -1
    while ((i = node.text!.indexOf(text, i + 1)) !== -1) {
      if (seen++ === n) for (let k = 0; k < text.length; k++) out.push(prov.liveMetas[p + i + k]?.origin ?? 'prior')
    }
  })
  return out
}
const only = (o: OriginType[]) => [...new Set(o)]

const PHRASES = ['grandmother ', ' slow brown', 'three days ']

describe.each([false, true])('moving a short phrase keeps it typed (legacy history recording: %s)', (legacyHistory) => {
  const typedBody = () => { const s = new EditSim(undefined, { legacyHistory }); s.type(BODY); s.wait(3000); return s }

  for (const phrase of PHRASES) {
    it(`cut "${phrase}" and paste it back five seconds later`, () => {
      const s = typedBody()
      const p = s.find(phrase)
      const text = s.cut(p, p + phrase.length)
      s.wait(5000); s.sel(s.end()); s.paste(text)
      const t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length, 0])
    })
    it(`drag "${phrase}" to the end`, () => {
      const s = typedBody()
      const p = s.find(phrase)
      s.dragMove(p, p + phrase.length, s.end())
      const t = analyse(s).totals
      expect([t.typed, t.drop]).toEqual([BODY.length, 0])
    })
    it(`copy "${phrase}", paste it at the end, delete the original: still paste (known residual)`, () => {
      const s = typedBody()
      const p = s.find(phrase)
      s.sel(s.end()); s.paste(phrase)
      expect(analyse(s).totals.paste).toBe(phrase.length)
      s.cut(p, p + phrase.length)
      const t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([BODY.length - phrase.length, phrase.length])
    })
  }
  it('reorder four short list items by cut and paste', () => {
    const s = new EditSim(undefined, { legacyHistory })
    const items = ['buy the milk', 'call my mother', 'fix the door', 'read chapter 2', 'write the intro', 'email the prof', 'clean my desk', 'walk the dog']
    s.type(items.join('\n'))
    for (let i = 0; i < 4; i++) {
      s.wait(3000)
      const p = s.find(items[i])
      const text = s.cut(p, p + items[i].length)
      s.wait(2000); s.sel(s.end()); s.paste(' ' + text)
    }
    const t = analyse(s).totals
    expect(t.paste).toBe(4) // the four spaces the paste added; every item is typed
  })
  it('cut, undo, redo of a short phrase keeps it typed', () => {
    const s = typedBody()
    const p = s.find('grandmother ')
    s.cut(p, p + 12); s.wait(2000); s.undo(); s.wait(1000); s.redo(); s.wait(1000); s.undo()
    const t = analyse(s).totals
    expect([t.typed, t.history]).toEqual([BODY.length, 0])
  })
})

describe.each([false, true])('a short paste cannot borrow typed text (legacy history recording: %s)', (legacyHistory) => {
  const typedBody = () => { const s = new EditSim(undefined, { legacyHistory }); s.type(BODY); s.wait(3000); return s }

  it('an outside word that was never typed stays paste', () => {
    const s = typedBody()
    s.sel(s.end()); s.paste('photosynthesis ')
    expect(analyse(s).totals.paste).toBe(15)
  })
  it('one short cut pasted twice: one copy typed, the other paste', () => {
    const s = typedBody()
    const p = s.find('grandmother ')
    const text = s.cut(p, p + 12)
    s.sel(s.end()); s.paste(text)
    s.sel(1); s.paste(text)
    const t = analyse(s).totals
    expect([t.typed, t.paste]).toEqual([BODY.length, 12])
  })
  it('cut, undo, then paste the clipboard: a duplicate, not a move', () => {
    const s = typedBody()
    const p = s.find('grandmother ')
    const text = s.cut(p, p + 12); s.wait(1000); s.undo()
    s.sel(s.end()); s.paste(text)
    const t = analyse(s).totals
    expect([t.typed, t.paste]).toEqual([BODY.length, 12])
  })
  it('a short paste of text still in the document stays paste', () => {
    const s = typedBody()
    s.sel(s.end()); s.paste('grandmother ')
    expect(only(originsOf(s, 'grandmother ', 1))).toEqual(['paste'])
  })
  it('a short paste of text still in the document stays paste when an occurrence is deleted', () => {
    const s = typedBody()
    s.sel(s.end()); s.paste('the ')
    const p = s.find('the ')
    s.cut(p, p + 4)
    expect(analyse(s).totals.paste).toBe(4)
  })
  it('a word replaced by a paste, then pasted from outside, stays paste', () => {
    const s = typedBody()
    const p = s.find('grandmother ')
    s.sel(p, p + 12); s.paste('aunt ') // the typed word is replaced, not cut
    s.wait(3000); s.sel(s.end()); s.paste('grandmother ')
    expect(only(originsOf(s, 'grandmother '))).toEqual(['paste'])
  })
  it('an Ask AI insert equal to a short cut stays Ask AI', () => {
    const s = typedBody()
    const p = s.find('grandmother ')
    s.cut(p, p + 12)
    s.sel(s.end()); s.paste('grandmother ', 'ai')
    const t = analyse(s).totals
    expect([t.typed, t.ai]).toEqual([BODY.length - 12, 12])
  })
  it('a word Backspaced key by key and then pasted stays paste', () => {
    const s = typedBody()
    const p = s.find('grandmother ')
    s.sel(p + 12); s.backspace(12)
    s.wait(2000); s.sel(s.end()); s.paste('grandmother ')
    const t = analyse(s).totals
    expect([t.typed, t.paste]).toEqual([BODY.length - 12, 12])
  })
  it('a short cut pasted more than two minutes later is paste', () => {
    const s = typedBody()
    const p = s.find('grandmother ')
    const text = s.cut(p, p + 12)
    s.wait(2 * 60_000 + 1000); s.sel(s.end()); s.paste(text)
    expect(analyse(s).totals.paste).toBe(12)
  })
  it('pasted short text that is cut and pasted back stays paste', () => {
    const s = typedBody()
    s.sel(s.end()); s.paste('photosynthesis')
    const p = s.find('photosynthesis')
    const text = s.cut(p, p + 14)
    s.wait(2000); s.sel(1); s.paste(text)
    const t = analyse(s).totals
    expect([t.typed, t.paste]).toEqual([BODY.length, 14])
  })
  it('a longer paste that merely contains a short cut is all paste', () => {
    const s = typedBody()
    const p = s.find(' slow brown')
    s.cut(p, p + 11)
    s.sel(s.end()); s.paste('A slow brown fox')
    const t = analyse(s).totals
    expect([t.typed, t.paste]).toEqual([BODY.length - 11, 16])
  })
  it('sentence-sized moves are unchanged', () => {
    const s = typedBody()
    const q = s.find(S4)
    const text = s.cut(q, q + S4.length)
    s.sel(s.find(S2)); s.paste(text)
    expect(analyse(s).totals.typed).toBe(BODY.length)
  })
})

// Review round 5 (batch 3): a restored word stays claimable; a line moved with
// its paragraph break; a move pasted in the wrong place, undone, pasted again.
const TEMPLATE = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Question 1: Explain the water cycle. Answer: ' }] }] }

describe.each([false, true])('short moves after an undo, and across paragraph breaks (legacy history recording: %s)', (legacyHistory) => {
  const typedBody = () => { const s = new EditSim(undefined, { legacyHistory }); s.type(BODY); s.wait(3000); return s }

  it('a cut word that an undo put back, then Backspaced key by key and pasted from outside, stays paste', () => {
    const s = typedBody()
    const p = s.find('grandmother ')
    s.cut(p, p + 12); s.wait(1000); s.undo(); s.wait(1000)
    expect(s.text()).toBe(BODY)
    s.sel(p + 12); s.backspace(12); s.wait(2000)
    s.sel(s.end()); s.paste('grandmother ')
    const t = analyse(s).totals
    expect([t.typed, t.paste]).toEqual([BODY.length - 12, 12])
  })
  it('a template phrase cut, put back by undo, then pasted again is a second copy: paste, not prior', () => {
    const s = new EditSim(TEMPLATE, { legacyHistory }); s.wait(1000)
    const p = s.find('water cycle')
    s.cut(p, p + 11); s.wait(1000); s.undo(); s.wait(1000)
    s.sel(s.end()); s.paste('water cycle')
    expect(s.text()).toBe('Question 1: Explain the water cycle. Answer: water cycle')
    const prov = computeProvenance(schema, [{ id: 'base', ts: 1_700_000_000_000, content: TEMPLATE }], s.events)
    expect(prov.finalDoc.textContent).toBe(s.text())
    expect([prov.totals.prior, prov.totals.paste]).toEqual([45, 11])
  })
  it('a template phrase cut and pasted elsewhere is still a move (prior)', () => {
    const s = new EditSim(TEMPLATE, { legacyHistory }); s.wait(1000)
    const p = s.find('water cycle')
    s.cut(p, p + 11); s.wait(2000)
    s.sel(s.end()); s.paste('water cycle')
    const prov = computeProvenance(schema, [{ id: 'base', ts: 1_700_000_000_000, content: TEMPLATE }], s.events)
    expect([prov.totals.prior, prov.totals.paste]).toEqual([45, 0])
  })
  for (const where of ['into a new empty paragraph', 'at the start of a paragraph'] as const) {
    it(`a short line cut with its paragraph break and pasted ${where} stays typed`, () => {
      const s = new EditSim(undefined, { legacyHistory })
      const text = 'Intro line here.\nShort note\nAnother paragraph that is longer.'
      s.type(text); s.wait(3000)
      const sl = s.cutSlice(s.find('here.') + 5, s.find('Short note') + 10)
      s.wait(2000)
      if (where === 'into a new empty paragraph') { s.sel(s.end()); s.type('\n') } else s.sel(1)
      s.pasteSlice(sl)
      expect(s.text()).toContain('Short note')
      const t = analyse(s).totals
      expect([t.typed, t.paste]).toEqual([text.replace(/\n/g, '').length, 0])
    })
  }
  it('a short cut pasted in the wrong place, undone, then pasted where it belongs stays typed', () => {
    const s = typedBody()
    const p = s.find('grandmother ')
    const text = s.cut(p, p + 12)
    s.wait(3000); s.sel(s.end()); s.paste(text); s.wait(1500); s.undo(); s.wait(1500)
    s.sel(1); s.paste(text)
    const t = analyse(s).totals
    expect([t.typed, t.paste]).toEqual([BODY.length, 0])
  })
  it('a word cut right after typing, then one undo that takes out the typing and the cut, then pasted: still a move', () => {
    // The cut of the last word, next to the cursor and within the grouping
    // delay, lands in the typing's undo group, so the undo puts the word back
    // and removes it again, with everything else, in one event.
    const s = new EditSim(undefined, { legacyHistory })
    s.type(BODY)
    const p = s.find('stairs. ')
    const text = s.cut(p, p + 8); s.undo()
    expect(s.text()).toBe('')
    s.wait(2000); s.paste(text)
    const t = analyse(s).totals
    expect([t.typed, t.paste]).toEqual([8, 0])
  })
  it('a word typed, undone, then pasted from outside reads typed, like select + Delete then paste (known, bounded)', () => {
    // An undo that removes a typed word is a pure removal like select +
    // Delete, which has always been claimable for two minutes. The pasted
    // copy takes the removed keystrokes one for one: typed never exceeds keyed.
    const s = typedBody()
    s.sel(s.end()); s.type('photosynthesis '); s.wait(3000); s.undo()
    expect(s.text()).toBe(BODY)
    s.wait(2000); s.sel(s.end()); s.paste('photosynthesis ')
    const t = analyse(s).totals
    expect([t.typed, t.paste]).toEqual([BODY.length + 15, 0])
  })
  it('a word typed, undone, redone, then Backspaced key by key and pasted from outside stays paste', () => {
    const s = typedBody()
    s.sel(s.end()); s.type('photosynthesis '); s.wait(3000); s.undo(); s.wait(1000); s.redo()
    expect(s.text()).toBe(BODY + 'photosynthesis ')
    s.wait(1000); s.sel(s.end()); s.backspace(15)
    s.wait(2000); s.sel(s.end()); s.paste('photosynthesis ')
    const t = analyse(s).totals
    expect([t.typed, t.paste]).toEqual([BODY.length, 15])
  })
})

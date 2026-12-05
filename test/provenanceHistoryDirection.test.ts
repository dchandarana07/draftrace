/**
 * Undo vs redo. The recorder logs both as source 'history'; since the
 * historyDir field it also writes the direction on the steps (read from
 * prosemirror-history's own transaction meta). Sessions recorded before that
 * have no direction, and the engine has to work it out from the documents.
 *
 * Every scenario here runs twice: with the recorded direction, and as a
 * legacy recording without it. Rule for both: an honest writer's own typing
 * never comes back as paste or residual, and no sequence makes more
 * characters typed than were keyed.
 */
import { describe, expect, it } from 'vitest'
import { EditSim, schema, BODY, S2, S3 } from './helpers/editSim'
import { computeProvenance, ProvenancePainter } from '../src/lib/provenance'

const keyedOf = (s: EditSim) => s.events.filter((e) => e.source === 'input' && e.delta > 0).length

function analyse(s: EditSim) {
  const prov = computeProvenance(schema, [], s.events)
  const painter = new ProvenancePainter(schema, [], s.events)
  painter.seek(s.events.length - 1)
  expect(painter.spans().map((x) => [x.from, x.to, x.origin])).toEqual(prov.spans.map((x) => [x.from, x.to, x.origin]))
  expect(prov.stepsSkipped).toBe(0)
  expect(prov.finalDoc.textContent).toBe(s.text())
  expect(prov.totals.typed).toBeLessThanOrEqual(keyedOf(s))
  return prov
}
const spans = (s: EditSim) => analyse(s).spans.map((x) => `${x.origin}:${x.to - x.from}`).join(',')
const totals = (s: EditSim) => {
  const t = analyse(s).totals
  return { typed: t.typed, paste: t.paste, history: t.history, ai: t.ai }
}

const QUOTE = 'Water is the driving force of all nature, said da Vinci. '

const MODES = [
  { name: 'recorded direction', legacyHistory: false },
  { name: 'legacy recording (no direction)', legacyHistory: true },
] as const

describe.each(MODES)('undo / redo direction: $name', ({ legacyHistory }) => {
  const typedBody = () => { const s = new EditSim(undefined, { legacyHistory }); s.type(BODY); return s }

  it('records (or omits) the direction on history steps', () => {
    const s = typedBody()
    s.wait(3000); s.backspace(3)
    s.wait(3000); s.undo(); s.wait(3000); s.redo()
    const hist = s.events.filter((e) => e.source === 'history')
    const dirs = hist.map((e) => (e.steps as Array<{ historyDir?: string }>)[0].historyDir)
    expect(dirs).toEqual(legacyHistory ? [undefined, undefined] : ['undo', 'redo'])
  })

  // Recheck of the first fix round: a quote was pasted, deleted, then typed
  // by hand at the same place. The redo of that typing produces a document
  // equal to one from before the cut (same text), and was taken as an undo —
  // relabelling 57 hand-typed characters as uncited paste.
  it('quote pasted, deleted, typed by hand, undo, redo: the typing stays typed', () => {
    const s = typedBody()
    const p = s.find(S3)
    s.wait(3000); s.sel(p); s.paste(QUOTE)
    s.wait(3000); s.cut(p, p + QUOTE.length)
    s.wait(3000); s.sel(p); s.type(QUOTE, 120)
    const forward = spans(s)
    expect(forward).toBe(`typed:${BODY.length + QUOTE.length}`)
    s.wait(3000); s.undo()
    expect(s.text()).toBe(BODY)
    expect(totals(s)).toMatchObject({ typed: BODY.length, paste: 0, history: 0 })
    s.wait(3000); s.redo()
    expect(spans(s)).toBe(forward)
  })

  it('own sentence pasted, deleted, typed by hand, undo, redo: the typing stays typed', () => {
    const s = typedBody()
    const p = s.find(S3)
    s.wait(3000); s.sel(p); s.paste(S2)
    s.wait(3000); s.cut(p, p + S2.length)
    s.wait(3000); s.sel(p); s.type(S2, 120)
    const forward = spans(s)
    s.wait(3000); s.undo(); s.wait(3000); s.redo()
    expect(spans(s)).toBe(forward)
    expect(totals(s)).toMatchObject({ typed: BODY.length + S2.length, paste: 0, history: 0 })
  })

  // Recheck: cut a sentence and paste it straight back (a move), type a few
  // words there, undo x3, redo x3. The second redo returns the document to an
  // older pre-edit state too, was taken as an undo, and 'Yes. ' came back as
  // residual history.
  it('cut, paste back at once, type, undo x3, redo x3: back to the forward state', () => {
    const s = typedBody()
    const p = s.find(S2)
    s.wait(3000); const t = s.cut(p, p + S2.length)
    s.wait(3000); s.sel(p); s.paste(t)
    s.wait(3000); s.sel(p); s.type('Yes. ', 120)
    const forward = spans(s)
    expect(forward).toBe(`typed:${BODY.length + 5}`)
    for (let i = 0; i < 3; i++) { s.wait(3000); s.undo() }
    expect(s.text()).toBe(BODY)
    expect(totals(s)).toMatchObject({ typed: BODY.length, paste: 0, history: 0 })
    for (let i = 0; i < 3; i++) { s.wait(3000); s.redo() }
    expect(spans(s)).toBe(forward)
  })

  it('typed word, deleted, retyped, undo / redo chains keep it typed', () => {
    const s = typedBody()
    const p = s.find(S2)
    s.wait(3000); s.sel(p); s.type('Indeed ', 120)
    s.wait(3000); s.backspace(7, 120)
    s.wait(3000); s.type('Indeed ', 120)
    const forward = spans(s)
    s.wait(3000); s.undo(); s.wait(3000); s.redo()
    expect(spans(s)).toBe(forward)
    for (let i = 0; i < 3; i++) { s.wait(3000); s.undo() }
    expect(totals(s)).toMatchObject({ typed: BODY.length, paste: 0, history: 0 })
    for (let i = 0; i < 3; i++) { s.wait(3000); s.redo() }
    expect(spans(s)).toBe(forward)
  })

  // The case direction inference was introduced for: the same text removed at
  // one place by an edit (a cut) and by an undo (of an unlinked paste).
  it('cut, paste the same text back 31 min later, undo x2 gives the typed sentence back', () => {
    const s = typedBody()
    const p = s.find(S2)
    s.wait(3000); const text = s.cut(p, p + S2.length)
    s.wait(31 * 60_000); s.sel(p); s.paste(text)
    const pasted = totals(s)
    expect(pasted).toMatchObject({ typed: BODY.length - S2.length, paste: S2.length })
    s.wait(3000); s.undo(); s.wait(3000); s.undo()
    expect(s.text()).toBe(BODY)
    expect(totals(s)).toMatchObject({ typed: BODY.length, paste: 0, history: 0 })
    s.wait(3000); s.redo(); s.wait(3000); s.redo()
    const t = totals(s)
    expect(t.typed + t.paste).toBe(BODY.length)
    expect(t.typed).toBeGreaterThanOrEqual(pasted.typed)
    // With the direction recorded there is no tie: redo puts the paste back.
    if (!legacyHistory) expect(t).toMatchObject(pasted)
  })

  it('an AI passage deleted and typed over by hand never turns its undo / redo typed', () => {
    const s = typedBody()
    const p = s.find(S3)
    s.wait(3000); s.sel(p); s.paste(QUOTE, 'ai')
    s.wait(3000); s.cut(p, p + QUOTE.length)
    s.wait(3000); s.sel(p); s.paste(QUOTE)
    for (const step of ['undo', 'redo', 'undo', 'undo', 'redo', 'redo'] as const) {
      s.wait(3000); s[step]()
      const t = totals(s)
      expect(t.typed).toBe(BODY.length) // the quote is never credited as typed
      expect(t.typed + t.paste + t.ai + t.history).toBe(s.text().length)
    }
  })
})

const stripDirection = (events: EditSim['events']) =>
  events.map((e) => (e.source === 'history' ? { ...e, steps: (e.steps as Array<Record<string, unknown>>).map(({ historyDir: _, ...st }) => st) } : e)) as EditSim['events']

describe('legacy recordings against the recorded direction', () => {
  // A legacy tie is resolved for the writer's own text. Its cost, pinned: when
  // assistant text identical to a sentence the student typed at that very
  // place is redone there, a legacy recording cannot tell that redo from
  // undoing the cut of the typed sentence, and credits the typed one. The
  // recorded direction gets it right. (Typed never exceeds keyed either way:
  // the credited characters are the student's own removed keystrokes.)
  it('cut own sentence, assistant pastes the same text there, undo, redo', () => {
    const run = (legacyHistory: boolean) => {
      const s = new EditSim(undefined, { legacyHistory }); s.type(BODY)
      const p = s.find(S2)
      s.wait(3000); s.cut(p, p + S2.length)
      s.wait(31 * 60_000); s.sel(p); s.paste(S2, 'ai') // past the move window: not a move
      s.wait(3000); s.undo(); s.wait(3000); s.redo()
      return totals(s)
    }
    expect(run(false)).toMatchObject({ typed: BODY.length - S2.length, ai: S2.length })
    expect(run(true)).toMatchObject({ typed: BODY.length, ai: 0 })
  })

  // 250 seeded runs (the same seeds as ever), checked after every op. Alone
  // the whole sweep takes about 15 s, and under a full parallel suite it once
  // ran past 200 s in a single test. Split into chunks so each is a bounded
  // piece of work with its own timeout (about 50x a chunk's time alone), and
  // a failure names its runs.
  const RUNS = 250
  const CHUNK = 25
  const chunks = Array.from({ length: RUNS / CHUNK }, (_, i) => [i * CHUNK + 1, (i + 1) * CHUNK] as const)
  it.for(chunks)('seeded same-place edits with interleaved undo / redo, runs %i-%i: legacy never credits less typing than the truth', { timeout: 90_000 }, ([first, last]) => {
    let seed = 0
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
    const ri = (n: number) => Math.floor(rnd() * n)
    const bad: string[] = []
    for (let run = first; run <= last; run++) {
      seed = run * 15485863
      const s = new EditSim(); s.type(BODY)
      const p = s.find(S2)
      const ops: string[] = []
      let undoable = 0, redoable = 0 // never undo the typing of BODY itself
      for (let op = 0; op < 14; op++) {
        s.wait(ri(3) === 0 ? 31 * 60_000 : 2000 + ri(2000))
        const here = s.state.doc.textBetween(p, Math.min(p + S2.length, s.state.doc.content.size - 1))
        const k = op === 0 ? 0 : ri(9) // start by cutting the sentence: the place is then empty
        const edit = (name: string, f: () => void) => { f(); ops.push(name); undoable++; redoable = 0 }
        if (k <= 1 && here.toLowerCase() === S2.toLowerCase()) edit('cut', () => s.cut(p, p + S2.length))
        else if (k === 2) edit('type', () => { s.sel(p); s.type(S2, 120) })
        else if (k === 3) edit('paste', () => { s.sel(p); s.paste(S2) })
        else if (k === 4) edit('PASTE', () => { s.sel(p); s.paste(S2.toUpperCase()) })
        else if (k === 5) edit('ai', () => { s.sel(p); s.paste(S2, 'ai') })
        else if (k <= 7 && undoable > 0) { s.undo(); ops.push('U'); undoable--; redoable++ }
        else if (k === 8 && redoable > 0) { s.redo(); ops.push('R'); redoable--; undoable++ }
        else continue
        const truth = computeProvenance(schema, [], s.events)
        const legacy = computeProvenance(schema, [], stripDirection(s.events))
        const where = `run ${run} [${ops.join(' ')}]`
        if (legacy.stepsSkipped || truth.stepsSkipped) bad.push(`${where}: steps skipped`)
        if (legacy.totals.typed < truth.totals.typed) bad.push(`${where}: legacy typed ${legacy.totals.typed} < truth ${truth.totals.typed}`)
        if (legacy.totals.typed > keyedOf(s) || truth.totals.typed > keyedOf(s)) bad.push(`${where}: typed > keyed`)
        for (const sp of [...legacy.spans, ...truth.spans]) {
          if (sp.origin === 'typed' && /[A-Z]{4}/.test(sp.text)) bad.push(`${where}: uppercase paste labelled typed`)
        }
      }
    }
    expect(bad.slice(0, 10)).toEqual([])
  })
})

/**
 * Random editing sessions for the batch 5 (track C2) differential tests:
 * several paragraphs, Enter splits, joins, cross-paragraph cuts and pastes,
 * drags, select-all replaces, block wraps and type changes, undo / redo; and
 * malformed events (steps that fail, fractional or huge positions, events
 * without steps).
 */
import { TextSelection, type Transaction } from '@tiptap/pm/state'
import { liftTarget } from '@tiptap/pm/transform'
import type { Slice } from '@tiptap/pm/model'
import { EditSim, schema } from './helpers/editSim'
import type { ServerEvent, Source } from '../src/lib/api'

export function lcg(seed: number) { let x = seed >>> 0; return () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 4294967296 } }
export const WORDS = 'river water stone bridge morning window garden letter under after every little people before answer always never through because around'.split(' ')

/** More seeds for a local soak: B5C2_SEEDS=2000 npx vitest run test/b5C2ParagraphMetricsDifferential.test.ts */
export const SEEDS = Number(process.env.B5C2_SEEDS ?? 120)

type Rec = (tr: Transaction, source: string, extra?: Record<string, unknown>) => void

export function session(seed: number, ops: number, base?: unknown): { events: ServerEvent[]; sources: Source[] } {
  const r = lcg(seed)
  const pick = (n: number) => Math.floor(r() * n)
  const s = new EditSim(base, { legacyHistory: seed % 2 === 0 })
  const rec = (s as unknown as { rec: Rec }).rec.bind(s)
  const words = (n: number) => Array.from({ length: n }, () => WORDS[pick(WORDS.length)]).join(' ') + ' '
  const size = () => s.state.doc.content.size - 1
  const safeSel = (a: number, b = a) => {
    try { s.state = s.state.apply(s.state.tr.setSelection(TextSelection.create(s.state.doc, a, b))) } catch { /* not a text position */ }
  }
  let clip: Slice | null = null
  s.type(words(8) + '\n' + words(6) + '\n' + words(7))
  for (let i = 0; i < ops; i++) {
    const op = pick(14)
    const a = 1 + pick(Math.max(1, size()))
    const b = Math.min(size(), a + 1 + pick(60))
    try {
      if (op === 0) { safeSel(a); s.type(words(1 + pick(4))) }
      else if (op === 1) { safeSel(a); s.type('\n') } // Enter: split a paragraph
      else if (op === 2) { safeSel(a); s.backspace(1 + pick(6)) } // can join paragraphs
      else if (op === 3) { clip = s.cutSlice(a, b) }
      else if (op === 4 && clip) { safeSel(a); s.pasteSlice(clip, pick(3) === 0 ? 'drop' : 'paste') }
      else if (op === 5) { clip = s.copySlice(a, b) }
      else if (op === 6) { s.dragMove(a, b, 1 + pick(size())) }
      else if (op === 7) {
        // Select-all replace, rarely (it leaves one paragraph); otherwise Enter.
        if (pick(8) === 0) { safeSel(1, size()); s.paste(words(5) + words(5), 'paste') } else { safeSel(a); s.type(words(2) + '\n') }
      }
      else if (op === 8) { s.undo() }
      else if (op === 9) { s.redo() }
      else if (op === 10) { safeSel(a, b); s.paste(words(3), pick(2) ? 'ai' : 'paste') }
      else if (op === 11) {
        // Wrap a paragraph in a blockquote, or lift it out again (ReplaceAroundStep).
        const $a = s.state.doc.resolve(a)
        const range = $a.blockRange()
        if (range) {
          const lift = liftTarget(range)
          s.t += 300
          if (lift != null && pick(2)) rec(s.state.tr.lift(range, lift), 'input')
          else rec(s.state.tr.wrap(range, [{ type: schema.nodes.blockquote }]), 'input')
        }
      } else if (op === 12) {
        s.t += 300
        rec(s.state.tr.setBlockType(a, b, pick(2) ? schema.nodes.heading : schema.nodes.paragraph, { level: 2 }), 'input')
      } else {
        safeSel(a); s.forwardDelete(1 + pick(4))
      }
    } catch { /* an op that does not fit this document */ }
    if (pick(10) === 0) s.wait(3_000 + pick(60_000))
  }
  const sources: Source[] = s.events
    .filter((e) => e.source === 'paste' && pick(3) === 0)
    .map((e, i) => ({ id: `src${i}`, pasteTs: e.ts + pick(80) } as unknown as Source))
  return { events: s.events, sources }
}

/** Events the recorder can deliver that do not replay cleanly. */
export function withMalformed(events: ServerEvent[], seed: number): ServerEvent[] {
  const r = lcg(seed * 7 + 3)
  const out: ServerEvent[] = []
  let id = 100_000
  for (const e of events) {
    out.push(e)
    const roll = r()
    const base = { sessionId: 's', ts: e.ts + 1, clientSeq: 0, delta: 0 }
    if (roll < 0.03) out.push({ ...base, id: id++, source: 'blur' } as unknown as ServerEvent)
    else if (roll < 0.05) out.push({ ...base, id: id++, source: 'focus', steps: [] } as unknown as ServerEvent)
    else if (roll < 0.07) out.push({ ...base, id: id++, source: 'input', delta: 1, steps: [{ stepType: 'replace', from: 99_999, to: 99_999, slice: { content: [{ type: 'text', text: 'x' }] } }] } as unknown as ServerEvent)
    else if (roll < 0.08) out.push({ ...base, id: id++, source: 'input', delta: 0, steps: [{ stepType: 'replace', from: 3.5, to: 3.5 }] } as unknown as ServerEvent)
    else if (roll < 0.09) out.push({ ...base, id: id++, source: 'input', delta: 0, steps: [{ stepType: 'nonsense', from: -4 }] } as unknown as ServerEvent)
    else if (roll < 0.10) out.push({ ...base, id: id++, source: 'paste', delta: 0, steps: [{ from: 1e300 }] } as unknown as ServerEvent)
    else if (roll < 0.11) out.push({ ...base, id: id++, source: 'input', delta: 0, steps: 'not an array' } as unknown as ServerEvent)
  }
  return out
}


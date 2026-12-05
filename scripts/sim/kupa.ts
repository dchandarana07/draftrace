/**
 * Real human keystrokes → the recorder's event format.
 *
 * KUPA-KEYS (Cambridge ALTA; CC licence, HF datasets/ALTACambridge/KUPA-KEYS)
 * logs every key event of ~1,000 adults writing a short essay in a browser
 * textarea. This converts per-participant traces extracted from that dataset
 * (the extraction script is not part of this repository) into ProseMirror events via the same replay
 * path the simulator uses, giving a REAL-HUMAN baseline measured by the
 * engine's own metrics — the yardstick for how human the bots look, and the
 * reference the scripted-typing flag must never fire on.
 *
 *   npx tsx scripts/sim/kupa.ts <traces.json> [out=scripts/sim/data/kupa-sessions.json] [max=160]
 *
 * Fidelity notes: the textarea is replayed as ONE paragraph (newlines become
 * spaces); selection-replacing inputs are applied as insert-at-position after
 * deleting the selection when the log makes that visible; anything that
 * would put the cursor outside the text is clamped. Multi-character inputs
 * (autocorrect, paste) stay as one insert event, exactly as the recorder
 * would see them.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { replayOps } from './replay'
import type { Op } from './compose'

type Raw = { id: string; native: boolean; layout: string; words: number; cefr: string; keys: Array<[number, string, string, number | null, number | null | undefined, number | null | undefined]> }
const src = process.argv[2]
const out = process.argv[3] ?? 'scripts/sim/data/kupa-sessions.json'
const max = Number(process.argv[4] ?? 160)
if (!src) { console.error('usage: kupa.ts <traces.json> [out] [max]'); process.exit(2) }

const raws = JSON.parse(readFileSync(src, 'utf8')) as Raw[]
const sessions: Array<{ id: string; native: boolean; layout: string; cefr: string; events: unknown[]; finalText: string; keyCount: number }> = []
let skipped = 0
for (const raw of raws.slice(0, max)) {
  const ops: Op[] = []
  let text = ''
  let cursor = 0
  let t0: number | null = null
  let bad = 0
  for (const [tAbs, kind, payload, pos, selS, selE] of raw.keys) {
    if (t0 === null) t0 = tAbs
    const t = 1000 + (tAbs - t0)
    // A selection present at keydown is replaced by the input / removed by the delete.
    const hasSel = typeof selS === 'number' && typeof selE === 'number' && selE > selS && selS >= 0 && selE <= text.length
    if (hasSel && (kind === 'i' || kind === 'b' || kind === 'd')) {
      ops.push({ t, op: 'delete', para: 0, from: selS!, to: selE! })
      text = text.slice(0, selS!) + text.slice(selE!)
      cursor = selS!
      if (kind !== 'i') continue
      const ins = payload.replace(/\r?\n/g, ' ')
      if (!ins) continue
      ops.push({ t: t + 1, op: 'insert', para: 0, at: cursor, text: ins })
      text = text.slice(0, cursor) + ins + text.slice(cursor)
      cursor += ins.length
      continue
    }
    if (kind === 'c' && pos !== null) { cursor = Math.max(0, Math.min(text.length, pos)); continue }
    if (kind === 'm') {
      if (payload === 'ArrowLeft') cursor = Math.max(0, cursor - 1)
      else if (payload === 'ArrowRight') cursor = Math.min(text.length, cursor + 1)
      else if (payload === 'Home') cursor = 0
      else if (payload === 'End') cursor = text.length
      continue
    }
    if (kind === 'i') {
      const ins = payload.replace(/\r?\n/g, ' ')
      if (!ins) continue
      // the log's range_start is the caret AFTER the input; before = after - len
      let at = pos !== null ? pos - ins.length : cursor
      if (at < 0 || at > text.length) { at = Math.max(0, Math.min(text.length, at)); bad++ }
      ops.push({ t, op: 'insert', para: 0, at, text: ins })
      text = text.slice(0, at) + ins + text.slice(at)
      cursor = at + ins.length
    } else if (kind === 'b') {
      let at = pos !== null ? pos : cursor
      if (at < 1 || at > text.length) { bad++; continue }
      ops.push({ t, op: 'delete', para: 0, from: at - 1, to: at })
      text = text.slice(0, at - 1) + text.slice(at)
      cursor = at - 1
    } else if (kind === 'd') {
      let at = pos !== null ? pos : cursor
      if (at < 0 || at >= text.length) { bad++; continue }
      ops.push({ t, op: 'delete', para: 0, from: at, to: at + 1 })
      text = text.slice(0, at) + text.slice(at + 1)
      cursor = at
    }
  }
  if (ops.length < 300 || bad > ops.length * 0.05) { skipped++; continue }
  const rep = replayOps(ops)
  sessions.push({ id: raw.id, native: raw.native, layout: raw.layout, cefr: raw.cefr, events: rep.events, finalText: rep.finalText, keyCount: ops.length })
}
writeFileSync(out, JSON.stringify(sessions))
console.log(`converted ${sessions.length} human sessions (skipped ${skipped}) → ${out}`)
console.log('sample final text:', JSON.stringify(sessions[0]?.finalText.slice(0, 160)))

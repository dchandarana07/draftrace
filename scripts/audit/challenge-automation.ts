/** Offline stress conditions, never production input and never real-browser validation.
 * npx tsx scripts/audit/challenge-automation.ts <kupa adapter dir> <output>
 */
import fs from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { typeWith, rng, type KeystrokeTrace, type ModelName } from '../sim/models'
import { computeTypeDetection } from '../../src/lib/typeDetection'
import { insertedText } from '../../src/lib/sessionMetrics'
import type { ServerEvent } from '../../src/lib/api'
const [dir, output, mode] = process.argv.slice(2)
if (!output) throw new Error('Expected KUPA adapter directory and output')
const result: Record<string, { sessions: number; flags: number; patternEligible: number }> = {}
function measure(key: string, events: ServerEvent[]) {
  const d = computeTypeDetection(events, { includeExperimentalPassages: mode === '--experimental-passages' }), out = result[key] ??= { sessions: 0, flags: 0, patternEligible: 0 }
  out.sessions++; out.flags += d.scripted.fired ? 1 : 0; out.patternEligible += d.automation?.eligible ? 1 : 0
}
function reTime(events: ServerEvent[], fn: (gap: number, e: ServerEvent, i: number) => number) {
  let ts = 1000
  return events.map((e, i) => { ts += fn(i ? e.ts - events[i - 1].ts : 0, e, i); return { ...e, ts: Math.round(ts) } })
}
const samples: ServerEvent[][] = []
for await (const line of createInterface({ input: fs.createReadStream(join(dir, 'kupa-task1.jsonl')) })) {
  const s = JSON.parse(line)
  if (s.split !== 'evaluation') continue
  const events = s.events.map(([ts, source, delta, text, from]: any[], id: number) => ({ id, sessionId: s.id, ts, source, delta, steps: [{ from, slice: { content: text ? [{ type: 'text', text }] : [] } }] }))
  for (const scale of [.75, 1.25]) measure(`human_transcription_speed_${scale}`, events.map((e: ServerEvent) => ({ ...e, ts: Math.round(e.ts * scale) })))
  if (samples.length < 20) samples.push(events)
}
const text = ('Careful writers consider several different explanations before reaching a conclusion. A useful review examines recorded evidence and asks whether another explanation could account for the pattern. Human typing includes both fluent passages and interruptions, while automated tools can deliberately introduce pauses and corrections. ').repeat(9)
function fromTrace(trace: KeystrokeTrace): ServerEvent[] {
  let pos = 1
  return trace.keys.map((k, id) => { const deleting = k.kind === 'backspace', from = deleting ? --pos : pos++
    return { id, sessionId: 'offline', ts: Math.round(k.t), source: 'input', delta: deleting ? -1 : 1, steps: [{ from, slice: { content: deleting ? [] : [{ type: 'text', text: k.ch }] } }] }
  })
}
for (let seed = 0; seed < 20; seed++) {
  for (const model of ['robotic', 'profile:human', 'profile:expert', 'profile:nervous', 'profile:casual', 'markov', 'personality'] as ModelName[]) {
    const events = fromTrace(typeWith(model, text, rng(55000 + seed), { wpm: 40 + seed * 3 }))
    measure(`offline_${model}`, events)
    if (model === 'markov') {
      measure('markov_reduced_space_penalty', reTime(events, (g, e) => (Array.isArray(e.steps) ? e.steps : []).map(insertedText).join('') === ' ' ? Math.max(25, g * .4) : g))
      measure('markov_extra_thinking_pauses', reTime(events, (g, _, i) => g + (i > 0 && i % 100 === 0 ? 3500 : 0)))
      const human = samples[seed], random = rng(seed + 991)
      const gaps = human.slice(1).map((e, i) => e.ts - human[i].ts).filter(g => g >= 25 && g < 1000)
      measure('markov_human_marginal_resampling', reTime(events, () => gaps[Math.floor(random() * gaps.length)]))
    }
  }
  // Replaying an observed human edit stream is observationally identical here.
  measure('human_trace_replay', samples[seed])
}
fs.writeFileSync(output, JSON.stringify({ mode: mode === '--experimental-passages' ? 'experimental_passages_enabled' : 'shipped_default', generatedAt: new Date().toISOString(), result, limitations: ['All bot challenges here are offline timestamp/step fixtures, not live Chrome runs.', 'Speed transforms reuse held-out people; not additional independent participants.', 'Replay and resampling are intentional evasion controls. Generator names are ground truth, never detector features.'] }, null, 2) + '\n')
console.log(JSON.stringify(result, null, 2))

/** Paired mixed-session stress. Uses local human reference timing, not new people.
 * npx tsx scripts/audit/mixed-automation.ts <KUPA adapter dir> <baseline typeDetection.ts> <output>
 */
import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'
import { computeTypeDetection } from '../../src/lib/typeDetection'
import { typeWith, rng, type KeystrokeTrace } from '../sim/models'
import type { ServerEvent } from '../../src/lib/api'
const [dir, baselinePath, output] = process.argv.slice(2)
if (!output) throw new Error('Expected adapter directory, baseline detector module, output')
const { computeTypeDetection: baseline } = await import(pathToFileURL(resolve(baselinePath)).href)
const samples: ServerEvent[][] = []
for await (const line of createInterface({ input: fs.createReadStream(join(dir, 'kupa-task1.jsonl')) })) {
  const s = JSON.parse(line)
  if (s.split !== 'evaluation') continue
  samples.push(s.events.map(([ts, source, delta, text, from]: any[], id: number) => ({ id, sessionId: 'reference', ts, source, delta, steps: [{ from, slice: { content: text ? [{ type: 'text', text }] : [] } }] })))
  if (samples.length === 20) break
}
if (samples.length !== 20) throw new Error('Expected twenty reference participants')
const text = ('Careful writers consider several different explanations before reaching a conclusion. A useful review examines recorded evidence and asks whether another explanation could account for the pattern. Human typing includes both fluent passages and interruptions, while automated tools can deliberately introduce pauses and corrections. ').repeat(8)
function fromTrace(trace: KeystrokeTrace): ServerEvent[] {
  let pos = 1
  return trace.keys.map((k, id) => {
    const deleting = k.kind === 'backspace', from = deleting ? --pos : pos++
    return { id, sessionId: 'generated', ts: Math.round(k.t), source: 'input', delta: deleting ? -1 : 1, steps: [{ from, slice: { content: deleting ? [] : [{ type: 'text', text: k.ch }] } }] }
  })
}
function combine(blocks: ServerEvent[][]): ServerEvent[] {
  let ts = 1000, offset = 0
  const out: ServerEvent[] = []
  for (const block of blocks) {
    out.push({ id: out.length, sessionId: 'mixed', ts: ts += 100, source: 'blur', delta: 0, steps: [] })
    let maxPosition = offset
    for (let i = 0; i < block.length; i++) {
      const e = block[i]
      ts += i ? e.ts - block[i - 1].ts : 100
      const steps = (Array.isArray(e.steps) ? e.steps : []).map(s => {
        const from = typeof s.from === 'number' ? s.from + offset : undefined
        if (from != null) maxPosition = Math.max(maxPosition, from + Math.max(0, e.delta))
        return { ...s, ...(from == null ? {} : { from }), ...(typeof s.to === 'number' ? { to: s.to + offset } : {}) }
      })
      out.push({ ...e, id: out.length, sessionId: 'mixed', ts, steps })
    }
    offset = maxPosition + 1
  }
  return out
}
const result: Record<string, { runs: number; baselineFlags: number; candidateFlags: number; localized: number }> = {}
function measure(name: string, events: ServerEvent[]) {
  const r = result[name] ??= { runs: 0, baselineFlags: 0, candidateFlags: 0, localized: 0 }
  const old = baseline(events), candidate = computeTypeDetection(events, { includeExperimentalPassages: true })
  r.runs++; r.baselineFlags += +old.scripted.fired; r.candidateFlags += +candidate.scripted.fired
  r.localized += +(candidate.automation?.patterns.some(p => p.scope === 'passage') ?? false)
}
for (let seed = 0; seed < 20; seed++) {
  const human = samples[seed]
  measure('repeated_human_control', combine([human, human, human, human]))
  for (const model of ['personality', 'markov'] as const) {
    const bot = fromTrace(typeWith(model, text, rng(82000 + seed), { wpm: 45 + seed * 2 }))
    measure(`${model}_beginning`, combine([bot, human, human, human]))
    measure(`${model}_middle`, combine([human, bot, human, human]))
    measure(`${model}_end`, combine([human, human, human, bot]))
  }
}
const hash = (path: string) => createHash('sha256').update(fs.readFileSync(path)).digest('hex')
fs.writeFileSync(output, JSON.stringify({ mode: 'research_only_experimental_passages', generatedAt: new Date().toISOString(), result,
  baselineSourceHash: hash(baselinePath), inputHash: hash(join(dir, 'kupa-task1.jsonl')),
  candidateSourceHashes: Object.fromEntries(['src/lib/typingCadence.ts', 'src/lib/typeDetection.ts', 'src/lib/automationPatterns.ts', 'scripts/audit/mixed-automation.ts'].map(path => [path, hash(path)])),
  limitations: ['Twenty previously evaluated human reference participants reused across conditions; not independent new human observations.', 'Offline concatenated and position-rebased transactions; not browser recordings or newly verified same-editor humans.', 'One supplied synthetic text and two known generators; this does not measure unseen-family generalization.', 'Blocks preserve source timing and editing boundaries, separated by explicit attention boundaries.'] }, null, 2) + '\n')
console.log(JSON.stringify(result, null, 2))

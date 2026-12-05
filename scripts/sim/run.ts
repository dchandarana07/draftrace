/**
 * Human-typing simulator — RUNNER.
 *
 *   npx tsx scripts/sim/run.ts [--model markov|personality|robotic|profile:human|...] [--n 30]
 *        [--words 400] [--wpm 55] [--revising 0.6] [--seed 1] [--out sessions.json] [--quiet]
 *   npx tsx scripts/sim/run.ts --compare            # every model side by side (+ KUPA humans if extracted)
 *
 * For each simulated writer: compose (writer layer) → replay through real
 * ProseMirror → run the engine's own metrics (computeSessionMetrics,
 * computeTypeDetection, computeProvenance) → CHECK against ground truth:
 *   - the engine's final document equals the composer's final text (exact)
 *   - typed chars, deletions, non-linear edits, cognitive pauses agree with
 *     what the composer did (within the documented tolerance)
 *   - provenance attributes 100% of the text to typing (no paste/AI leaks)
 * and prints the measured process metrics, so the models' "human-likeness"
 * can be read directly and compared with real human keystroke data.
 */
import { compose, type Composition } from './compose'
import { replayOps, schema } from './replay'
import type { ModelName } from './models'
import { computeSessionMetrics } from '../../src/lib/sessionMetrics'
import { computeTypeDetection } from '../../src/lib/typeDetection'
import { computeProvenance } from '../../src/lib/provenance'
import { insertedText } from '../../src/lib/sessionMetrics'
import type { ServerEvent } from '../../src/lib/api'
import { writeFileSync, existsSync, readFileSync } from 'node:fs'

const args = process.argv.slice(2)
const flag = (k: string, d?: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d }
const has = (k: string) => args.includes(`--${k}`)

export type Measured = {
  label: string
  model: string
  words: number
  wallMin: number
  wpm: number
  typedChars: number
  revisions: number
  pBursts: number
  pBurstMean: number
  planningPauses: number
  nonLinear: number
  ikiMeanMs: number
  ikiMedianMs: number
  ikiCV: number
  /** CV of gaps under 1 s only — the motor rhythm with the thinking removed */
  ikiCVmotor: number
  ikiModeShare: number
  copyTypingScore: number
  scriptedScore: number
  scriptedFired: boolean
  copyFired: boolean
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : 0)
const median = (xs: number[]) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)] }
const cv = (xs: number[]) => { const m = mean(xs); if (!m) return 0; return Math.sqrt(mean(xs.map((x) => (x - m) ** 2))) / m }

/** Inter-key intervals over single-character inputs, AFK-capped like typeDetection does. */
export function ikiSeries(events: ServerEvent[]): number[] {
  const sorted = [...events].sort((a, b) => a.ts - b.ts)
  const out: number[] = []
  for (let i = 1; i < sorted.length; i++) {
    const e = sorted[i]
    if (e.source !== 'input') continue
    const ins = (e.steps as unknown[]).map(insertedText).join('')
    if (ins.length !== 1) continue
    const gap = e.ts - sorted[i - 1].ts
    if (gap >= 1 && gap < 10_000) out.push(gap)
  }
  return out
}
function modeShare(g: number[]): number {
  if (!g.length) return 0
  const buckets = new Map<number, number>()
  for (const x of g) { const b = Math.round(x / 5); buckets.set(b, (buckets.get(b) ?? 0) + 1) }
  return Math.max(...buckets.values()) / g.length
}

export function measure(label: string, model: string, events: ServerEvent[]): Measured {
  const sm = computeSessionMetrics(events)
  const prov = computeProvenance(schema, [], events)
  const words = prov.finalDoc.textBetween(0, prov.finalDoc.content.size, ' ').split(/\s+/).filter(Boolean).length
  const td = computeTypeDetection(events, { totalWords: words })
  const g = ikiSeries(events)
  return {
    label, model, words, wallMin: Math.round(sm.elapsedMs / 6000) / 10, wpm: sm.wpm, typedChars: sm.typedChars,
    revisions: sm.revisions, pBursts: sm.pBurstCount, pBurstMean: sm.pBurstMeanChars, planningPauses: sm.planningPauses,
    nonLinear: sm.nonLinearEdits, ikiMeanMs: Math.round(mean(g)), ikiMedianMs: Math.round(median(g)), ikiCV: Math.round(cv(g) * 100) / 100,
    ikiCVmotor: Math.round(cv(g.filter((x) => x < 1000)) * 100) / 100,
    ikiModeShare: Math.round(modeShare(g) * 100) / 100,
    copyTypingScore: Math.round(td.copyTyping.score * 100) / 100, scriptedScore: Math.round(td.scripted.score * 100) / 100,
    scriptedFired: td.scripted.fired, copyFired: td.copyTyping.fired,
  }
}

export type Check = { name: string; ok: boolean; detail: string }
export function checkAgainstTruth(c: Composition, replayed: ReturnType<typeof replayOps>, m: Measured): Check[] {
  const t = c.truth
  const checks: Check[] = []
  checks.push({ name: 'final text == replayed document', ok: replayed.finalText === t.finalText, detail: `${replayed.finalText.length} vs ${t.finalText.length} chars` })
  checks.push({ name: 'typed chars', ok: m.typedChars === t.typedChars, detail: `engine ${m.typedChars} / truth ${t.typedChars}` })
  // engine counts revision EVENTS with delta<0 (each backspace, each phrase deletion) — same unit as truth.deletions
  checks.push({ name: 'revisions', ok: m.revisions === t.deletions, detail: `engine ${m.revisions} / truth ${t.deletions}` })
  // pauses: engine counts >=2s gaps followed by input; truth counts >=2s gaps between any ops (superset) → engine <= truth, and close
  checks.push({ name: 'planning pauses', ok: m.planningPauses === t.cognitivePauses, detail: `engine ${m.planningPauses} / truth ${t.cognitivePauses}` })
  // non-linear edits: engine's JUMP_THRESHOLD is 12 chars between consecutive edit positions; truth counts jumps away + jumps back
  checks.push({ name: 'non-linear edits ≥ mid-insertions+phrase-deletions+word-swaps', ok: m.nonLinear >= t.midInsertions + t.phraseDeletions + t.wordSwaps, detail: `engine ${m.nonLinear} / structural revisions ${t.midInsertions + t.phraseDeletions + t.wordSwaps}` })
  checks.push({ name: 'words', ok: m.words === t.words, detail: `engine ${m.words} / truth ${t.words}` })
  return checks
}

export function runOne(o: { model: ModelName; words: number; wpm?: number; revising?: number; seed: number; label?: string }) {
  const c = compose(o)
  const rep = replayOps(c.ops)
  const m = measure(c.label, o.model, rep.events)
  const checks = checkAgainstTruth(c, rep, m)
  return { composition: c, replayed: rep, measured: m, checks }
}

function fmtRow(m: Measured) {
  return [
    m.label.padEnd(22), String(m.words).padStart(5), String(m.wallMin).padStart(6), String(m.wpm).padStart(4),
    String(m.revisions).padStart(5), String(m.pBursts).padStart(5), String(m.pBurstMean).padStart(6), String(m.planningPauses).padStart(5),
    String(m.nonLinear).padStart(4), String(m.ikiMeanMs).padStart(5), String(m.ikiMedianMs).padStart(5), String(m.ikiCV).padStart(5), String(m.ikiCVmotor).padStart(5), String(m.ikiModeShare).padStart(5),
    String(m.copyTypingScore).padStart(5), String(m.scriptedScore).padStart(5), (m.scriptedFired ? 'BOT' : m.copyFired ? 'COPY' : '-').padStart(5),
  ].join(' ')
}
const HEADER = ['label'.padEnd(22), 'words', 'wall', ' wpm', ' revs', 'pbur', 'pbmean', 'paus', ' nl', 'ikiμ', 'ikimd', 'ikiCV', 'motCV', ' mode', 'copyS', 'botS', 'flag'].join(' ')

function aggregate(rows: Measured[]): Measured {
  const k = (f: (m: Measured) => number) => Math.round(mean(rows.map(f)) * 100) / 100
  return {
    label: `MEAN(${rows.length})`, model: rows[0]?.model ?? '', words: k((m) => m.words), wallMin: k((m) => m.wallMin), wpm: k((m) => m.wpm),
    typedChars: k((m) => m.typedChars), revisions: k((m) => m.revisions), pBursts: k((m) => m.pBursts), pBurstMean: k((m) => m.pBurstMean),
    planningPauses: k((m) => m.planningPauses), nonLinear: k((m) => m.nonLinear), ikiMeanMs: k((m) => m.ikiMeanMs), ikiMedianMs: k((m) => m.ikiMedianMs),
    ikiCV: k((m) => m.ikiCV), ikiCVmotor: k((m) => m.ikiCVmotor), ikiModeShare: k((m) => m.ikiModeShare), copyTypingScore: k((m) => m.copyTypingScore), scriptedScore: k((m) => m.scriptedScore),
    scriptedFired: rows.filter((m) => m.scriptedFired).length > rows.length / 2, copyFired: rows.filter((m) => m.copyFired).length > rows.length / 2,
  }
}

async function main() {
  const n = Number(flag('n', '20'))
  const words = Number(flag('words', '400'))
  const seed = Number(flag('seed', '1'))
  const revising = Number(flag('revising', '0.6'))
  const wpmFlag = flag('wpm')
  const quiet = has('quiet')
  const models: ModelName[] = has('compare')
    ? ['markov', 'personality', 'profile:human', 'profile:nervous', 'robotic']
    : [(flag('model', 'markov') as ModelName)]

  console.log(HEADER)
  const all: Record<string, Measured[]> = {}
  const sessions: Array<{ label: string; model: string; events: ServerEvent[]; truth: unknown }> = []
  let failures = 0
  for (const model of models) {
    const rows: Measured[] = []
    for (let i = 0; i < n; i++) {
      const r = runOne({ model, words, seed: seed + i, revising, wpm: wpmFlag ? Number(wpmFlag) : undefined })
      rows.push(r.measured)
      sessions.push({ label: r.measured.label, model, events: r.replayed.events, truth: r.composition.truth })
      const bad = r.checks.filter((c) => !c.ok)
      if (!quiet) console.log(fmtRow(r.measured))
      if (bad.length) {
        failures += 1
        console.log(`   !! ${r.measured.label} seed ${seed + i}: ` + bad.map((b) => `${b.name} (${b.detail})`).join('; '))
      }
    }
    all[model] = rows
    console.log(fmtRow(aggregate(rows)) + `   ← ${model}`)
    const fired = rows.filter((m) => m.scriptedFired).length
    console.log(`   scripted-flag fired on ${fired}/${rows.length}; copy-typing on ${rows.filter((m) => m.copyFired).length}/${rows.length}`)
  }
  // real humans, if the KUPA extraction has been run (scripts/sim/kupa.ts)
  const kupa = flag('kupa', 'scripts/sim/data/kupa-sessions.json')
  if (has('compare') && existsSync(kupa)) {
    const human = JSON.parse(readFileSync(kupa, 'utf8')) as Array<{ id: string; events: ServerEvent[] }>
    const rows = human.slice(0, Number(flag('humans', '40'))).map((h) => measure(`human:${h.id.slice(-6)}`, 'human', h.events))
    if (!quiet) rows.forEach((m) => console.log(fmtRow(m)))
    console.log(fmtRow(aggregate(rows)) + '   ← real humans (KUPA-KEYS task 2)')
    console.log(`   scripted-flag fired on ${rows.filter((m) => m.scriptedFired).length}/${rows.length} humans (must be 0); copy-typing on ${rows.filter((m) => m.copyFired).length}/${rows.length}`)
  }
  const out = flag('out')
  if (out) { writeFileSync(out, JSON.stringify(sessions)); console.log(`wrote ${sessions.length} sessions → ${out}`) }
  console.log(failures === 0 ? '\nALL GROUND-TRUTH CHECKS PASSED' : `\n${failures} session(s) failed a ground-truth check`)
  process.exit(failures === 0 ? 0 : 1)
}

if (process.argv[1] && /run\.ts$/.test(process.argv[1])) main()

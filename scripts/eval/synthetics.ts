/**
 * Synthetic cohorts for scripts/eval/detectors.ts. Each generator mirrors a
 * fixture in the test suite (named beside it) so the evaluation and the tests
 * measure the same streams, plus the parameter grids the fixtures sample one
 * point of. All generators are seeded and deterministic.
 */
import { EditSim, S1, S2, S3, S4 } from '../../test/helpers/editSim'
import type { ServerEvent } from '../../src/lib/api'
import { typeWith, rng as simRng, type KeystrokeTrace, type ModelName } from '../sim/models'

export type Synthetic = { cohort: string; role: 'copy' | 'honest' | 'script'; events: ServerEvent[]; totalWords?: number; label?: string }

const SENTS = [S1, S2, S3, S4]
function lcg(seed: number) { let x = seed; return () => { x = (x * 1664525 + 1013904223) % 4294967296; return x / 4294967296 } }
function hand(seed: number) {
  const r = lcg(seed)
  const gauss = () => Math.sqrt(-2 * Math.log(r() + 1e-9)) * Math.cos(2 * Math.PI * r())
  return { r, gauss, gap: () => Math.max(40, Math.round(170 * Math.exp(0.6 * gauss()))) }
}

/** test/typeDetectionFairness.test.ts `write()`: 28 sentences by a human-jittered hand. */
function write(opts: { seed: number; pause: (r: () => number) => number; typoEvery?: number; pauseEvery?: number; after?: (s: EditSim, k: number) => void }) {
  const h = hand(opts.seed)
  const s = new EditSim()
  let n = 0
  for (let k = 0; k < 28; k++) {
    if (k % (opts.pauseEvery ?? 1) === 0) s.wait(opts.pause(h.r))
    for (const ch of SENTS[k % 4]) {
      s.type(ch, h.gap())
      if (opts.typoEvery && ++n % opts.typoEvery === 0) { s.type('x', h.gap()); s.backspace(1, 220) }
    }
    opts.after?.(s, k)
  }
  return s.events
}

const key = (ts: number, text: string): ServerEvent =>
  ({ ts, source: 'input', delta: text.length, steps: [{ slice: { content: [{ type: 'text', text }] } }] }) as unknown as ServerEvent
const del = (ts: number): ServerEvent => ({ ts, source: 'input', delta: -1, steps: [] }) as unknown as ServerEvent

/** test/typeDetectionFairness.test.ts `fewPauses()`: 3,000 characters, ~2.8 deletions per 100, ten 2.5 s pauses. */
function fewPauses(where: 'withinWord' | 'beforeWord') {
  const h = hand(21)
  const ev: ServerEvent[] = []
  let ts = 1000
  for (let w = 0; w < 500; w++) {
    for (let i = 0; i < 5; i++) {
      if (where === 'withinWord' && w % 50 === 25 && i === 3) ts += 2500
      ts += h.gap()
      ev.push(key(ts, 'a'))
    }
    if (w % 6 === 0) { ts += 200; ev.push(del(ts)) }
    ts += h.gap()
    if (where === 'beforeWord' && w % 50 === 25) { ev.push(key(ts, ' ')); ts += 2500; continue }
    ev.push(key(ts, ' '))
  }
  return ev
}

/** test/typeDetection.test.ts mulberry32 + `human()` (T6): natural typing, planning pauses, deletions. */
function mulberry(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function t6Human(words: number, seed: number, wpm: number): ServerEvent[] {
  const r = mulberry(seed)
  const base = 60_000 / (wpm * 5)
  let ts = 1000
  const ev: ServerEvent[] = []
  for (let w = 0; w < words; w++) {
    if (w > 0 && w % 7 === 0) ts += 1500 + r() * 1200
    const len = 4 + Math.floor(r() * 5)
    for (let i = 0; i < len; i++) {
      ts += Math.max(25, base * Math.exp((r() * 2 - 1) * 0.9))
      ev.push(key(ts, 'a'))
      if (r() < 0.07) { ts += base; ev.push(del(ts)) }
    }
    ts += base
    ev.push(key(ts, ' '))
  }
  return ev
}

/** Steady one-key-at-a-time input (dwell / switch / eye-gaze keyboards), as
 *  `dwell()` in test/typeDetectionFairness.test.ts but over a grid of speeds
 *  and spreads. With `waitMs` 0 the writer never pauses between sentences. */
export function dwellStream(meanMs: number, spread: number, seed: number, waitMs = 6000): ServerEvent[] {
  const h = hand(seed)
  const s = new EditSim()
  for (let k = 0; k < 8; k++) { s.wait(waitMs); for (const ch of SENTS[k % 4]) s.type(ch, Math.max(60, Math.round(meanMs * (1 + spread * h.gauss())))) }
  return s.events
}

/** Slow, uneven one-key-at-a-time input whose space key takes a steady,
 *  longer time to reach than letters (switch scanning with space at a fixed
 *  far scan position, a one-finger tablet typist). `dwellStream` gives the
 *  space key letter timing, so it cannot show the space-delay pattern; this
 *  one can. Letters `letterMs` ± `letterSpread`, spaces `spaceFactor` x
 *  `letterMs` ± `spaceSpread`, a 6 s pause before each sentence. */
export function slowSpaceDwellStream(letterMs: number, letterSpread: number, spaceFactor: number, spaceSpread: number, seed: number, waitMs = 6000): ServerEvent[] {
  const h = hand(seed)
  const s = new EditSim()
  const spaceMs = letterMs * spaceFactor
  for (let k = 0; k < 8; k++) {
    s.wait(waitMs)
    for (const ch of SENTS[k % 4]) s.type(ch, ch === ' ' ? Math.max(60, Math.round(spaceMs * (1 + spaceSpread * h.gauss()))) : Math.max(60, Math.round(letterMs * (1 + letterSpread * h.gauss()))))
  }
  return s.events
}

/** test/typeDetectionFairness.test.ts `randomDelayBot()`: uniform random delay per key, writer-like sentence pauses. */
export function randomDelayBot(seed: number, lo: number, hi: number): ServerEvent[] {
  const r = lcg(seed * 7919)
  const s = new EditSim()
  for (let k = 0; k < 24; k++) {
    s.wait(2000 + Math.round(r() * 6000))
    for (const ch of SENTS[k % 4]) s.type(ch, Math.round(lo + r() * (hi - lo)))
    if (k % 3 === 1) { s.type('x', Math.round(lo + r() * (hi - lo))); s.backspace(1, Math.round(lo + r() * (hi - lo))) }
  }
  return s.events
}

/** scripts/audit/challenge-automation.ts offline humanizer fixtures. */
const CHALLENGE_TEXT = ('Careful writers consider several different explanations before reaching a conclusion. A useful review examines recorded evidence and asks whether another explanation could account for the pattern. Human typing includes both fluent passages and interruptions, while automated tools can deliberately introduce pauses and corrections. ').repeat(9)
export function fromTrace(trace: KeystrokeTrace): ServerEvent[] {
  let pos = 1
  return trace.keys.map((k, id) => {
    const deleting = k.kind === 'backspace', from = deleting ? --pos : pos++
    return { id, sessionId: 'offline', ts: Math.round(k.t), source: 'input', delta: deleting ? -1 : 1, steps: [{ from, slice: { content: deleting ? [] : [{ type: 'text', text: k.ch }] } }] } as unknown as ServerEvent
  })
}
export function offlineModel(model: ModelName, seed: number): ServerEvent[] {
  return fromTrace(typeWith(model, CHALLENGE_TEXT, simRng(55000 + seed), { wpm: 40 + seed * 3 }))
}

export const DWELL_MEANS = [300, 500, 700, 900]
export const DWELL_SPREADS = [0.05, 0.1, 0.15, 0.2, 0.25, 0.3]
export const DWELL_SEEDS = Array.from({ length: 10 }, (_, i) => 31 + i)
// Slow-space grid. The pattern check drops gaps over 1 s, so at 400 ms x 2.5
// about half the space intervals fall out of its sample; slower letters with
// this space factor would show no fires by construction, not by protection.
export const SLOW_SPACE_LETTER_MEANS = [260, 300, 350, 400]
export const SLOW_SPACE_LETTER_SPREAD = 0.35
export const SLOW_SPACE_FACTORS = [2.3, 2.5]
export const SLOW_SPACE_SPREADS = [0.15, 0.25]
export const SLOW_SPACE_COHORT = 'slow uneven input, steady slower space key'
export const RANDOM_DELAY_BOTS: Array<[number, number]> = [[80, 200], [100, 300], [150, 350], [200, 400], [350, 850]]
export const OFFLINE_MODELS: ModelName[] = ['robotic', 'profile:human', 'profile:expert', 'profile:nervous', 'profile:casual', 'markov', 'personality']

export function* synthetics(): Generator<Synthetic> {
  // Flag A fixtures (test/typeDetectionFairness.test.ts)
  yield { cohort: 'fixture: planner, 12-25 s before each sentence', role: 'honest', events: write({ seed: 7, pause: (r) => 12_000 + Math.round(r() * 13_000), typoEvery: 150 }), totalWords: 525 }
  yield { cohort: 'fixture: accurate typist, 3-8 s between sentences', role: 'honest', events: write({ seed: 8, pause: (r) => 3000 + Math.round(r() * 5000), typoEvery: 150 }), totalWords: 525 }
  yield {
    cohort: 'fixture: reviser by selection', role: 'honest', totalWords: 525,
    events: write({ seed: 9, pause: () => 0, after: (s, k) => { if (k % 3 === 0) { s.type('and then some extra words here ', 170); s.wait(1500); const e = s.state.selection.from; s.cut(e - 31, e) } } }),
  }
  yield { cohort: 'fixture: L2 writer, mid-word pauses, few deletions', role: 'honest', events: fewPauses('withinWord'), totalWords: 500 }
  yield { cohort: 'fixture: transcription, no pauses or fixes', role: 'copy', events: write({ seed: 10, pause: () => 0 }), totalWords: 525 }
  yield { cohort: 'fixture: transcription, 4 typo fixes per 100', role: 'copy', events: write({ seed: 11, pause: () => 0, typoEvery: 25 }), totalWords: 525 }
  yield { cohort: 'fixture: transcription, occasional glance', role: 'copy', events: write({ seed: 12, pause: () => 4000, pauseEvery: 3, typoEvery: 60 }), totalWords: 525 }
  yield { cohort: 'fixture: transcription, few pauses between words', role: 'copy', events: fewPauses('beforeWord'), totalWords: 500 }
  // T6 synthetic humans (test/typeDetection.test.ts), 60-129 wpm
  for (let i = 0; i < 200; i++) yield { cohort: 'T6 synthetic humans (60-129 wpm)', role: 'honest', events: t6Human(350 + (i % 100), 1000 + i, 60 + (i % 70)) }
  // Steady assistive-speed input grid, with and without sentence pauses
  for (const waitMs of [6000, 0]) for (const mean of DWELL_MEANS) for (const spread of DWELL_SPREADS) for (const seed of DWELL_SEEDS) {
    yield { cohort: `dwell input, ${waitMs ? '6 s pause before each sentence' : 'no sentence pauses'}`, label: `${mean} ms ±${Math.round(spread * 100)}%`, role: 'honest', events: dwellStream(mean, spread, seed, waitMs), totalWords: 150 }
  }
  // Slow uneven input with a steady, slower space key (space-delay exposure)
  for (const mean of SLOW_SPACE_LETTER_MEANS) for (const factor of SLOW_SPACE_FACTORS) for (const spaceSpread of SLOW_SPACE_SPREADS) for (const seed of DWELL_SEEDS) {
    yield { cohort: SLOW_SPACE_COHORT, label: `${mean} ms|space ${factor}x ±${Math.round(spaceSpread * 100)}%`, role: 'honest', events: slowSpaceDwellStream(mean, SLOW_SPACE_LETTER_SPREAD, factor, spaceSpread, seed), totalWords: 150 }
  }
  // Random-delay bots
  for (const [lo, hi] of RANDOM_DELAY_BOTS) for (let seed = 1; seed <= 20; seed++) {
    yield { cohort: `random-delay bot U(${lo},${hi}) ms`, role: 'script', events: randomDelayBot(seed, lo, hi), totalWords: 450 }
  }
  // Offline humanizer models (scripts/audit/challenge-automation.ts seeds and text)
  for (let seed = 0; seed < 20; seed++) for (const model of OFFLINE_MODELS) {
    yield { cohort: `offline ${model}`, role: 'script', events: offlineModel(model, seed) }
  }
}

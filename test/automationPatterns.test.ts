import { describe, it, expect } from 'vitest'
import { AUTOMATION_PATTERN_LIMITS, computeAutomationPatterns } from '../src/lib/automationPatterns'
import { computeTypeDetection } from '../src/lib/typeDetection'
import { rng, typeWith, type KeystrokeTrace } from '../scripts/sim/models'
import type { ServerEvent } from '../src/lib/api'
import { deriveVerdict } from '../src/lib/verdict'

const text = ('Careful writers consider several different explanations before reaching a conclusion. A useful review examines recorded evidence and asks whether another explanation could account for the pattern. Human typing includes both fluent passages and interruptions, while automated tools can deliberately introduce pauses and corrections. ').repeat(9)
function events(trace: KeystrokeTrace): ServerEvent[] {
  let pos = 1
  return trace.keys.map((k, id) => {
    const deleting = k.kind === 'backspace', from = deleting ? --pos : pos++
    return { id, sessionId: 'fixture', ts: Math.round(k.t), source: 'input', delta: deleting ? -1 : 1,
      steps: [{ from, to: deleting ? from + 1 : from, slice: { content: deleting ? [] : [{ type: 'text', text: k.ch }] } }] }
  })
}
const personality = events(typeWith('personality', text, rng(901), { wpm: 65 }))
const markov = events(typeWith('markov', text, rng(902), { wpm: 65 }))

describe('humanized automation pattern evidence', () => {
  it('flags word-local regularity in a personality script that makes corrections', () => {
    expect(personality.some(e => e.delta < 0)).toBe(true)
    const result = computeTypeDetection(personality, { totalWords: 400 })
    expect(result.scripted.fired).toBe(true)
    expect(result.automation?.patterns.some(p => p.kind === 'uniform_word_rhythm')).toBe(true)
  })
  it('detects a sustained space-delay pattern despite varied letter timings and backspaces', () => {
    const d = computeAutomationPatterns(markov)
    expect(d.patterns.some(p => p.kind === 'repeated_space_delay')).toBe(true)
    expect(d.features.withinWordCV).toBeGreaterThan(.25)
  })
  it('does not change attribution classification when an automation advisory fires', () => {
    const report = { totalWords: 400, categories: [{ key: 'external_unattributed', pct: 0 }] } as any
    const base = deriveVerdict(report), flagged = deriveVerdict(report, computeTypeDetection(markov, { totalWords: 400 }))
    expect(flagged.verdict).toBe(base.verdict)
    expect(flagged.typeAdvisory?.scripted).toBeDefined()
  })
  it('changing average speed within keyboard speed does not remove the personality pattern', () => {
    // median interval 226 ms at x1; x0.6 -> 135 ms, x1.1 -> 248 ms
    for (const scale of [.6, .8, 1.1]) expect(computeAutomationPatterns(personality.map(e => ({ ...e, ts: Math.round(e.ts * scale) }))).patterns.some(p => p.kind === 'uniform_word_rhythm')).toBe(true)
  })
  it('slowed past keyboard speed, the same rhythm no longer decides alone (timing-patterns-v3 speed gate)', () => {
    // x1.3 -> median 293 ms: as slow as steady dwell input, which the gate protects
    const slowed = computeAutomationPatterns(personality.map(e => ({ ...e, ts: Math.round(e.ts * 1.3) })))
    expect(slowed.features.medianGapMs!).toBeGreaterThanOrEqual(AUTOMATION_PATTERN_LIMITS.wordRhythmMaxMedianMs)
    expect(slowed.patterns.some(p => p.kind === 'uniform_word_rhythm')).toBe(false)
  })
  it('requires a sustained sample, not a handful of regular words', () => {
    expect(computeAutomationPatterns(personality.slice(0, 200)).eligible).toBe(false)
    expect(computeAutomationPatterns(personality.slice(0, 200)).patterns).toEqual([])
  })
  it('does not count paste, AI, chunked or replacement input as single-key evidence', () => {
    for (const transform of [
      (e: ServerEvent) => ({ ...e, source: 'paste' }),
      (e: ServerEvent) => ({ ...e, source: 'ai' }),
      (e: ServerEvent) => ({ ...e, delta: 0 }),
      (e: ServerEvent) => ({ ...e, delta: 4, steps: [{ slice: { content: [{ type: 'text', text: 'abcd' }] } }] }),
    ]) expect(computeAutomationPatterns(personality.map(transform)).eligible).toBe(false)
  })
  it('cannot assemble words across corrections, focus transitions or cursor jumps', () => {
    const separated = personality.flatMap(e => [e, { ...e, ts: e.ts + .1, source: 'blur', delta: 0, steps: [] }])
    expect(computeAutomationPatterns(separated).features.words).toBe(0)
    const jumps = personality.map(e => ({ ...e, steps: [{ from: 999, slice: { content: [{ type: 'text', text: 'a' }] } }] }))
    expect(computeAutomationPatterns(jumps).features.words).toBe(0)
  })
  it('abstains on nonfinite times, and preserves null rather than zero for missing variability', () => {
    const d = computeAutomationPatterns([{ ...personality[0], ts: NaN }])
    expect(d.suppressedReason).toBe('invalid_timestamps')
    expect(d.features.withinWordCV).toBeNull()
    expect(d.patterns).toEqual([])
  })
  it('abstains when client sequence shows a backward clock, regardless of timestamp sorting', () => {
    const damaged = personality.map((e, i) => ({ ...e, clientSeq: i + 1, ts: i === 100 ? personality[99].ts - 100 : e.ts }))
    expect(computeAutomationPatterns(damaged).suppressedReason).toBe('clock_discontinuity')
    expect(computeTypeDetection(damaged, { totalWords: 400 }).scripted.suppressedReason).toBe('clock_discontinuity')
    expect(computeTypeDetection(damaged, { totalWords: 400 }).scripted.fired).toBe(false)
  })
  it('does not mutate the event log or include literal words in the returned evidence', () => {
    const before = JSON.stringify(markov), result = computeAutomationPatterns(markov)
    expect(JSON.stringify(markov)).toBe(before)
    expect(JSON.stringify(result)).not.toContain('Careful')
    for (const p of result.patterns) {
      expect(p.matchingWindows).toBeLessThanOrEqual(p.totalWindows)
      expect(p.endTs).toBeGreaterThan(p.startTs)
    }
  })
  it('keeps a conservative fallback when language or tokenization offers no supported words', () => {
    const e = personality.map(x => ({ ...x, steps: [{ slice: { content: [{ type: 'text', text: '字' }] } }] }))
    expect(computeAutomationPatterns(e).eligible).toBe(false)
  })
})


function mixedPassage(segments: { words: number; regular: boolean; boundary?: boolean }[]): ServerEvent[] {
  let ts = 0, pos = 1, id = 0
  const out: ServerEvent[] = []
  for (const segment of segments) {
    if (segment.boundary) out.push({ id: id++, sessionId: 'mixed', ts: ts += 1, source: 'blur', delta: 0, steps: [] })
    for (let w = 0; w < segment.words; w++) for (const ch of 'abcdef ') {
      ts += segment.regular ? 110 : [40, 90, 210, 630, 70, 320, 150][id % 7] * (1 + (w % 4) * .3)
      out.push({ id: id++, sessionId: 'mixed', ts, source: 'input', delta: 1, steps: [{ from: pos, to: pos++, slice: { content: [{ type: 'text', text: ch }] } }] })
    }
  }
  return out
}

describe('localized sustained automation evidence', () => {
  it('detects a regular passage diluted by varied surrounding typing', () => {
    const events = mixedPassage([{ words: 240, regular: false }, { words: 120, regular: true }, { words: 240, regular: false }])
    expect(computeTypeDetection(events, { totalWords: 600 }).scripted.fired).toBe(false)
    expect(computeAutomationPatterns(events).features.passagesEvaluated).toBe(0)
    const d = computeTypeDetection(events, { totalWords: 600, includeExperimentalPassages: true })
    expect(d.automation?.features.motorCV).toBeGreaterThan(.42)
    expect(d.scripted.fired).toBe(true)
    const p = d.automation?.patterns.find(p => p.kind === 'uniform_word_rhythm')
    expect(p?.scope).toBe('passage')
    expect(p?.matchingWindows).toBeGreaterThanOrEqual(3)
    expect(p!.endTs - p!.startTs).toBeLessThan(events.at(-1)!.ts / 2)
    expect(d.automation!.features.passagesEvaluated).toBeGreaterThan(0)
  })
  it('does not pool short regular fragments across attention boundaries into a passage', () => {
    const segments = [{ words: 240, regular: false }, ...Array.from({ length: 4 }, () => ({ words: 30, regular: true, boundary: true })), { words: 240, regular: false, boundary: true }]
    const d = computeTypeDetection(mixedPassage(segments), { totalWords: 600, includeExperimentalPassages: true })
    expect(d.automation?.patterns).toEqual([])
    expect(d.scripted.fired).toBe(false)
  })
  it('finds regular passages at the beginning, middle and end without flagging varied controls', () => {
    const natural = { words: 240, regular: false }, regular = { words: 120, regular: true }
    expect(computeAutomationPatterns(mixedPassage([natural, natural]), { includeExperimentalPassages: true }).patterns).toEqual([])
    for (const segments of [[regular, natural, natural], [natural, regular, natural], [natural, natural, regular]]) {
      expect(computeAutomationPatterns(mixedPassage(segments), { includeExperimentalPassages: true }).patterns.some(p => p.scope === 'passage')).toBe(true)
    }
  })
})


it('does not pool regular fragments across distant or ambiguous deletions', () => {
  for (const deletion of ['distant', 'ambiguous', 'multi'] as const) {
    const source = mixedPassage([{ words: 240, regular: false }, ...Array.from({ length: 4 }, () => ({ words: 30, regular: true, boundary: true })), { words: 240, regular: false, boundary: true }])
    let offset = 0
    const changed = source.map(e => {
      if (e.source === 'blur') {
        offset = ((e.id + 1) * 7) - 1
        return { ...e, source: 'input', delta: deletion === 'multi' ? -2 : -1,
          steps: deletion === 'ambiguous' ? [] : [{ from: 1, to: deletion === 'multi' ? 3 : 2 }] }
      }
      const steps = (e.steps as any[]).map(s => ({ ...s, from: s.from - offset, to: s.to - offset }))
      return { ...e, steps }
    })
    expect(computeAutomationPatterns(changed, { includeExperimentalPassages: true }).patterns).toEqual([])
  }
})

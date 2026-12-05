/**
 * The two typing advisories against honest writers the audit found flagged:
 * deliberate planners, accurate typists, writers who revise by selection,
 * and steady assistive input. Each case sits beside the transcription or
 * script it must not hide.
 */
import { describe, expect, it } from 'vitest'
import { EditSim, S1, S2, S3, S4 } from './helpers/editSim'
import { computeTypeDetection, reaches, TYPE_DETECTION_CONSTANTS as C } from '../src/lib/typeDetection'
import { computeSessionMetrics } from '../src/lib/sessionMetrics'
import type { ServerEvent } from '../src/lib/api'

const SENTS = [S1, S2, S3, S4]
function lcg(seed: number) { let x = seed; return () => { x = (x * 1664525 + 1013904223) % 4294967296; return x / 4294967296 } }
function hand(seed: number) {
  const r = lcg(seed)
  const gauss = () => Math.sqrt(-2 * Math.log(r() + 1e-9)) * Math.cos(2 * Math.PI * r())
  return { r, gauss, gap: () => Math.max(40, Math.round(170 * Math.exp(0.6 * gauss()))) }
}
/** 28 sentences typed by a human-jittered hand. */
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
  return computeTypeDetection(s.events, { totalWords: 525 })
}

describe('copy-typing advisory: honest writers', () => {
  it('a planner who thinks 12–25 s before each sentence is not flagged', () => {
    const d = write({ seed: 7, pause: (r) => 12_000 + Math.round(r() * 13_000), typoEvery: 150 })
    expect(d.copyTyping.features.longPauseRate).toBeGreaterThan(C.A1_LOW_PAUSE_RATE) // long pauses are pauses
    expect(d.copyTyping.fired).toBe(false)
  })
  it('an accurate typist who pauses 3–8 s between sentences is not flagged for deleting little', () => {
    const d = write({ seed: 8, pause: (r) => 3000 + Math.round(r() * 5000), typoEvery: 150 })
    // both "deleted little" readings are true, and they are one vote
    expect(d.copyTyping.features.deletionRate).toBeLessThan(C.A2_LOW_DELETION_RATE)
    expect(d.copyTyping.features.productProcessRatio).toBeGreaterThan(C.A3_HIGH_PP_RATIO)
    expect(d.copyTyping.fired).toBe(false)
  })
  it('a writer who revises by selecting and deleting phrases is credited for the characters removed', () => {
    const d = write({
      seed: 9, pause: () => 0,
      after: (s, k) => { if (k % 3 === 0) { s.type('and then some extra words here ', 170); s.wait(1500); const e = s.state.selection.from; s.cut(e - 31, e) } },
    })
    // ten deletion events, 310 characters: ~10 per 100 typed, not 0.3
    expect(d.copyTyping.features.deletionRate).toBeGreaterThan(5)
    expect(d.copyTyping.fired).toBe(false)
  })
})

describe('copy-typing advisory: transcription stays visible', () => {
  it('fires on continuous transcription with no pauses and no corrections', () => {
    expect(write({ seed: 10, pause: () => 0 }).copyTyping.fired).toBe(true)
  })
  it('fires on transcription with ordinary typo fixes (4 per 100 characters)', () => {
    expect(write({ seed: 11, pause: () => 0, typoEvery: 25 }).copyTyping.fired).toBe(true)
  })
  it('fires on transcription with an occasional glance at the source', () => {
    expect(write({ seed: 12, pause: () => 4000, pauseEvery: 3, typoEvery: 60 }).copyTyping.fired).toBe(true)
  })
})

// ── synthetic streams for the vote logic ─────────────────────────────────────
const key = (ts: number, text: string): ServerEvent =>
  ({ ts, source: 'input', delta: text.length, steps: [{ slice: { content: [{ type: 'text', text }] } }] }) as unknown as ServerEvent
const del = (ts: number): ServerEvent => ({ ts, source: 'input', delta: -1, steps: [] }) as unknown as ServerEvent
/** 3,000 characters, 3% of them deleted, ten 2.5 s pauses placed inside or between words. */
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
    if (w % 6 === 0) { ts += 200; ev.push(del(ts)) } // 84 single-character deletions ≈ 2.8 per 100
    ts += h.gap()
    if (where === 'beforeWord' && w % 50 === 25) { ev.push(key(ts, ' ')); ts += 2500; continue }
    ev.push(key(ts, ' '))
  }
  return computeTypeDetection(ev, { totalWords: 500 })
}

describe('copy-typing votes', () => {
  it('the ESL guard does what its comment says: within-word pausers need the deletion-rate vote itself', () => {
    const fluent = fewPauses('beforeWord')
    const effortful = fewPauses('withinWord')
    // same pause rate, same deletions: only the product/process reading is true
    for (const d of [fluent, effortful]) {
      expect(d.copyTyping.features.longPauseRate).toBeLessThan(C.A1_LOW_PAUSE_RATE)
      expect(d.copyTyping.features.deletionRate).toBeGreaterThan(C.A2_LOW_DELETION_RATE)
      expect(d.copyTyping.features.productProcessRatio).toBeGreaterThan(C.A3_HIGH_PP_RATIO)
    }
    expect(fluent.copyTyping.fired).toBe(true)
    expect(effortful.copyTyping.fired).toBe(false)
  })
  it('threshold comparisons do not depend on floating-point addition order', () => {
    expect(0.3 + 0.25 + 0.05).not.toBe(0.6) // 0.6000000000000001
    expect(reaches(0.3 + 0.25 + 0.05, C.A_FIRE)).toBe(reaches(0.3 + 0.3, C.A_FIRE))
    expect(reaches(0.1 + 0.2 + 0.3, 0.6)).toBe(true) // 0.6000000000000001 again
    expect(reaches(0.7 - 0.1, 0.6)).toBe(true) // 0.5999999999999999
    expect(reaches(0.59, 0.6)).toBe(false)
  })
  it('deleted characters are counted, not deleting events', () => {
    const s = new EditSim()
    s.type(S1)
    s.cut(1, 1 + 40) // one event, 40 characters
    s.sel(s.end())
    s.backspace(3) // three events, 3 characters
    const sm = computeSessionMetrics(s.events)
    expect(sm.revisions).toBe(4)
    expect(sm.deletedChars).toBe(43)
  })
})

describe('scripted advisory needs two independent features', () => {
  /** Steady one-key-at-a-time input at ~700 ms per key with the given spread. */
  function dwell(sd: number) {
    const h = hand(31)
    const s = new EditSim()
    for (let k = 0; k < 8; k++) { s.wait(6000); for (const ch of SENTS[k % 4]) s.type(ch, Math.max(60, Math.round(700 * (1 + sd * h.gauss())))) }
    return computeTypeDetection(s.events, { totalWords: 150 })
  }
  it('motor-rhythm regularity alone does not fire at assistive speed (steady dwell input, 700 ms/key, 25% spread)', () => {
    const d = dwell(0.25)
    expect(d.scripted.features.motorCV).toBeLessThan(C.B5_STRONG_MOTOR_CV) // the one feature that used to decide alone
    expect(d.scripted.features.families).toBe(1)
    expect(d.automation?.patterns).toEqual([])
    expect(d.scripted.score).toBeGreaterThanOrEqual(C.B_FIRE) // the score is unchanged; the corroboration rule holds it
    expect(d.scripted.features.motorMedianMs).toBeGreaterThanOrEqual(C.B5_SOLO_MAX_MEDIAN_MS) // slower than any keyboard-speed solo fire
    expect(d.scripted.fired).toBe(false)
  })
  it('a fixed-delay script still fires, on regularity plus a repeated delay', () => {
    const s = new EditSim()
    for (let k = 0; k < 24; k++) { s.wait(6000); for (const ch of SENTS[k % 4]) s.type(ch, 90) }
    const d = computeTypeDetection(s.events, { totalWords: 450 })
    expect(d.scripted.features.families).toBeGreaterThanOrEqual(2)
    expect(d.scripted.fired).toBe(true)
  })
  it('documents the limit: metronomic assistive input is indistinguishable from a script and still fires', () => {
    // ±5% dwell timing trips word-rate regularity, a second family, so the
    // cadence score fires on its own (the word-rhythm pattern is gated off at
    // this speed since timing-patterns-v3). A fixed-delay bot at the same
    // speed produces the same record, so this is surfaced in the report text
    // instead of suppressed.
    const d = dwell(0.05)
    expect(d.scripted.fired).toBe(true)
    expect(d.scripted.features.baselineFired).toBe(1)
    expect(d.automation?.patterns).toEqual([])
  })
})

// A script that waits a uniform random 80–200 ms per key, pauses 2–8 s
// between sentences like a writer and makes the odd typo: the bot B5 was
// added for. Its motor CV (~0.24) is far below every recorded human typist
// (KUPA min 0.38 over 2,012 recordings) but it shows no second feature family.
function randomDelayBot(seed: number, lo: number, hi: number) {
  const r = lcg(seed * 7919)
  const s = new EditSim()
  for (let k = 0; k < 24; k++) {
    s.wait(2000 + Math.round(r() * 6000))
    for (const ch of SENTS[k % 4]) s.type(ch, Math.round(lo + r() * (hi - lo)))
    if (k % 3 === 1) { s.type('x', Math.round(lo + r() * (hi - lo))); s.backspace(1, Math.round(lo + r() * (hi - lo))) }
  }
  return computeTypeDetection(s.events, { totalWords: 450 })
}

describe('scripted advisory: random-delay bots at keyboard speed', () => {
  it('fires on a uniform 80–200 ms bot that pauses like a writer (motor regularity alone, at typing speed)', () => {
    let fired = 0
    for (let seed = 1; seed <= 20; seed++) {
      const d = randomDelayBot(seed, 80, 200)
      expect(d.scripted.features.families).toBe(1) // nothing but motor regularity to see
      expect(d.automation?.patterns).toEqual([])
      expect(d.scripted.features.motorMedianMs).toBeLessThan(C.B5_SOLO_MAX_MEDIAN_MS)
      if (d.scripted.fired) {
        fired++
        expect(d.scripted.features.motorCV).toBeLessThan(C.B5_STRONG_MOTOR_CV + 0.001)
        expect(d.scripted.features.baselineFired).toBe(1)
      }
    }
    // seeds sit at motorCV 0.24–0.25 against the 0.25 line; 18/20 before the
    // two-family rule, 0/20 with it alone
    expect(fired).toBeGreaterThanOrEqual(16)
  }, 60_000) // 20 seeded sessions
  it('known, accepted miss: the same random-delay bot slowed to assistive speed looks like dwell input', () => {
    // 350–850 ms per key: the spread of the 80–200 ms bot, the speed of a dwell
    // keyboard. Flagging it would flag the dwell fixture above; the baseline
    // score leaves it to a second family or an automation pattern.
    for (let seed = 1; seed <= 5; seed++) {
      const d = randomDelayBot(seed, 350, 850)
      expect(d.scripted.features.motorCV).toBeLessThan(C.B5_STRONG_MOTOR_CV)
      expect(d.scripted.features.motorMedianMs).toBeGreaterThan(C.B5_SOLO_MAX_MEDIAN_MS)
      expect(d.scripted.fired).toBe(false)
    }
  }, 60_000)
})

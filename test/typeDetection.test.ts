import { describe, it, expect } from 'vitest'
import { computeTypeDetection } from '../src/lib/typeDetection'
import type { ServerEvent } from '../src/lib/api'

// ── deterministic RNG (seeded mulberry32) so streams are reproducible ─────────
function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ── synthetic event-stream generators ────────────────────────────────────────
const inputEv = (ts: number, text: string, delta = text.length): ServerEvent =>
  ({ ts, source: 'input', delta, steps: [{ slice: { content: [{ type: 'text', text }] } }] }) as unknown as ServerEvent
const delEv = (ts: number): ServerEvent =>
  ({ ts, source: 'input', delta: -1, steps: [] }) as unknown as ServerEvent
const msPerChar = (wpm: number) => 60_000 / (wpm * 5)

/** Natural human typing: wide per-char variance + planning pauses + deletions. */
function human(words: number, seed = 1, wpm = 80): ServerEvent[] {
  const r = rng(seed)
  const base = msPerChar(wpm)
  let ts = 1000
  const ev: ServerEvent[] = []
  for (let w = 0; w < words; w++) {
    if (w > 0 && w % 7 === 0) ts += 1500 + r() * 1200 // planning pause before a word
    const len = 4 + Math.floor(r() * 5)
    for (let i = 0; i < len; i++) {
      const factor = Math.exp((r() * 2 - 1) * 0.9) // wide (lognormal-ish) → high CV
      ts += Math.max(25, base * factor)
      ev.push(inputEv(ts, 'a'))
      if (r() < 0.07) {
        ts += base
        ev.push(delEv(ts)) // natural correction
      }
    }
    ts += base
    ev.push(inputEv(ts, ' '))
  }
  return ev
}

/** Human transcribing copied text: human-ish cadence, but no pauses, no deletions. */
function transcription(words: number, seed = 5, wpm = 75): ServerEvent[] {
  const r = rng(seed)
  const base = msPerChar(wpm)
  let ts = 1000
  const ev: ServerEvent[] = []
  for (let w = 0; w < words; w++) {
    const len = 4 + Math.floor(r() * 5)
    for (let i = 0; i < len; i++) {
      // Human motor variance. Real writers' sub-second inter-key CV is ≥0.46
      // (min over 151 KUPA-KEYS writers; median 0.72) — the earlier 0.6 log-
      // spread gave CV≈0.35, i.e. tighter than any measured human, which the
      // motor-rhythm vote (B5) now rightly reads as machine-like.
      const factor = Math.exp((r() * 2 - 1) * 1.0) // CV ≈ 0.6 — a real hand, NOT a script
      ts += Math.max(25, base * factor)
      ev.push(inputEv(ts, 'a'))
    }
    ts += base
    ev.push(inputEv(ts, ' '))
  }
  return ev
}

/** Naive bot: fixed gap, no deletions, no pauses. */
function uniformScript(words: number, gapMs = 90): ServerEvent[] {
  let ts = 1000
  const ev: ServerEvent[] = []
  for (let w = 0; w < words; w++) {
    for (let i = 0; i < 6; i++) {
      ts += gapMs
      ev.push(inputEv(ts, 'a'))
    }
    ts += gapMs
    ev.push(inputEv(ts, ' '))
  }
  return ev
}

/**
 * Naive bot with REALISTIC varying word lengths. Per-keystroke timing is fixed,
 * but because words differ in length the per-word WPM (chars/intervals) varies
 * just enough to push B2 (word-CV) above its threshold — the case the agentic
 * stress harness surfaced where B2 alone misses a perfectly-uniform script.
 * The B1-strong uniformity tier must still catch it.
 */
function uniformScriptVaryingWords(words: number, seed = 11, gapMs = 80): ServerEvent[] {
  const r = rng(seed)
  let ts = 1000
  const ev: ServerEvent[] = []
  for (let w = 0; w < words; w++) {
    const len = 2 + Math.floor(r() * 9) // 2–10 chars: real word-length spread
    for (let i = 0; i < len; i++) {
      ts += gapMs // perfectly fixed delay
      ev.push(inputEv(ts, 'a'))
    }
    ts += gapMs
    ev.push(inputEv(ts, ' '))
  }
  return ev
}

/** Chunked/assistive input (dictation/IME): whole phrases committed at once. */
function chunkedInput(words: number, chunk = 20): ServerEvent[] {
  let ts = 1000
  const ev: ServerEvent[] = []
  const text = 'a'.repeat(chunk)
  for (let w = 0; w < words; w += chunk / 5) {
    ts += 1200
    ev.push(inputEv(ts, text + ' '))
  }
  return ev
}

describe('computeTypeDetection', () => {
  it('T1: natural human → neither flag fires', () => {
    const d = computeTypeDetection(human(400, 1))
    expect(d.copyTyping.fired).toBe(false)
    expect(d.scripted.fired).toBe(false)
  })

  it('T2: transcription → copy-typing fires, scripted does not', () => {
    const d = computeTypeDetection(transcription(400))
    expect(d.copyTyping.fired).toBe(true)
    expect(d.scripted.fired).toBe(false)
  })

  it('T3: uniform script → scripted fires', () => {
    const d = computeTypeDetection(uniformScript(400, 90))
    expect(d.scripted.fired).toBe(true)
  })

  it('T3b: uniform script with realistic varying word lengths → scripted still fires', () => {
    // Word-length spread pushes per-word WPM CV (B2) to the ~0.22 boundary, so B2
    // is unreliable here; the machine-perfect IKI (B1-strong) must catch it anyway.
    // This is the case the agentic-stress harness surfaced (real words, not fixed-6).
    for (const seed of [11, 12, 13]) {
      const d = computeTypeDetection(uniformScriptVaryingWords(450, seed, 80))
      expect(d.scripted.features.ikiCV).toBeLessThan(0.05) // machine-perfect timing
      expect(d.scripted.fired).toBe(true)
    }
  })

  it('T5: chunked/dictation input → both suppressed (not flagged)', () => {
    const d = computeTypeDetection(chunkedInput(700, 20))
    expect(d.scripted.fired).toBe(false)
    expect(d.copyTyping.fired).toBe(false)
    expect(d.copyTyping.suppressedReason).toBe('batched_or_chunked_input')
  })

  it('T7: paste-heavy / typing-minimal → suppressed', () => {
    const ev = [
      ...human(15, 3),
      { ts: 999999, source: 'paste', delta: 4000, steps: [], pastedTextLen: 4000 } as unknown as ServerEvent,
    ]
    const d = computeTypeDetection(ev)
    expect(d.copyTyping.fired).toBe(false)
    expect(d.scripted.fired).toBe(false)
  })

  it('T8: short doc → suppressed insufficient_data', () => {
    const d = computeTypeDetection(human(25, 4))
    expect(d.copyTyping.suppressedReason).toBe('insufficient_data')
    expect(d.scripted.suppressedReason).toBe('insufficient_data')
  })

  it('T6 + FP budget: random fast & normal humans almost never false-flag', () => {
    let scriptedFP = 0
    let copyFP = 0
    const N = 200
    for (let i = 0; i < N; i++) {
      const wpm = 60 + (i % 70) // 60–129 wpm incl. fast typists
      const d = computeTypeDetection(human(350 + (i % 100), 1000 + i, wpm))
      if (d.scripted.fired) scriptedFP++
      if (d.copyTyping.fired) copyFP++
    }
    // mandate: minimize false flags — scripted < 1%, copy-typing < 3%
    expect(scriptedFP / N).toBeLessThan(0.01)
    expect(copyFP / N).toBeLessThan(0.03)
  }, 60_000) // 200 seeded sessions: seconds under parallel load
})

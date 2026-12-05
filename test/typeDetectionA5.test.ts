/**
 * Flag A's old A5 vote ("within-word pause skew") could never fire: it
 * required withinWord / otherPauses > 1 AND not eslLike, where eslLike is
 * withinWord / planningPauses > 0.5. Every planning pause lands in exactly one
 * location bucket, so planningPauses = withinWord + otherPauses and the two
 * conditions are the same inequality. The vote and its 0.04 weight are gone;
 * the skew stays a reported feature. Removing it changed no decision: with
 * A5 the only extra sum was A1 + A3 + A5 = 0.59, below the 0.60 fire line.
 */
import { describe, expect, it } from 'vitest'
import { computeSessionMetrics } from '../src/lib/sessionMetrics'
import { computeTypeDetection, TYPE_DETECTION_CONSTANTS as C } from '../src/lib/typeDetection'
import type { ServerEvent } from '../src/lib/api'

const key = (ts: number, text: string): ServerEvent =>
  ({ ts, source: 'input', delta: text.length, steps: [{ slice: { content: [{ type: 'text', text }] } }] }) as unknown as ServerEvent

describe('copy-typing A5 vote', () => {
  it('the old A5 condition is unsatisfiable for every pause split', () => {
    let satisfiable = 0
    for (let withinWord = 0; withinWord <= 200; withinWord++) for (let other = 0; other <= 200; other++) {
      const planning = withinWord + other
      const eslLike = planning > 0 && withinWord / planning > 0.5
      const skew = other > 0 ? withinWord / other : 0
      if (!eslLike && skew > 1.0) satisfiable++
    }
    expect(satisfiable).toBe(0)
  })
  it('planning pauses are exactly the sum of the location buckets (the premise of the proof)', () => {
    const ev: ServerEvent[] = []
    let ts = 1000
    const text = 'some words. and more\nwords here ab cd. '
    for (let i = 0; i < 400; i++) { const ch = text[i % text.length]; ts += i % 7 === 0 ? 2500 : 150; ev.push(key(ts, ch)) }
    const sm = computeSessionMetrics(ev)
    const p = sm.pauses
    expect(sm.planningPauses).toBeGreaterThan(20)
    expect(p.withinWord + p.beforeWord + p.beforeSentence + p.beforeParagraph).toBe(sm.planningPauses)
  })
  it('A5 is gone from the rule; the skew is still reported', () => {
    expect('A5_WITHIN_WORD_SKEW' in C).toBe(false)
    const ev: ServerEvent[] = []
    let ts = 1000
    for (let i = 0; i < 3000; i++) { ts += 150; ev.push(key(ts, i % 6 === 5 ? ' ' : 'a')) }
    const d = computeTypeDetection(ev, { totalWords: 500 })
    expect(d.copyTyping.features).toHaveProperty('withinWordSkew')
    // A1, A2, A3, A4 and A6 all true: the score is their weights and nothing else
    expect(d.copyTyping.score).toBe(0.96)
    expect(d.copyTyping.fired).toBe(true)
  })
})

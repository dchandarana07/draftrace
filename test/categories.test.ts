import { describe, it, expect } from 'vitest'
import { categorize, isAttributed, refineSpans } from '../src/lib/categories'
import type { Source } from '../src/lib/api'
import type { ProvenanceSpan } from '../src/lib/provenance'

const src = (pasteTs: number): Source =>
  ({ id: 's', sessionId: 'x', pasteTs, sourceType: 'url', usage: 'quoted' }) as never

describe('categorize', () => {
  it('maps origins to the four categories + residual', () => {
    expect(categorize('typed', 1, [])).toBe('typed')
    expect(categorize('ai', 1, [])).toBe('internal_ai')
    expect(categorize('paste', 1, [])).toBe('external_unattributed')
    expect(categorize('paste', 1000, [src(1000)])).toBe('external_attributed')
    expect(categorize('drop', 1000, [src(1000)])).toBe('external_attributed')
    expect(categorize('history', 1, [])).toBe('residual')
    expect(categorize('prior', 1, [])).toBe('residual')
  })
})

describe('isAttributed (±100ms join window)', () => {
  it('matches within the window and rejects outside', () => {
    expect(isAttributed(1000, [src(1050)])).toBe(true)
    expect(isAttributed(1000, [src(1099)])).toBe(true)
    expect(isAttributed(1000, [src(1200)])).toBe(false)
    expect(isAttributed(1000, [])).toBe(false)
  })
})

describe('refineSpans', () => {
  it('splits one paste run where attribution flips (cited vs uncited)', () => {
    // a single paste-origin span whose chars are half-cited, half-uncited
    const metas = [
      ...Array.from({ length: 5 }, () => ({ origin: 'paste', ts: 1000 })),
      ...Array.from({ length: 5 }, () => ({ origin: 'paste', ts: 5000 })),
    ]
    const spans: ProvenanceSpan[] = [
      { from: 0, to: 10, origin: 'paste', text: 'AAAAABBBBB', firstTs: 1000, lastTs: 5000 },
    ]
    const refined = refineSpans(spans, metas as never, [src(1000)]) // only ts=1000 is cited
    // must split into a cited run (ts 1000) and an uncited run (ts 5000)
    expect(refined.length).toBe(2)
    expect(isAttributed(refined[0].firstTs, [src(1000)])).toBe(true)
    expect(isAttributed(refined[1].firstTs, [src(1000)])).toBe(false)
  })
})

import { computeCategoryTotals } from '../src/lib/categories'

describe('computeCategoryTotals — quiz prompts are not the student\'s writing', () => {
  const span = (text: string, origin: ProvenanceSpan['origin'], from: number): ProvenanceSpan =>
    ({ from, to: from + text.length, origin, text, ts: 0 }) as unknown as ProvenanceSpan
  const prompt = 'Question 1. Explain what makes a prompt effective.'
  const answer = 'Clear goals and examples make it effective. '
  it('drops the template prompt from every total when it is residual text', () => {
    const spans = [span(prompt + ' ', 'residual' as never, 0), span(answer, 'typed' as never, prompt.length + 1)]
    const t = computeCategoryTotals(spans, [], { excludeTexts: [prompt] })
    expect(t.residual.chars).toBe(1) // the separator space
    expect(t.residual.words).toBe(0)
    expect(t.typed.words).toBe(7)
    expect(t.typed.sentences).toBe(1)
    expect(t.residual.sentences).toBe(0)
  })
  it('keeps a prompt the student retyped themselves', () => {
    const spans = [span(prompt + ' ', 'typed' as never, 0), span(answer, 'typed' as never, prompt.length + 1)]
    const t = computeCategoryTotals(spans, [], { excludeTexts: [prompt] })
    expect(t.typed.words).toBe(7 + 8)
  })
  it('is unchanged without prompts', () => {
    const spans = [span(prompt + ' ', 'residual' as never, 0), span(answer, 'typed' as never, prompt.length + 1)]
    const t = computeCategoryTotals(spans, [])
    expect(t.residual.words).toBe(8)
  })
})

describe('computeCategoryTotals — masking edge cases', () => {
  const span = (text: string, origin: ProvenanceSpan['origin'], from: number): ProvenanceSpan =>
    ({ from, to: from + text.length, origin, text, ts: 0 }) as unknown as ProvenanceSpan
  const prompt = 'Question 1. Explain what makes a prompt effective.'
  it('a boundary token (no separator between blocks) counts for the answer', () => {
    // joined text: "...effective.Clear goals..." — one \S+ token across the mask edge
    const spans = [span(prompt, 'residual' as never, 0), span('Clear goals matter. ', 'typed' as never, prompt.length)]
    const t = computeCategoryTotals(spans, [], { excludeTexts: [prompt] })
    expect(t.typed.words).toBe(3)
    expect(t.residual.words).toBe(0)
  })
  it('still masks a prompt the student edited (exact match gone)', () => {
    const edited = 'Question 1. Explain what makes a promt effective.' // typo introduced
    const spans = [span(edited + ' ', 'residual' as never, 0), span('My answer here. ', 'typed' as never, edited.length + 1)]
    const t = computeCategoryTotals(spans, [], { excludeTexts: [prompt] })
    expect(t.residual.words).toBe(0)
    expect(t.typed.words).toBe(3)
  })
  it('keeps characters the student typed inside the question line', () => {
    const spans = [span('Question 1. Explain what makes a prompt ', 'residual' as never, 0), span('really ', 'typed' as never, 40), span('effective.', 'residual' as never, 47), span(' Answer. ', 'typed' as never, 57)]
    const t = computeCategoryTotals(spans, [], { excludeTexts: [prompt] })
    expect(t.typed.words).toBeGreaterThanOrEqual(2)
  })
})

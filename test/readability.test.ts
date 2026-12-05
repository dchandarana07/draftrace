import { describe, expect, it } from 'vitest'
import { computeReadability, countSyllables, MIN_READABILITY_WORDS } from '../src/lib/readability'

describe('countSyllables', () => {
  it('counts common words', () => {
    expect(countSyllables('cat')).toBe(1)
    expect(countSyllables('make')).toBe(1)
    expect(countSyllables('prompting')).toBe(2)
    expect(countSyllables('example')).toBe(3)
    expect(countSyllables('being')).toBe(2)
    expect(countSyllables('')).toBe(0)
  })
})

describe('computeReadability blocks', () => {
  it('ends a sentence at every block, punctuated or not', () => {
    const line = 'Few shot prompting gives the model a handful of worked examples before the real question'
    const unpunctuated = computeReadability([line, line])
    const punctuated = computeReadability([`${line}.`, `${line}.`])
    expect(unpunctuated.sentences).toBe(2)
    expect(unpunctuated.meanSentenceLength).toBe(punctuated.meanSentenceLength)
    expect(unpunctuated.fleschReadingEase).toBe(punctuated.fleschReadingEase)
    // A plain string is split on newlines the same way.
    expect(computeReadability(`${line}\n${line}`).sentences).toBe(2)
  })
})

describe('computeReadability', () => {
  it('returns nulls below the word floor', () => {
    const r = computeReadability('Too short to measure.')
    expect(r.words).toBe(4)
    expect(r.fleschReadingEase).toBeNull()
    expect(r.meanWordLength).toBeNull()
    expect(r.meanSentenceLength).toBeNull()
  })

  it('scores plain prose easier than dense prose', () => {
    const plain = 'The cat sat on the mat. It was a warm day. The dog ran to the park. We had fun in the sun. Then we went home to eat.'
    const dense = 'Chain-of-thought prompting systematically elicits intermediate reasoning representations, substantially improving compositional generalization across heterogeneous evaluation benchmarks. Nevertheless, its effectiveness diminishes considerably for comparatively smaller architectures exhibiting limited parametric knowledge.'
    const a = computeReadability(plain)
    const b = computeReadability(dense)
    expect(a.fleschReadingEase!).toBeGreaterThan(80)
    expect(b.fleschReadingEase!).toBeLessThan(20)
    expect(b.meanWordLength!).toBeGreaterThan(a.meanWordLength!)
    expect(b.meanSentenceLength!).toBeGreaterThan(a.meanSentenceLength!)
  })

  it('computes mean word and sentence length exactly on a known text', () => {
    // 5 sentences x 5 words of 3 letters = 25 words; each sentence "aaa bbb ccc ddd eee" is 19 chars.
    const text = Array.from({ length: 5 }, () => 'aaa bbb ccc ddd eee.').join(' ')
    const r = computeReadability(text)
    expect(r.words).toBe(25)
    expect(r.words).toBeGreaterThanOrEqual(MIN_READABILITY_WORDS)
    expect(r.sentences).toBe(5)
    expect(r.meanWordLength).toBe(3)
    expect(r.meanSentenceLength).toBe(19)
  })
})

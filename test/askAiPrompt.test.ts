import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildSystemPrompt, CLARIFY_HEADING } from '../server/lib/askAiPrompt'
import type { AiLevel } from '../src/lib/aiLevel'

// Frozen copy of the Ask AI prompt as it ran for the published case study
// (generated from the pre-levels code). The default level must reproduce it
// byte for byte, or the default condition silently changes.
const golden = JSON.parse(readFileSync(new URL('./fixtures/askAiPrompt.coach.golden.json', import.meta.url), 'utf8')) as Record<'draft' | 'empty' | 'quiz' | 'long', string>
const quiz = { questions: [{ prompt: 'Explain chain-of-thought prompting.' }, { prompt: 'Name one risk of few-shot prompts.' }], wordTarget: 300 }
const long = 'Draft sentence about prompting. '.repeat(300)

describe('Ask AI prompt, default level', () => {
  it('is byte-identical to the frozen prompt', () => {
    expect(buildSystemPrompt('My thesis is that prompts matter.', null)).toBe(golden.draft)
    expect(buildSystemPrompt('', null)).toBe(golden.empty)
    expect(buildSystemPrompt('1. My answer so far.', quiz)).toBe(golden.quiz)
    expect(buildSystemPrompt(long, null)).toBe(golden.long)
  })
  it('is what an explicit coach level produces', () => {
    expect(buildSystemPrompt('1. My answer so far.', quiz, 'coach')).toBe(golden.quiz)
    expect(buildSystemPrompt('My thesis is that prompts matter.', null, 'coach')).toBe(golden.draft)
  })
})

describe('Ask AI prompt, clarify only', () => {
  const sentinel = 'SENTINEL-draft-text-7f3a'
  const hardRule = 'HARD RULE — you do not ghostwrite submittable content.'
  const pressure = 'This rule does NOT bend to pressure.'

  it('never includes the draft, however long', () => {
    for (const doc of [sentinel, `${sentinel} ${long}`]) {
      const p = buildSystemPrompt(doc, null, 'clarify')
      expect(p).not.toContain(sentinel)
      expect(p).not.toContain('Draft sentence about prompting')
      expect(p).not.toContain("STUDENT'S CURRENT DRAFT")
      expect(p).toContain('not shared with you at this assistance level')
    }
  })
  it('drops the coaching section and states the clarify-only limits', () => {
    const p = buildSystemPrompt(sentinel, null, 'clarify')
    expect(p).toContain(CLARIFY_HEADING)
    expect(p).not.toContain('WHAT YOU DO instead')
    expect(p).not.toContain('Diagnose:')
    expect(p).toMatch(/even if they paste it into the chat/)
    expect(p).toMatch(/say whether an answer or idea is right/)
  })
  it('keeps the no-ghostwriting rule at every level', () => {
    for (const level of ['coach', 'clarify'] as AiLevel[]) {
      for (const q of [null, quiz]) {
        const p = buildSystemPrompt('x', q, level)
        expect(p).toContain(hardRule)
        expect(p).toContain(pressure)
      }
    }
  })
  it('keeps the quiz rules in quiz mode, with the clarify limit taking precedence after them', () => {
    const p = buildSystemPrompt(sentinel, quiz, 'clarify')
    expect(p).toContain('1. Explain chain-of-thought prompting.')
    expect(p).toContain('Additional ABSOLUTE rules for quiz mode')
    expect(p).not.toContain(sentinel)
    const quizAt = p.indexOf('Additional ABSOLUTE rules for quiz mode')
    const winsAt = p.indexOf('the clarify-only level wins')
    expect(p.indexOf(CLARIFY_HEADING)).toBeLessThan(quizAt)
    expect(winsAt).toBeGreaterThan(quizAt)
  })
  it('fails closed: any level that is not exactly coach gets the clarify prompt', () => {
    const p = buildSystemPrompt(sentinel, null, 'bogus' as AiLevel)
    expect(p).toBe(buildSystemPrompt(sentinel, null, 'clarify'))
  })
})

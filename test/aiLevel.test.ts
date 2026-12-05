import { describe, expect, it } from 'vitest'
import { askAiReport, askAiSetting, askAiSettingPatch, normalizeAiLevel, transcriptAiLevel } from '../src/lib/aiLevel'

describe('Ask AI level helpers', () => {
  it('reads a missing level as the pre-levels default, and an unknown one as the restrictive level', () => {
    expect(normalizeAiLevel(undefined)).toBe('coach')
    expect(normalizeAiLevel(null)).toBe('coach')
    expect(normalizeAiLevel('coach')).toBe('coach')
    expect(normalizeAiLevel('clarify')).toBe('clarify')
    expect(normalizeAiLevel('ghostwrite')).toBe('clarify')
    expect(normalizeAiLevel('')).toBe('clarify')
  })
  it('treats the off switch as the bottom of the scale, keeping old aiEnabled-only rows working', () => {
    expect(askAiSetting(false, 'coach')).toBe('off')
    expect(askAiSetting(false, undefined)).toBe('off')
    expect(askAiSetting(true, undefined)).toBe('coach')
    expect(askAiSetting(undefined, 'clarify')).toBe('clarify')
  })
  it('turning Ask AI off never sends a level (the level may be fixed by then)', () => {
    expect(askAiSettingPatch('off')).toEqual({ aiEnabled: false })
    expect(askAiSettingPatch('clarify')).toEqual({ aiEnabled: true, aiLevel: 'clarify' })
    expect(askAiSettingPatch('coach')).toEqual({ aiEnabled: true, aiLevel: 'coach' })
  })
  it('reads the level a transcript ran under from its stamps', () => {
    expect(transcriptAiLevel([])).toBeNull()
    expect(transcriptAiLevel([{ aiLevel: null }, {}])).toBeNull()
    expect(transcriptAiLevel([{ aiLevel: null }, { aiLevel: 'coach' }])).toBe('coach')
    expect(transcriptAiLevel([{ aiLevel: 'coach' }, { aiLevel: 'clarify' }])).toBe('clarify')
  })
})

describe('report wording for the Ask AI condition', () => {
  const chat = [{ role: 'user', aiLevel: 'clarify' }, { role: 'assistant', aiLevel: 'clarify' }]
  it('names the level the attempt ran under, preferring the stamps', () => {
    const r = askAiReport({ aiEnabled: true, aiLevel: 'coach', chat, aiInserts: 0 })
    expect(r.levelLabel).toBe('Clarify only')
    expect(r.levelNote).toMatch(/not shown the draft/)
    // Unstamped (pre-levels) transcripts ran as Coach, the assignment default.
    expect(askAiReport({ aiEnabled: true, aiLevel: undefined, chat: [{ role: 'assistant', aiLevel: null }], aiInserts: 0 }).levelLabel).toBe('Coach')
  })
  it('does not call genuine Ask AI inserts unverified just because Ask AI was switched off afterwards', () => {
    const r = askAiReport({ aiEnabled: false, aiLevel: 'clarify', chat, aiInserts: 2 })
    expect(r.offNote).toMatch(/off for this assignment now\. It was on during this attempt: 1 answer was saved/)
    expect(r.insertsUnverified).toBe(false)
  })
  it('flags AI-labelled inserts that no saved answer could have produced', () => {
    const r = askAiReport({ aiEnabled: false, aiLevel: 'coach', chat: [], aiInserts: 1 })
    expect(r.offNote).toMatch(/no saved answers/)
    expect(r.insertsUnverified).toBe(true)
    expect(askAiReport({ aiEnabled: false, aiLevel: 'coach', chat: [], aiInserts: 0 }).insertsUnverified).toBe(false)
  })
  it('says plainly when Ask AI was available but unused, and says nothing extra when it was used', () => {
    expect(askAiReport({ aiEnabled: true, aiLevel: 'clarify', chat: [], aiInserts: 0 }).unusedNote).toMatch(/on \(Clarify only\).*not used/)
    expect(askAiReport({ aiEnabled: true, aiLevel: 'clarify', chat, aiInserts: 0 }).unusedNote).toBeNull()
    expect(askAiReport({ aiEnabled: true, aiLevel: 'clarify', chat, aiInserts: 0 }).offNote).toBeNull()
  })
})

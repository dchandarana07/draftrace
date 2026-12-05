/** Quiz-link identities that typed the same name in one quiz are pointed out
 *  to the instructor (a new identity gets a new timer), never blocked. */
import { describe, expect, it } from 'vitest'
import { normalizeTypedName, sameNameIdentities } from '../server/lib/sameName'
import { sameNameExplanation, sameNameLabel } from '../src/lib/sameNameCopy'

const at = (m: number) => new Date(Date.UTC(2026, 10, 17, 15, m))
const row = (userId: string, userName: string, minute: number, userHandle = `quiz-${userId}`) =>
  ({ userId, userHandle, userName, startedAt: at(minute) })

describe('normalizeTypedName', () => {
  it('ignores case, accents, punctuation, spacing and compatibility forms', () => {
    expect(normalizeTypedName('  José   O’Neil. ')).toBe(normalizeTypedName('jose o neil'))
    expect(normalizeTypedName('Ｊｏｓｅ')).toBe('jose')
  })
  it('is exact otherwise: no fuzzy matching', () => {
    expect(normalizeTypedName('Ana Lima')).not.toBe(normalizeTypedName('Ana Limas'))
  })
  it('keeps marks that are letters of the name: vowel signs, dakuten, Cyrillic й', () => {
    // Devanagari vowel signs are combining marks; dropping them merged names
    // that differ only in a vowel (राम and रम both became रम).
    const different: [string, string][] = [
      ['राम', 'रम'], ['राम', 'रीम'], ['सुनील', 'सनल'], // Devanagari
      ['রাম', 'রম'], // Bengali
      ['ராம்', 'ரம'], // Tamil
      ['สมชาย', 'สมชย'], // Thai (vowel sign)
      ['ガトウ', 'カトウ'], ['ジロウ', 'シロウ'], // Japanese dakuten
      ['Андрей', 'Андреи'], // Cyrillic й is its own letter
    ]
    for (const [a, b] of different) expect(normalizeTypedName(a), `${a} vs ${b}`).not.toBe(normalizeTypedName(b))
    // A kept mark is part of the name, never a word break.
    expect(normalizeTypedName('राम')).not.toContain(' ')
    expect(normalizeTypedName('Priya राम')).toBe('priya राम')
  })
  it('folds only optional diacritics: Latin and Greek accents, Arabic and Hebrew pointing', () => {
    const same: [string, string][] = [
      ['José', 'Jose'], ['Lê Văn', 'Le Van'], ['Zoë Ćirić', 'zoe ciric'], ['İlker', 'ilker'],
      ['Γιώργος', 'ΓΙΩΡΓΟΣ'], ['Γιώργος', 'γιωργοσ'], // tonos and final sigma
      ['مُحَمَّد', 'محمد'], // harakat
      ['שָׁלוֹם', 'שלום'], // niqqud
      ['Straße', 'STRASSE'], // full case folding
    ]
    for (const [a, b] of same) expect(normalizeTypedName(a), `${a} vs ${b}`).toBe(normalizeTypedName(b))
  })
  it('is the same for any Unicode form of one name, and idempotent', () => {
    for (const name of ['राम', 'José', 'ガトウ', 'Андрей', 'मुहम्मद', '김민준']) {
      expect(normalizeTypedName(name.normalize('NFD'))).toBe(normalizeTypedName(name.normalize('NFC')))
      expect(normalizeTypedName(normalizeTypedName(name))).toBe(normalizeTypedName(name))
    }
    expect(normalizeTypedName('ｶﾞﾄｳ')).toBe(normalizeTypedName('ガトウ')) // half-width katakana
  })
})

describe('sameNameIdentities', () => {
  it('flags both identities, each with the other’s first start', () => {
    const out = sameNameIdentities([row('a', 'Ana Lima', 0), row('b', 'ana  lima', 21), row('c', 'Bo', 3)])
    expect(out.get('a')).toEqual({ others: 1, otherStartedAt: [at(21).toISOString()] })
    expect(out.get('b')).toEqual({ others: 1, otherStartedAt: [at(0).toISOString()] })
    expect(out.has('c')).toBe(false)
  })
  it('several attempts by one identity are one identity, dated by its first start', () => {
    const out = sameNameIdentities([row('a', 'Ana', 5), row('a', 'Ana', 1), row('b', 'Ana', 9)])
    expect(out.get('b')).toEqual({ others: 1, otherStartedAt: [at(1).toISOString()] })
    expect(sameNameIdentities([row('a', 'Ana', 5), row('a', 'Ana', 9)]).size).toBe(0)
  })
  it('compares quiz-link identities only: verified accounts cannot mint a second identity', () => {
    const out = sameNameIdentities([row('a', 'Ana', 0, 'lti_a_1234567'), row('b', 'Ana', 1, 'lti_b_7654321'), row('c', 'Ana', 2)])
    expect(out.size).toBe(0)
  })
  it('does not pair names that differ only in a vowel sign (राम / रम)', () => {
    expect(sameNameIdentities([row('a', 'राम', 0), row('b', 'रम', 1)]).size).toBe(0)
    expect(sameNameIdentities([row('a', 'राम', 0), row('b', 'राम'.normalize('NFD'), 1)]).size).toBe(2)
  })
  it('never matches identities that have not typed a name yet', () => {
    expect(sameNameIdentities([row('a', 'Guest writer', 0), row('b', 'guest writer', 1)]).size).toBe(0)
  })
  it('three of one name: each sees the other two, earliest first', () => {
    const out = sameNameIdentities([row('a', 'Kai', 30), row('b', 'Kai', 10), row('c', 'Kai', 20)])
    expect(out.get('a')?.otherStartedAt).toEqual([at(10).toISOString(), at(20).toISOString()])
  })
})

describe('roster wording', () => {
  it('is neutral and names the innocent explanations', () => {
    const s = { others: 1, otherStartedAt: [at(2).toISOString()] }
    expect(sameNameLabel(s)).toBe('same name as 1 other')
    const text = sameNameExplanation(s, () => '3:02 PM')
    expect(text).toContain('started 3:02 PM')
    expect(text).toContain('two students who share a name')
    expect(text).not.toMatch(/cheat|suspicious|violation|flagged/i)
  })
})

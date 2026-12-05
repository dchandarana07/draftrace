/** Marks that carry no letter (emoji variation selectors, ideographic
 *  variation selectors, a mark after a symbol or space) must not make two
 *  different students' names match, nor keep one student's two spellings
 *  apart. And the case fold is complete: capital sharp s and the lunate
 *  sigma reach the same key as their everyday spellings, so normalizing
 *  twice changes nothing. */
import { describe, expect, it } from 'vitest'
import { normalizeTypedName as n, sameNameIdentities } from '../server/lib/sameName'

const at = (m: number) => new Date(Date.UTC(2026, 10, 17, 15, m))
const row = (userId: string, userName: string, minute: number) =>
  ({ userId, userHandle: `quiz-${userId}`, userName, startedAt: at(minute) })

describe('marks without a letter', () => {
  it('emoji-only names are unnamed and never paired', () => {
    for (const name of ['❤️', '☺️', '✌️', '#️⃣', '́', ' ́ ']) expect(n(name), JSON.stringify(name)).toBe('')
    expect(sameNameIdentities([row('a', '❤️', 0), row('b', '☺️', 1)]).size).toBe(0)
  })
  it('an emoji after a name does not hide a real duplicate', () => {
    expect(n('Ana ❤️')).toBe('ana')
    expect(n('Ana ❤️')).toBe(n('Ana'))
    expect(n('Ana ❤')).toBe(n('Ana ❤️'))
    expect(sameNameIdentities([row('a', 'Ana ❤️', 0), row('b', 'Ana', 1)]).size).toBe(2)
  })
  it('an ideographic variation sequence is the same kanji', () => {
    expect(n('葛\u{E0100}城')).toBe(n('葛城'))
    expect(n('辻︀')).toBe(n('辻'))
    expect(n('a͏b')).toBe(n('ab')) // combining grapheme joiner
  })
  it('zero-width joiners only shape the glyphs: same name, and the mark after one is kept', () => {
    // Bengali ra-phala written with ZWJ (র‍্যা) and without (র্যা) is one spelling.
    expect(n('র‍্যাচেল')).toBe(n('র্যাচেল'))
    expect(n('র‍্যাচেল')).not.toBe(n('র যাচেল'))
    expect(n('می‌خواهم')).toBe(n('میخواهم')) // Persian ZWNJ
  })
  it('still keeps the marks that are letters of a name', () => {
    expect(n('राम')).not.toBe(n('रम'))
    expect(n('ガトウ')).not.toBe(n('カトウ'))
    expect(n('Андрей')).not.toBe(n('Андреи'))
  })
})

describe('full case fold', () => {
  it('capital sharp s matches ß and ss', () => {
    expect(n('GROẞ')).toBe(n('Groß'))
    expect(n('WEIẞ')).toBe(n('WEISS'))
    expect(n('WEIẞ')).toBe('weiss')
    expect(sameNameIdentities([row('a', 'Lena WEIẞ', 0), row('b', 'Lena Weiß', 1)]).size).toBe(2)
  })
  it('lunate sigma folds to σ like any sigma', () => {
    expect(n('Ϲ')).toBe('σ')
    expect(n('ϲ')).toBe('σ')
  })
  it('compatibility letters fold case too (ℌ is H)', () => {
    expect(n('ℌans')).toBe(n('Hans'))
  })
  it('is idempotent and case-invariant over a broad sample', () => {
    const ranges: [number, number][] = [
      [0x20, 0x24f], [0x370, 0x3ff], [0x400, 0x52f], [0x590, 0x6ff], [0x900, 0x97f], [0x980, 0x9ff],
      [0xb80, 0xbff], [0xe00, 0xe7f], [0x10a0, 0x10ff], [0x13a0, 0x13ff], [0x1e00, 0x1fff],
      [0x2100, 0x218f], [0x3040, 0x30ff], [0xac00, 0xac40], [0xfe00, 0xfe0f], [0xff00, 0xffef],
      [0x2600, 0x27bf], [0x1f300, 0x1f3ff],
    ]
    const pool: string[] = []
    for (const [lo, hi] of ranges) for (let c = lo; c <= hi; c++) {
      const s = String.fromCodePoint(c)
      if (!/\p{Cs}|\p{Cn}/u.test(s)) pool.push(s)
    }
    pool.push('\u{E0100}', '͏', '́', '̈', '⃣', 'ẞ', 'Ϲ', 'ϲ')
    // Deterministic pseudo-random strings, so a failure reproduces.
    let seed = 12345
    const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
    const bad: string[] = []
    for (let i = 0; i < 20_000 && bad.length < 5; i++) {
      let s = ''
      const len = 1 + Math.floor(rand() * 6)
      for (let j = 0; j < len; j++) s += pool[Math.floor(rand() * pool.length)]
      const once = n(s)
      if (n(once) !== once) bad.push(`idempotence ${JSON.stringify(s)} → ${JSON.stringify(once)} → ${JSON.stringify(n(once))}`)
      else if (n(s.toUpperCase()) !== once || n(s.toLowerCase()) !== once) bad.push(`case ${JSON.stringify(s)}`)
      else if (n(s.normalize('NFD')) !== once || n(s.normalize('NFC')) !== once) bad.push(`form ${JSON.stringify(s)}`)
    }
    expect(bad).toEqual([])
  }, 60_000)
})

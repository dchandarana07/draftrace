import { describe, expect, it } from 'vitest'
import { decodeStored, encodeStored, unstorable } from '../server/db/storedJson'

/** True when some string or key inside `v` holds what PostgreSQL's jsonb refuses (U+0000, half a surrogate pair). */
const jsonbWouldRefuse = (v: unknown): boolean => {
  if (typeof v === 'string') return unstorable(v)
  if (!v || typeof v !== 'object') return false
  if (Array.isArray(v)) return v.some(jsonbWouldRefuse)
  return Object.entries(v).some(([k, x]) => unstorable(k) || jsonbWouldRefuse(x))
}

describe('jsonb values that read back exactly', () => {
  it('round-trips every string, key and nesting, and leaves storable values untouched', () => {
    const cases: unknown[] = [
      'plain', '', 'a\u0000b', '\ud800', '\udfff', 'x\ud83d', '\ude00y', '😀', '\\u0000', '\\', '\\\\u0041',
      { '~u16': 'x' }, { '~u16': '\u0000' }, { '~~u16': 1, '~u16:k': 2, 'k\u0000': 3, '\ud800': [4] },
      [null, 1, true, 'ok', ['\u0000', { a: '\ud800b' }]],
      { nested: { deeper: [{ t: 'a\u0000', r: '\udc00' }] } },
    ]
    for (const v of cases) {
      const stored = encodeStored(v)
      expect(jsonbWouldRefuse(stored), JSON.stringify(v)).toBe(false)
      expect(decodeStored(JSON.parse(JSON.stringify(stored)))).toEqual(v)
    }
    const clean = { files: { 'a.py': 'x = 1' }, n: [1, 2] }
    expect(encodeStored(clean)).toBe(clean)
    expect(decodeStored(clean)).toBe(clean)
  })

  it('round-trips random text made of the awkward characters', () => {
    let seed = 42
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
    const atoms = ['\u0000', '\ud800', '\udc00', '😀', '\\', 'u', '0', 'a', '~', '~u16', ':', '"']
    for (let i = 0; i < 2000; i++) {
      let s = ''
      for (let k = Math.floor(rnd() * 12); k > 0; k--) s += atoms[Math.floor(rnd() * atoms.length)]
      const v = { [s]: s, list: [s] }
      const stored = encodeStored(v)
      expect(jsonbWouldRefuse(stored)).toBe(false)
      expect(decodeStored(JSON.parse(JSON.stringify(stored)))).toEqual(v)
      expect(unstorable(s)).toBe(/\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s))
    }
  })
})

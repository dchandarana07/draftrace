/**
 * JSON that PostgreSQL's jsonb can always hold, and that reads back exactly as
 * it was written.
 *
 * jsonb refuses two things JavaScript strings may contain: U+0000 and a UTF-16
 * surrogate that is not half of a pair. Both turn up in ordinary coding work: a
 * program that prints "\0", text pasted from a PDF, a change that splits an
 * emoji in two (its two halves are in different changes, each fine in the
 * file). A coding record cannot replace them, because the server replays the
 * edits and the files it rebuilds must equal what the editor holds, character
 * for character. So such a string is stored as a one-key object
 *
 *     { "~u16": "<the string, with \ doubled and each such unit written \uXXXX>" }
 *
 * and turned back into the same string when read. Every other value is stored
 * as it is, so rows written before this existed read unchanged, and SQL that
 * looks inside (`data->>'runId'`) still sees plain values.
 *
 * Object keys get the same treatment: a key that holds such a unit is written
 * "~u16:" + its escaped form, and a key that already starts with "~u16" (or
 * "~~u16"...) gets one more "~" in front, so no stored key or value is ever
 * mistaken for an escaped one. Reversible for every input.
 */
import { customType } from 'drizzle-orm/pg-core'

const MARK = '~u16'
const KEY_MARK = '~u16:'
// U+0000, or a surrogate that is not half of a pair.
// eslint-disable-next-line no-control-regex
const UNSTORABLE = /\0|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
// eslint-disable-next-line no-control-regex
const ESCAPE = /\\|\0|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g
const MARKED_KEY = /^~+u16/

/** True when PostgreSQL text or jsonb would refuse `s`. */
export function unstorable(s: string): boolean {
  return UNSTORABLE.test(s)
}

function escape(s: string): string {
  return s.replace(ESCAPE, (c) => (c === '\\' ? '\\\\' : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`))
}

function unescape(s: string): string {
  return s.replace(/\\(\\|u[0-9a-f]{4})/g, (_, x: string) => (x === '\\' ? '\\' : String.fromCharCode(parseInt(x.slice(1), 16))))
}

function encodeKey(k: string): string {
  if (unstorable(k)) return KEY_MARK + escape(k)
  return MARKED_KEY.test(k) ? '~' + k : k
}

function decodeKey(k: string): string {
  if (k.startsWith(KEY_MARK)) return unescape(k.slice(KEY_MARK.length))
  return k.startsWith('~~') && MARKED_KEY.test(k) ? k.slice(1) : k
}

/** `value` with every string jsonb would refuse replaced by its escaped form. Never mutates `value`. */
export function encodeStored(value: unknown): unknown {
  if (typeof value === 'string') return unstorable(value) ? { [MARK]: escape(value) } : value
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    let out: unknown[] | null = null
    for (let i = 0; i < value.length; i++) {
      const v = encodeStored(value[i])
      if (v !== value[i] && !out) out = value.slice(0, i)
      if (out) out.push(v)
    }
    return out ?? value
  }
  if (value instanceof Date) return value
  const src = value as Record<string, unknown>
  let out: Record<string, unknown> | null = null
  const keys = Object.keys(src)
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    const ek = encodeKey(k)
    const v = encodeStored(src[k])
    if ((ek !== k || v !== src[k]) && !out) {
      out = {}
      for (let j = 0; j < i; j++) out[keys[j]] = src[keys[j]]
    }
    if (out) out[ek] = v
  }
  return out ?? value
}

/** Inverse of encodeStored. Values that were never escaped come back as they are. */
export function decodeStored(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    let out: unknown[] | null = null
    for (let i = 0; i < value.length; i++) {
      const v = decodeStored(value[i])
      if (v !== value[i] && !out) out = value.slice(0, i)
      if (out) out.push(v)
    }
    return out ?? value
  }
  const src = value as Record<string, unknown>
  const keys = Object.keys(src)
  if (keys.length === 1 && keys[0] === MARK && typeof src[MARK] === 'string') return unescape(src[MARK] as string)
  let out: Record<string, unknown> | null = null
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    const dk = decodeKey(k)
    const v = decodeStored(src[k])
    if ((dk !== k || v !== src[k]) && !out) {
      out = {}
      for (let j = 0; j < i; j++) out[keys[j]] = src[keys[j]]
    }
    if (out) out[dk] = v
  }
  return out ?? value
}

/**
 * A jsonb column that stores any JSON value a JavaScript string can hold (see
 * above). Same SQL type as drizzle's `jsonb`, so no migration is involved.
 */
export const storedJsonb = <T = unknown>(name: string) =>
  customType<{ data: T; driverData: string }>({
    dataType: () => 'jsonb',
    toDriver: (value) => JSON.stringify(encodeStored(value)),
    fromDriver: (value) => decodeStored(typeof value === 'string' ? JSON.parse(value) : value) as T,
  })(name)

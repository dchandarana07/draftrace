/**
 * Shared request-input checks. Everything here turns input that PostgreSQL
 * would reject (a non-UUID id → 22P02, U+0000 or an unpaired surrogate inside
 * text/jsonb) into either a clean 400 or a storable value, so malformed input
 * never surfaces as a 500 and pages the error alarm.
 */
import type { Request, Response, NextFunction, Router } from 'express'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value)
}

/** Nonnegative safe integer (a millisecond timestamp, a sequence number). */
export function isSafeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Reject a non-UUID route parameter with a 400 before any handler runs:
 *   requireUuidParams(router, 'id', 'sourceId')
 * Applies to every route on that router that declares the parameter.
 */
export function requireUuidParams(router: Router, ...names: string[]) {
  for (const name of names) {
    router.param(name, (_req: Request, res: Response, next: NextFunction, value: unknown) => {
      if (isUuid(value)) { next(); return }
      res.status(400).json({ error: `invalid ${name}`, code: 'invalid_id' })
    })
  }
}

// U+0000, or a surrogate that is not half of a pair. PostgreSQL text and jsonb
// refuse both (some PDF viewers put NULs on the clipboard).
const UNSTORABLE = /\0|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/**
 * Replace each unstorable UTF-16 code unit with U+FFFD. The replacement is the
 * SAME LENGTH on purpose: document positions in every later recorded step
 * count code units, so deleting the character (the previous behaviour for
 * steps) shifted the server's replay one position away from the student's
 * document, and the replay then skipped steps.
 */
export function storableText(text: string): string {
  UNSTORABLE.lastIndex = 0
  return UNSTORABLE.test(text) ? text.replace(UNSTORABLE, '�') : text
}

/**
 * storableText for every string and object key inside a parsed JSON value.
 * Rewrites IN PLACE (the value is a request body nobody else holds) and
 * iteratively, so a deeply nested body cannot overflow the stack. Applied to
 * steps, snapshots and submitted documents alike, so the three always agree.
 */
export function storableJson<T>(value: T): T {
  if (typeof value === 'string') return storableText(value) as T
  if (!value || typeof value !== 'object') return value
  const pending: object[] = [value]
  while (pending.length) {
    const node = pending.pop()!
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const child = node[i] as unknown
        if (typeof child === 'string') node[i] = storableText(child)
        else if (child && typeof child === 'object') pending.push(child)
      }
      continue
    }
    const record = node as Record<string, unknown>
    for (const key of Object.keys(record)) {
      const child = record[key]
      const cleanKey = storableText(key)
      if (cleanKey !== key) delete record[key]
      if (typeof child === 'string') record[cleanKey] = storableText(child)
      else {
        if (cleanKey !== key) record[cleanKey] = child
        if (child && typeof child === 'object') pending.push(child)
      }
    }
  }
  return value
}

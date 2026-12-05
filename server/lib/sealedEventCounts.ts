/**
 * In-process cache of the submissions list's per-session event counts, for
 * SEALED attempts only (server/routes/instructor.ts GET /sessions).
 *
 * Why it is safe. A submitted attempt takes no more events: the ingest route
 * refuses a session with submittedAt set, under the same row lock submit and
 * the sweeper take (server/routes/sessions.ts requireWritableSession), and
 * nothing updates or deletes single events. The counts read only immutable
 * inputs (source, ts, received_at, and the session's deadline fixed at
 * creation). So once sealed, the counts never change.
 *
 * Belt and braces:
 *  - Only an attempt sealed at least SEAL_SETTLE_MS ago is cached, so a batch
 *    that raced the seal has long committed or been refused.
 *  - The key carries submittedAt, so an attempt whose seal time differs from
 *    the cached one is never served the old entry.
 *  - An unsealed attempt is never read from or written to the cache.
 *  - A deleted attempt (staff deletion removes the session row and, by
 *    cascade, its events) is never in the list query's result, so its entry
 *    cannot surface; it simply ages out of the LRU.
 * Each process has its own cache; a miss just runs the scan, as before.
 */

export type EventCounts = {
  eventCount: number
  pasteCount: number
  lateEvents: number
  lateArrivals: number
  lateStampedArrived: number
}

export const SEAL_SETTLE_MS = 60_000
const MAX_ENTRIES = 50_000

/** Map keeps insertion order: re-inserting on a hit makes it an LRU. */
const cache = new Map<string, EventCounts>()

const sealedMs = (submittedAt: Date | string | null | undefined): number | null => {
  if (submittedAt == null) return null
  const t = new Date(submittedAt).getTime()
  return Number.isFinite(t) ? t : null
}

/** Cache key for a sealed, settled attempt; null when it may not be cached. */
function keyFor(sessionId: string, submittedAt: Date | string | null | undefined, now: number): string | null {
  const t = sealedMs(submittedAt)
  if (t === null || now - t < SEAL_SETTLE_MS) return null
  return `${sessionId}@${t}`
}

/** The cached counts for this attempt, or undefined (unsealed, settling, or not cached). */
export function cachedEventCounts(sessionId: string, submittedAt: Date | string | null | undefined, now = Date.now()): EventCounts | undefined {
  const key = keyFor(sessionId, submittedAt, now)
  if (key === null) return undefined
  const hit = cache.get(key)
  if (!hit) return undefined
  cache.delete(key)
  cache.set(key, hit)
  return hit
}

/** Remember counts read for this attempt; ignored unless it is sealed and settled. */
export function rememberEventCounts(sessionId: string, submittedAt: Date | string | null | undefined, counts: EventCounts, now = Date.now()): void {
  const key = keyFor(sessionId, submittedAt, now)
  if (key === null) return
  cache.delete(key)
  cache.set(key, {
    eventCount: Number(counts.eventCount),
    pasteCount: Number(counts.pasteCount),
    lateEvents: Number(counts.lateEvents),
    lateArrivals: Number(counts.lateArrivals),
    lateStampedArrived: Number(counts.lateStampedArrived),
  })
  while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string)
}

export function clearEventCountCache(): void {
  cache.clear()
}

export function eventCountCacheSize(): number {
  return cache.size
}

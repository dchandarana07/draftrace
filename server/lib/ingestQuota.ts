/**
 * Per-identity bounds on what one caller can make the server store or compute.
 *
 * The rate and capacity refusals are RETRYABLE (429/503): the recorder treats
 * 401/403/404/409 as terminal and stops recording, so a quota that clears with
 * time must never look like one of those to a real student. A limited batch
 * stays in the student's durable queue and is retried on the next tick.
 *
 * Size is never a reason to refuse an event the body parser admitted: the
 * recorder treats a 409 as terminal and retries other refusals, so one
 * refused event would stop that student's recording for good or be re-sent
 * on every tick. An event over the storage budget is stored with its largest
 * embedded images replaced by a visible placeholder (see oversizeImages.ts).
 * The recorder sets aside (keeps in the browser, never uploads) only an event
 * a 413 or an invalid_event 400 proves can never be accepted
 * (src/lib/recorderQuarantine.ts).
 * The one terminal size cap is the per-session event COUNT at the bottom: a
 * full session can never succeed on retry. It answers 409: the recorder stops,
 * the editor locks, and the unsent rows STAY in the browser's durable queue.
 */
import type { Request, Response, NextFunction } from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { sql } from 'drizzle-orm'
import { db } from '../db/client'
import { EVENTS_BODY_LIMIT_BYTES, EVENT_STORE_BYTES } from '../../src/lib/recorderQuarantine'

const byUser = (req: Request) => req.user?.id ?? (req.ip ? ipKeyGenerator(req.ip) : 'unknown')

/** Recorder writes. Normal use is ~35 requests/min (events every 2 s, snapshots
 *  and heartbeats every 30 s); a post-outage drain sends 500-event chunks
 *  back to back. 300/min leaves that headroom and stops floods. */
export const recorderWriteLimiter = rateLimit({
  windowMs: 60_000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: byUser,
  message: { error: 'Too many uploads; they will be retried shortly.', code: 'rate_limited' },
})

/** Opening an assignment and submitting (POST /api/sessions,
 *  /api/sessions/assignment/:id, /:id/submit). Its own budget, apart from
 *  recorderWriteLimiter: a fast typist on a slow link can send hundreds of
 *  event batches a minute, and that traffic must never use up the request
 *  that opens the student's work or hands it in. Honest use is a few a
 *  minute (a reload, a retried Submit); this only stops floods. */
export const attemptControlLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: byUser,
  message: { error: 'Too many requests right now. Wait a moment, then try again.', code: 'rate_limited' },
})

/** Full-replay routes (resume /doc, student export). Each can occupy the shared
 *  worker for seconds; one caller must not starve auto-seal and metrics. */
export const replayLimiter = rateLimit({
  windowMs: 60_000,
  limit: 12,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: byUser,
  message: { error: 'Please wait a moment before reloading again.', code: 'rate_limited' },
})

export const isGuest = (req: Request) => !!req.user?.handle.startsWith('guest-')

/** How many documents one identity may create. Anonymous demo guests get a
 *  handful; real accounts get plenty. */
export const maxSessionsFor = (req: Request) => (isGuest(req) ? 5 : 500)

// The public demo shares a host (and disk) with real student data. Guest writes
// stop when the demo database passes this size; the pilot app is unaffected
// because it has no guests.
const DEMO_DB_MAX_BYTES = Number(process.env.DEMO_DB_MAX_MB ?? 2048) * 1024 * 1024
let sizeCache: { bytes: number; at: number } | null = null
async function databaseBytes(): Promise<number> {
  if (sizeCache && Date.now() - sizeCache.at < 60_000) return sizeCache.bytes
  const result = await db.execute<{ bytes: string }>(sql`select pg_database_size(current_database())::bigint as bytes`)
  sizeCache = { bytes: Number(result.rows[0]?.bytes ?? 0), at: Date.now() }
  return sizeCache.bytes
}

export async function guestCapacityGuard(req: Request, res: Response, next: NextFunction) {
  if (!isGuest(req)) return next()
  try {
    if (await databaseBytes() > DEMO_DB_MAX_BYTES) {
      res.setHeader('Retry-After', '3600')
      res.status(503).json({ error: 'The demo is at capacity right now. Please try again later.', code: 'demo_capacity' })
      return
    }
  } catch {
    // A failed size probe must not block the demo; the database will fail the
    // real write anyway if it is truly unavailable.
  }
  next()
}

/** Test hook. */
export function resetQuotaCaches() { sizeCache = null }

/** Request body limits for the recorder's uploads (server/index.ts). Base
 *  accepted 8 MiB everywhere; /events and /submit take 16 MiB so an image the
 *  browser could not downscale (embedded at its original size) neither fails
 *  the event with a 413 nor makes the document unsubmittable. The body is
 *  buffered and parsed in full, so this is kept modest: anything larger still
 *  gets a 413, and /snapshots (non-terminal on failure) stays at 8 MiB. One
 *  event that no 16 MiB body can carry is sent by the recorder as a stand-in
 *  with its images replaced by the placeholder, or set aside in the browser
 *  (src/lib/recorderQuarantine.ts, which shares this limit). */
export const RECORDER_BODY_BYTES = 8 * 1024 * 1024
export const LARGE_RECORDER_BODY_BYTES = EVENTS_BODY_LIMIT_BYTES
/** Storage budget for one recorded event's steps. Equal to the old body
 *  limit, so every event that was stored before is still stored byte for
 *  byte; only a larger one has its biggest embedded images replaced by a
 *  placeholder (oversizeImages.ts). A submitted document is stored whole. */
export const MAX_EVENT_BYTES = EVENT_STORE_BYTES
/** Events one session may hold. Fast typing is ~5 events a second, so a
 *  million is more than 50 hours of continuous keystrokes in ONE document. */
export const MAX_SESSION_EVENTS = 1_000_000

export const SESSION_EVENT_LIMIT = {
  error: 'This document has reached its recording limit. Recording has stopped; your unsent work is kept in this browser. Please contact your instructor.',
  code: 'session_event_limit',
} as const

/**
 * How many events each recently active session holds, so the cap costs one
 * COUNT per session per process rather than one per two-second batch. The
 * caller reads and updates it under the session's row lock. In-process like
 * the rate limiters: a restart or eviction only means one recount.
 */
export class SessionEventCounts {
  private counts = new Map<string, number>()
  constructor(private readonly maxSessions = 5000) {}

  get(sessionId: string): number | undefined {
    return this.counts.get(sessionId)
  }

  set(sessionId: string, count: number) {
    this.counts.delete(sessionId) // re-insert: Map order is the eviction order
    this.counts.set(sessionId, count)
    if (this.counts.size > this.maxSessions) this.counts.delete(this.counts.keys().next().value!)
  }

  delete(sessionId: string) { this.counts.delete(sessionId) }
}

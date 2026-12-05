// Classifying a provider's 429: is the day gone, or just this minute?
//
// The distinction decides whether the provider cools for five minutes (every
// student sees "unavailable" for that long) or the request simply waits out a
// Retry-After. Getting it wrong in the "daily" direction is the expensive
// mistake: on 2026-08-29 a 5-second shared-pool 429 from OpenRouter (and a
// per-minute one from Gemini, whose message always says "exceeded your
// current quota") was read as "daily quota exhausted" and took Ask AI away
// from a whole class for five minutes while both providers were fine.
//
// So the rule is narrow: only an explicit per-day signal means daily.
//   OpenRouter  "free-models-per-day", "Key limit exceeded (daily limit)"
//   Gemini      "GenerateRequestsPerDayPerProjectPerModel-FreeTier"
// Everything else — "temporarily rate-limited upstream", "per-minute",
// "Rate limit exceeded", "quota" on its own — is a rate 429 and retries.

export type RateLimitKind = 'daily' | 'rate'

const DAILY = /per[-_ ]?day|daily|free-models-per-day/i

export function classifyRateLimit(body: string): RateLimitKind {
  const meta = openRouterMeta(body)
  // OpenRouter labels upstream pools explicitly; trust the label over words.
  if (meta?.limit_source && /shared_pool|per[-_ ]?min|rate/i.test(meta.limit_source) && !DAILY.test(meta.limit_source)) return 'rate'
  return DAILY.test(body) ? 'daily' : 'rate'
}

// How long the provider asked us to wait, in ms (0 = no hint). Sources, in
// order: the Retry-After header, OpenRouter's retry_after_seconds, Gemini's
// retryDelay ("12s") inside the JSON body.
export function retryHintMs(body: string, retryAfterHeader: string | null): number {
  const ra = Number(retryAfterHeader)
  if (Number.isFinite(ra) && ra > 0) return ra * 1000
  const meta = openRouterMeta(body)
  const ors = Number(meta?.retry_after_seconds)
  if (Number.isFinite(ors) && ors > 0) return ors * 1000
  const hinted = /retryDelay"?\s*:\s*"?(\d+(?:\.\d+)?)s/.exec(body)
  if (hinted) return Math.ceil(Number(hinted[1]) * 1000)
  return 0
}

function openRouterMeta(body: string): { limit_source?: string; retry_after_seconds?: number } | null {
  try {
    const j = JSON.parse(body)
    const m = j?.error?.metadata
    return m && typeof m === 'object' ? m : null
  } catch {
    return null
  }
}

/**
 * How many provider requests ONE identity may start per minute, given the
 * global per-minute budget. A third of the budget (never below one): one
 * student's ordinary rapid asking cannot spend the minute the whole class
 * shares, and three identities asking at full speed still leave the global
 * guard as the limit that binds. It is per identity, not per person: anyone
 * who mints fresh quiz identities gets a share for each, so the global
 * rpm/concurrency guard in routes/chat.ts is the real bound on provider spend.
 * Demo guests are pooled into one share (askAiShareKey).
 */
export function perUserAskAiRpm(globalRpm: number): number {
  return Math.max(1, Math.floor(globalRpm / 3))
}

/**
 * The key one identity's share is counted under. Every public-demo guest
 * (`guest-*`, minted by GET /api/demo/try with no name and no roster) counts
 * as ONE identity: minting more guest cookies buys no extra share, so the
 * demo as a whole can never take more than one student's slice of a host it
 * shares with real classes (and, in the AWS compose file, with the pilot's
 * provider key). Quiz identities (`quiz-*`) keep a share each, because each
 * one that uses Ask AI is a separately named attempt in the instructor's
 * roster (see the quiz_only gate in routes/chat.ts).
 */
export const GUEST_ASK_AI_SHARE_KEY = 'guest-pool'
export function askAiShareKey(user: { id: string; handle: string }): string {
  return user.handle.startsWith('guest-') ? GUEST_ASK_AI_SHARE_KEY : user.id
}


/** Sliding one-minute count of provider requests each user started. */
export class UserStartWindow {
  private starts = new Map<string, number[]>()
  constructor(private readonly limit: number, private readonly windowMs = 60_000) {}

  /** 0 when the user may start a request now; otherwise ms until they may.
   *  `reserved` counts requests already admitted under this key that have not
   *  started yet (they will each record a start), so a burst cannot all pass
   *  while nothing is recorded. */
  waitMs(userId: string, now: number, reserved = 0): number {
    const mine = (this.starts.get(userId) ?? []).filter(t => t > now - this.windowMs)
    if (mine.length) this.starts.set(userId, mine); else this.starts.delete(userId)
    if (mine.length + reserved < this.limit) return 0
    return mine.length >= this.limit ? mine[0] + this.windowMs - now : Math.max(1, mine.length ? mine[0] + this.windowMs - now : 1)
  }

  record(userId: string, now: number) {
    const mine = this.starts.get(userId) ?? []
    mine.push(now)
    this.starts.set(userId, mine)
    // Bounded: forget users whose last request left the window.
    if (this.starts.size > 2000) {
      for (const [id, times] of this.starts) if (times[times.length - 1] <= now - this.windowMs) this.starts.delete(id)
    }
  }
}

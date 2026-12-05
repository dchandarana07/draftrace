/**
 * Single-use nonces with an expiry and a hard size bound (OAuth 1.0a replay
 * protection for LTI 1.1 launches). In-process: a restart only forgets nonces
 * whose timestamps the launch check still bounds, and this is one reason the
 * app runs as a single instance.
 *
 * Call claim() only AFTER the request's signature has been verified, so an
 * unauthenticated caller cannot add entries at all.
 */
export class NonceStore {
  private seen = new Map<string, number>() // nonce → expiry epoch-ms
  private sweptAt = 0

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 50_000,
    private readonly sweepEveryMs = 60_000,
  ) {}

  get size() { return this.seen.size }

  private sweep(now: number) {
    for (const [nonce, expiry] of this.seen) if (expiry <= now) this.seen.delete(nonce)
    this.sweptAt = now
  }

  /**
   * 'fresh'    first use; now recorded until it expires
   * 'replayed' already used and not yet expired
   * 'full'     the store holds maxEntries unexpired nonces. Refuse the request:
   *            evicting a live nonce to make room would reopen it to replay.
   */
  claim(nonce: string, now: number): 'fresh' | 'replayed' | 'full' {
    const expiry = this.seen.get(nonce)
    if (expiry !== undefined && expiry > now) return 'replayed'
    if (now - this.sweptAt >= this.sweepEveryMs || this.seen.size >= this.maxEntries) this.sweep(now)
    if (this.seen.size >= this.maxEntries) return 'full'
    this.seen.set(nonce, now + this.ttlMs)
    return 'fresh'
  }
}

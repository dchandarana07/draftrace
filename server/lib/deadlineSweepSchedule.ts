/** What one seal attempt did. 'failed' is transient (worker or database
 *  error); 'incomplete' means the replay ran but skipped recorded steps. */
export type SweepResult = 'sealed' | 'raced' | 'failed' | 'incomplete'

/** Incomplete replays an attempt gets before the sweeper seals what the replay
 *  produced, flagged as mismatched. With the backoff below that is about three
 *  and a half minutes after the first try: long enough for a late drain to
 *  arrive, short enough that the instructor does not see "in progress" for the
 *  rest of the day. The counts live in this process, so a restart starts the
 *  count again; it stays bounded either way. */
export const INCOMPLETE_ATTEMPTS_BEFORE_SEAL = 3

/** Round-robin keyset traversal keeps poison records from occupying every pass. */
export class DeadlineSweepSchedule {
  cursor: string | null = null
  private failures = new Map<string, { attempts: number; retryAt: number }>()
  /** Incomplete replays per attempt. Kept apart from `failures` on purpose: a
   *  transient error must never count toward sealing a lossy document. */
  private incomplete = new Map<string, number>()

  blocked(now: number): string[] {
    return [...this.failures].filter(([, f]) => f.retryAt > now).map(([id]) => id)
  }

  /** True once this attempt has used up its incomplete replays: the next pass
   *  seals the best available document instead of retrying forever. */
  sealIncomplete(id: string): boolean {
    return (this.incomplete.get(id) ?? 0) >= INCOMPLETE_ATTEMPTS_BEFORE_SEAL
  }

  finish(id: string, result: SweepResult, now: number) {
    this.cursor = id
    if (result === 'sealed') this.incomplete.delete(id)
    if (result === 'incomplete') {
      const n = (this.incomplete.get(id) ?? 0) + 1
      this.incomplete.delete(id)
      this.incomplete.set(id, n)
      // Eviction only costs the evicted attempt a recount.
      if (this.incomplete.size > 5000) this.incomplete.delete(this.incomplete.keys().next().value!)
    }
    if (result === 'sealed' || result === 'raced') { this.failures.delete(id); return }
    const attempts = Math.min(6, (this.failures.get(id)?.attempts ?? 0) + 1)
    this.failures.delete(id)
    this.failures.set(id, { attempts, retryAt: now + Math.min(15 * 60_000, 30_000 * 2 ** (attempts - 1)) })
    // Eviction only loses backoff; the cursor still guarantees fair traversal.
    if (this.failures.size > 1000) this.failures.delete(this.failures.keys().next().value!)
  }
}

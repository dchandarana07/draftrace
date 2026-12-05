/**
 * Turns for work that must not all run at once (the summary warm-ups before a seal,
 * lib/codeAttempts.ts warmSummary). DOM- and database-free, so its guarantees are tested with
 * work the test finishes by hand (test/warmQueue.test.ts).
 *
 * Each job says, before it starts, whether it is long (for a warm-up: the record has more
 * events than WARM.longEvents; known from one column, before any replay). Then:
 *
 *  - At most `lanes` jobs run at once, and at most `longLanes` of them are long. With two or
 *    more lanes, `longLanes` is kept below `lanes`, so some lane is never held by long work.
 *  - A free lane goes at once to the oldest waiting job that may run: a short one always, a
 *    long one while fewer than `longLanes` long ones run. A lane is handed over directly in
 *    `release`, so no newcomer takes it first and no waiter is left behind a free lane.
 *  - A job keeps its lane until it ends, and gives it back however it ends (an error too).
 *    It is never paused or asked to give its lane away.
 *
 * What follows (see the tests):
 *  - Short jobs start in the order they came; no later job of either kind starts before one.
 *  - Long jobs start in the order they came among themselves. A later short job can start
 *    before a waiting long one, but only while `longLanes` long ones run, when the long one
 *    could not start anyway; the long one starts the moment a long one ends (that frees a lane
 *    too), unless an older job is waiting. So no later job ever makes a job start later.
 *  - A short job never waits for long work: it waits only for the jobs older than it to start,
 *    and at least `lanes - longLanes` lanes only ever hold short ones.
 *  - Nothing waits for ever: a job waits for the jobs older than it and, when it is long, for
 *    the long ones running; both are finite.
 */
export type QueueLimits = { lanes: number; longLanes: number }

type Waiter = { long: boolean; start: () => void }

export class WarmQueue {
  running = 0
  longRunning = 0
  /** For tests: the most that ran at once, and the most long ones. */
  maxRunning = 0
  maxLongRunning = 0
  private readonly waiting: Waiter[] = []

  /** `limits` is read at every hand-out, so a test may change it between runs. */
  constructor(private readonly limits: QueueLimits) {}

  /** Lanes and the long ones' share, as applied: at least one lane; long work at most all but one of them, and at least one. */
  get applied(): QueueLimits {
    const lanes = Math.max(1, Math.floor(this.limits.lanes))
    const longLanes = lanes === 1 ? 1 : Math.min(lanes - 1, Math.max(1, Math.floor(this.limits.longLanes)))
    return { lanes, longLanes }
  }

  get waitingCount(): number {
    return this.waiting.length
  }

  /** True when a lane is free and some waiting job may take it: never, between calls (see release). */
  get idleLaneWithWaiter(): boolean {
    const { lanes, longLanes } = this.applied
    return this.running < lanes && this.waiting.some((w) => !w.long || this.longRunning < longLanes)
  }

  /** Waits for a lane, runs `work` in it, and gives the lane back however `work` ends. */
  async run<T>(long: boolean, work: () => Promise<T> | T): Promise<T> {
    await new Promise<void>((start) => {
      this.waiting.push({ long, start })
      this.handOut()
    })
    try {
      return await work()
    } finally {
      this.running--
      if (long) this.longRunning--
      this.handOut()
    }
  }

  /** Gives free lanes to the oldest waiting jobs that may run, counting each at once. */
  private handOut(): void {
    const { lanes, longLanes } = this.applied
    while (this.running < lanes) {
      const i = this.waiting.findIndex((w) => !w.long || this.longRunning < longLanes)
      if (i < 0) return
      const [w] = this.waiting.splice(i, 1)
      this.running++
      if (w.long) this.longRunning++
      this.maxRunning = Math.max(this.maxRunning, this.running)
      this.maxLongRunning = Math.max(this.maxLongRunning, this.longRunning)
      w.start()
    }
  }
}

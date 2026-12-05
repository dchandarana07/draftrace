/**
 * The turns warm-ups take before a seal (server/lib/warmQueue.ts), with work the test finishes
 * itself on a clock of its own: no database, no timers, no dependence on how fast this machine is.
 * Each scenario is a list of jobs (arrival time, cost, long or short); `simulate` runs them through
 * the real queue and records when each started and ended, checking the queue's state after every
 * step. The guarantees are then checked against what happened.
 */
import { describe, expect, it } from 'vitest'
import { WarmQueue, type QueueLimits } from '../server/lib/warmQueue'

type Job = { at: number; cost: number; long: boolean; fails?: 'throw' | 'reject' }
type Ran = Job & { i: number; start: number; end: number; outcome: 'ok' | 'error' }

const flush = () => new Promise<void>((r) => setImmediate(r))

/** Runs `jobs` through a WarmQueue on a virtual clock. At one instant, jobs ending go first, then arrivals. */
async function simulate(jobs: Job[], limits: QueueLimits, everyStep?: (q: WarmQueue, now: number) => void): Promise<Ran[]> {
  const q = new WarmQueue(limits)
  const ran: Ran[] = jobs.map((j, i) => ({ ...j, i, start: NaN, end: NaN, outcome: 'ok' }))
  const ends = new Map<number, { end: number; finish: () => void }>()
  const settled: Array<Promise<unknown>> = []
  let now = 0
  const order = ran.slice().sort((a, b) => a.at - b.at || a.i - b.i)
  let next = 0
  const check = () => {
    const { lanes, longLanes } = q.applied
    expect(q.running).toBeLessThanOrEqual(lanes)
    expect(q.longRunning).toBeLessThanOrEqual(longLanes)
    // No lost wake-up: never a free lane while a waiting job may take it.
    expect(q.idleLaneWithWaiter).toBe(false)
    expect(q.running).toBe(ends.size)
    everyStep?.(q, now)
  }
  while (next < order.length || ends.size || q.waitingCount) {
    const nextEnd = Math.min(...[...ends.values()].map((e) => e.end))
    const nextArrival = next < order.length ? order[next].at : Infinity
    // Nothing running and nothing left to arrive, yet jobs wait: a lost wake-up.
    expect(Math.min(nextEnd, nextArrival)).toBeLessThan(Infinity)
    now = Math.min(nextEnd, nextArrival)
    for (const [i, e] of [...ends]) {
      if (e.end !== now) continue
      ends.delete(i)
      ran[i].end = now
      e.finish()
    }
    await flush()
    while (next < order.length && order[next].at === now) {
      const r = order[next++]
      const work = () => {
        r.start = now
        if (r.fails === 'throw' && r.cost === 0) { r.end = now; throw new Error(`job ${r.i}`) }
        return new Promise<number>((resolve, reject) => {
          const finish = () => (r.fails ? reject(new Error(`job ${r.i}`)) : resolve(r.i))
          if (r.cost === 0) { r.end = now; finish() } else ends.set(r.i, { end: now + r.cost, finish })
        })
      }
      settled.push(q.run(r.long, work).then(
        (v) => { expect(v).toBe(r.i); r.outcome = 'ok' },
        (e: Error) => { expect(e.message).toBe(`job ${r.i}`); r.outcome = 'error' },
      ))
    }
    await flush()
    // A job with no cost ends as it starts: let it give its lane back before the step is checked.
    await flush()
    check()
  }
  await Promise.all(settled)
  expect(q.running).toBe(0)
  expect(q.longRunning).toBe(0)
  for (const r of ran) {
    expect(r.start).toBeGreaterThanOrEqual(r.at)
    expect(r.outcome).toBe(r.fails ? 'error' : 'ok')
  }
  return ran
}

/** Later arrivals (by arrival time, then list order) that started before `r`. */
const overtakenBy = (ran: Ran[], r: Ran, kind?: boolean) =>
  ran.filter((x) => (x.at > r.at || (x.at === r.at && x.i > r.i)) && x.start < r.start && (kind === undefined || x.long === kind)).length
const older = (a: Ran, b: Ran) => a.at < b.at || (a.at === b.at && a.i < b.i)
const runningAt = (ran: Ran[], t: number, long: boolean) => ran.filter((x) => x.long === long && x.start <= t && t < x.end).length

/** The scheduling rules, checked against a finished run. */
function expectRules(ran: Ran[], limits: QueueLimits) {
  const { longLanes } = new WarmQueue(limits).applied
  for (const x of ran) {
    // Short jobs: nothing that came later starts first.
    if (!x.long) expect(overtakenBy(ran, x)).toBe(0)
    // Long jobs: no later long one starts first.
    else expect(overtakenBy(ran, x, true)).toBe(0)
    // Whenever a job starts while an older one keeps waiting, the older one is long and could not
    // run: as many long ones as may run were running.
    for (const w of ran) {
      if (!older(w, x) || !(w.at <= x.start && w.start > x.start)) continue
      expect(w.long).toBe(true)
      expect(runningAt(ran, x.start, true)).toBe(longLanes)
    }
  }
}

/** A small seeded generator, so a failing case can be run again. */
function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const TWO: QueueLimits = { lanes: 2, longLanes: 1 }

describe('warm-up turns (WarmQueue)', () => {
  it('a cheap submit behind two heavy ones starts at once; a plain first-come queue made it wait for a whole heavy one', async () => {
    const jobs: Job[] = [{ at: 0, cost: 70, long: true }, { at: 0, cost: 70, long: true }, { at: 1, cost: 1, long: false }]
    const ran = await simulate(jobs, TWO)
    expect(ran[2]).toMatchObject({ start: 1, end: 2 })
    // The second heavy one starts the moment the first ends.
    expect(ran[1].start).toBe(70)
    expectRules(ran, TWO)
    // The same jobs with no long/short distinction (first come, first served, two lanes): the cheap one waits 69.
    const fifo = await simulate(jobs.map((j) => ({ ...j, long: false })), TWO)
    expect(fifo[2].start - fifo[2].at).toBe(69)
  })

  it('a stream of short submits never keeps a long one waiting beyond the long ones before it', async () => {
    // Shorts keep coming (cost 1, every 1.25: two lanes would never be idle long); five longs (cost 20) come early.
    const jobs: Job[] = [
      ...Array.from({ length: 5 }, (_, k) => ({ at: k, cost: 20, long: true })),
      ...Array.from({ length: 100 }, (_, k) => ({ at: 0.5 + k * 1.25, cost: 1, long: false })),
    ]
    const ran = await simulate(jobs, TWO)
    expectRules(ran, TWO)
    const longs = ran.filter((r) => r.long)
    // Each long starts the moment the one before it ends: shorts that started meanwhile delayed none.
    expect(longs.map((r) => r.start)).toEqual([0, 20, 40, 60, 80])
    // And no short one waited: the lane kept for short work was always free when one came.
    expect(Math.max(...ran.filter((r) => !r.long).map((r) => r.start - r.at))).toBe(0)
  })

  it('ten equal records queued one after another start in that order and end in that order (round-7 case)', async () => {
    for (const long of [true, false]) {
      const ran = await simulate(Array.from({ length: 10 }, (_, k) => ({ at: k * 0.01, cost: 5, long })), TWO)
      expectRules(ran, TWO)
      const byStart = ran.slice().sort((a, b) => a.start - b.start || a.i - b.i).map((r) => r.i)
      const byEnd = ran.slice().sort((a, b) => a.end - b.end || a.i - b.i).map((r) => r.i)
      expect(byStart).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
      expect(byEnd).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
      for (const r of ran) expect(overtakenBy(ran, r)).toBe(0)
    }
  })

  it('work that throws or rejects gives its lane back, and the next in line starts', async () => {
    const jobs: Job[] = [
      { at: 0, cost: 0, long: false, fails: 'throw' },
      { at: 0, cost: 3, long: true, fails: 'reject' },
      { at: 0, cost: 2, long: false },
      { at: 0, cost: 2, long: true },
      { at: 0, cost: 1, long: false, fails: 'reject' },
    ]
    const ran = await simulate(jobs, TWO)
    expectRules(ran, TWO)
    expect(ran.map((r) => r.outcome)).toEqual(['error', 'error', 'ok', 'ok', 'error'])
    expect(ran[3].start).toBe(3)
  })

  it('holds the rules on random mixes of arrivals, costs and failures, whatever the lanes', async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed)
      const limits: QueueLimits = { lanes: 1 + Math.floor(r() * 4), longLanes: 1 + Math.floor(r() * 3) }
      const jobs: Job[] = Array.from({ length: 40 + Math.floor(r() * 40) }, () => {
        const long = r() < 0.3
        const f = r()
        return {
          at: Math.floor(r() * 60),
          cost: long ? 5 + Math.floor(r() * 30) : Math.floor(r() * 4),
          long,
          ...(f < 0.05 ? { fails: 'throw' as const } : f < 0.1 ? { fails: 'reject' as const } : {}),
        }
      })
      // A synchronous throw happens before the work returns a promise: cost 0 there.
      for (const j of jobs) if (j.fails === 'throw') j.cost = 0
      let most = 0
      const ran = await simulate(jobs, limits, (q) => { most = Math.max(most, q.running) })
      const applied = new WarmQueue(limits).applied
      expect(most).toBeLessThanOrEqual(applied.lanes)
      if (applied.lanes > 1) expectRules(ran, limits)
      else {
        // One lane: nothing is set aside, and it is first come, first served.
        for (const x of ran) expect(overtakenBy(ran, x)).toBe(0)
      }
    }
  }, 60_000)

  it('keeps a lane for short work: long work never holds every lane', async () => {
    const limits = { lanes: 3, longLanes: 5 }
    expect(new WarmQueue(limits).applied).toEqual({ lanes: 3, longLanes: 2 })
    expect(new WarmQueue({ lanes: 1, longLanes: 1 }).applied).toEqual({ lanes: 1, longLanes: 1 })
    const ran = await simulate(Array.from({ length: 6 }, (_, k) => ({ at: 0, cost: 10 + k, long: true })), limits, (q) => {
      expect(q.longRunning).toBeLessThanOrEqual(2)
    })
    expectRules(ran, limits)
  })
})

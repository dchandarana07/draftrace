/**
 * Delivers work an earlier page load left unsent, before this page claims
 * the attempt.
 *
 * The events were made under the writer token stored with them. While that
 * token is still the attempt's writer (nobody opened the attempt elsewhere
 * since), the server accepts them exactly as it would have then. Sending
 * them first, with that token, and only then claiming, means a claim whose
 * reply is lost on a bad network cannot orphan them: `resume()` after the
 * claim would have to discard them, because the claim changed the writer.
 *
 * Outcomes: delivered (all, or the part that continues where the server
 * stopped, when local storage lost some in between); dropped because the
 * attempt moved on elsewhere or the server refused them; sealed; the time
 * is over; or staff deleted the attempt (the stored events are then cleared:
 * they can never be delivered, and they belong to no other attempt). While the server cannot be reached this keeps trying and reports
 * that it is waiting.
 *
 * DOM-free: the Recorder does the sending.
 */
import type { CodeEvent } from '../../../src/lib/code/protocol'
import { Recorder, type RecorderStore, type RecorderTransport, type RunOutput } from '../../../src/lib/code/recorder'

/** Why stored events were not added: the attempt continued elsewhere, the server refused them,
 *  or they do not continue where the server's record stops (some were lost locally). */
export type DropReason = 'elsewhere' | 'refused' | 'gap'

export type DrainResult =
  | { outcome: 'none' }
  | { outcome: 'delivered'; count: number; dropped: number }
  | { outcome: 'discarded'; count: number; why: DropReason; reason: string | null }
  | { outcome: 'sealed' }
  | { outcome: 'closed'; count: number; reason: string | null }
  | { outcome: 'deleted' }

export function drainStored(opts: {
  stored: { events: CodeEvent[]; writer: string | null; runs?: RunOutput[] }
  serverLastSeq: number
  transport: RecorderTransport
  store: RecorderStore & { clear(): Promise<void> }
  /** Called while delivery waits on the network ('offline' or 'signed-out'). */
  onWaiting?: (state: string) => void
}): Promise<DrainResult> {
  const later = opts.stored.events.filter((e) => e.seq > opts.serverLastSeq).sort((a, b) => a.seq - b.seq)
  const unique = later.filter((e, i) => i === 0 || e.seq !== later[i - 1].seq)
  const dropAcked = () => opts.store.dropThrough(opts.serverLastSeq).catch(() => undefined)
  const runs = opts.stored.runs ?? []
  if (unique.length === 0 && (runs.length === 0 || !opts.stored.writer)) return dropAcked().then(() => ({ outcome: 'none' }))
  const discard = async (why: DropReason, reason: string | null): Promise<DrainResult> => {
    await opts.store.clear().catch(() => undefined)
    return { outcome: 'discarded', count: unique.length, why, reason }
  }
  if (!opts.stored.writer) return discard('elsewhere', null)
  // The part that continues exactly where the server stopped. Anything after a hole cannot be applied.
  let prefix = 0
  while (prefix < unique.length && unique[prefix].seq === opts.serverLastSeq + 1 + prefix) prefix++
  const deliver = unique.slice(0, prefix)
  const dropped = unique.length - prefix
  if (deliver.length === 0 && runs.length === 0) return discard('gap', null)
  void dropAcked()

  return new Promise<DrainResult>((resolve) => {
    let settled = false
    const end = (then: () => Promise<DrainResult>) => {
      if (settled) return
      settled = true
      recorder.dispose()
      // Its last store writes land before anything else uses the store.
      void recorder.whenStored().then(then).then(resolve)
    }
    const check = (r: Recorder) => {
      if (settled) return
      if (r.state === 'sealed') return end(async () => ({ outcome: 'sealed' }))
      if (r.state === 'closed') return end(async () => ({ outcome: 'closed', count: r.unsent, reason: r.reason }))
      if (r.state === 'superseded') return end(() => discard('elsewhere', r.reason))
      if (r.state === 'broken') return end(() => discard('refused', r.reason))
      if (r.state === 'deleted') return end(async () => { await opts.store.clear().catch(() => undefined); return { outcome: 'deleted' } })
      if (r.unsent === 0 && r.unsentRuns === 0) {
        return end(async () => {
          if (dropped) await opts.store.clear().catch(() => undefined)
          return deliver.length || dropped ? { outcome: 'delivered', count: deliver.length, dropped } : { outcome: 'none' }
        })
      }
      opts.onWaiting?.(r.state)
    }
    const recorder: Recorder = new Recorder({
      writer: opts.stored.writer as string,
      lastSeq: opts.serverLastSeq,
      pending: deliver,
      pendingRuns: runs,
      transport: opts.transport,
      store: opts.store,
      onChange: (r) => check(r),
      idleMs: 0,
    })
  })
}

type Stored = { events: CodeEvent[]; writer: string | null; runs?: RunOutput[] }

/**
 * drainStored, looked at again: a write the last page load started can finish only after the
 * first load of the store. So after each delivery the store is read again and what continues
 * the record is sent too, at most `looks` times, all before the claim (after it, events from
 * the old writer can no longer be sent). Stops at the first sealed or closed answer, or when
 * `stop()` says this page has stopped (another tab took over).
 *
 * Returns the last answer, the server's lastSeq as far as this page delivered, and how many
 * stored events could not be added (with the answer that dropped them, for the student's notice).
 */
export async function drainAll(opts: {
  first: Stored
  serverLastSeq: number
  transport: RecorderTransport
  store: RecorderStore & { clear(): Promise<void>; load(): Promise<Stored> }
  onWaiting?: (state: string) => void
  stop?: () => boolean
  looks?: number
}): Promise<{ last: DrainResult; serverLastSeq: number; lost: number; lostIn: DrainResult | null; stopped: boolean }> {
  let stored = opts.first
  let serverLastSeq = opts.serverLastSeq
  let lost = 0
  let lostIn: DrainResult | null = null
  const looks = opts.looks ?? 3
  for (let look = 1; ; look++) {
    const last = await drainStored({ stored, serverLastSeq, transport: opts.transport, store: opts.store, onWaiting: opts.onWaiting })
    if (opts.stop?.()) return { last, serverLastSeq, lost, lostIn, stopped: true }
    if (last.outcome === 'sealed' || last.outcome === 'closed' || last.outcome === 'deleted') return { last, serverLastSeq, lost, lostIn, stopped: false }
    const n = last.outcome === 'discarded' ? last.count : last.outcome === 'delivered' ? last.dropped : 0
    if (n) { lost += n; lostIn = last }
    if (last.outcome === 'delivered') serverLastSeq += last.count
    if (look >= looks) return { last, serverLastSeq, lost, lostIn, stopped: false }
    stored = await opts.store.load()
    if (!stored.events.some((e) => e.seq > serverLastSeq)) return { last, serverLastSeq, lost, lostIn, stopped: false }
  }
}

/**
 * After the claim: every row still in the store goes (it was made under the old writer and
 * cannot follow the claim), and the count of those the server does not have (past
 * `claimedLastSeq`) is returned, so the student is told rather than the rows going silently.
 */
export async function dropLeftovers(store: RecorderStore & { load(): Promise<Stored> }, claimedLastSeq: number): Promise<number> {
  const left = await store.load().then((x) => x.events.filter((e) => e.seq > claimedLastSeq).length, () => 0)
  await store.dropThrough(Number.MAX_SAFE_INTEGER).catch(() => undefined)
  return left
}

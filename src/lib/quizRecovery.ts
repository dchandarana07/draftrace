import type { PendingEvent } from '../db/dexie'
import { notifyImageNotice, reportImagesNotStored } from '../editor/imageNotices'
import {
  contentRefusal, eventBytes, eventShapeProblem, exceedsBody, isRequestTimeout, MIN_POST_BYTE_BUDGET, notifySetAside,
  provablyTooLarge, quarantineKey, setAsideMarker, SLOW_LINK_TIMEOUTS_BEFORE_STAND_IN, standInFor, standInForSlowLink,
  type SetAsideReason,
} from './recorderQuarantine'
import { nextClientSeq, recorderNow } from './recorderClock'
import { isSetAsideMarker } from './sessionMetrics'

const BOUNDED_TIMEOUT_MESSAGE = 'Recovery timed out. Retry when connected.'
const timedOut = (err: unknown) => isRequestTimeout(err) || (err as Error | null)?.message === BOUNDED_TIMEOUT_MESSAGE

/** Bound every recovery wait, including browsers with a wedged IndexedDB. */
export async function bounded<T>(work: Promise<T>, ms = 8_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(BOUNDED_TIMEOUT_MESSAGE)), ms)
    })])
  } finally { clearTimeout(timer) }
}

export function removeAcknowledged<T extends { ev: { clientSeq: number } }>(buffer: T[], sent: T[]): T[] {
  const ids = new Set(sent.map(i => i.ev.clientSeq))
  return buffer.filter(i => !ids.has(i.ev.clientSeq))
}

/** A backup is not a replay checkpoint. Drain its durable steps before asking
 * the server for a base; never replay an unknown subset on top of a snapshot.
 * Local backups are preserved for recovery, not silently promoted to truth. */
export async function recoverQuizBase(deps: {
  read: () => Promise<PendingEvent[]>
  post: (events: PendingEvent['ev'][]) => Promise<unknown>
  remove: (ids: number[]) => Promise<unknown>
  doc: () => Promise<{ content: unknown }>
  /** Move rows out of the session's queue, kept in this browser (see
   *  quarantineKey). Defaults to re-keying them in db.pending. */
  quarantine?: (ids: number[], reason: SetAsideReason) => Promise<unknown>
}): Promise<unknown> {
  const rows = await bounded(deps.read())
  // An earlier visit can leave a row the server will refuse on every attempt
  // (malformed, or too large for any request). Throwing on it used to stop
  // recovery on every reload: the student was locked out of the document for
  // good. Such a row is never posted and never deleted: it is RE-KEYED out of
  // the session's queue (kept in this browser), exactly as the live recorder
  // does, so the next open does not meet it again. A row too large for any
  // request that holds images is posted as a stand-in with the images
  // replaced by the server's placeholder; once the server accepts the
  // stand-in, the original is re-keyed the same way. See
  // src/lib/recorderQuarantine.ts. Any other failure still throws (retry):
  // the rows stay under the session and the next attempt sends them.
  const sessionId = rows[0]?.sessionId
  const quarantine = deps.quarantine ?? (async (ids: number[], reason: SetAsideReason) => {
    const { db } = await import('../db/dexie')
    await Promise.all(ids.map((id) => db.pending.update(id, { sessionId: quarantineKey(sessionId!, reason) })))
  })
  // Set-aside rows the student is told about. `moved` rows are out of the
  // queue, so no later attempt counts them again: announced even when the
  // drain or the document fetch then fails (the retry would not see them, so
  // the notice would be lost). `stuck`
  // rows could not be re-keyed and will be met again on a retry: announced
  // only once this attempt succeeded, so a retry cannot count them twice.
  let moved = 0, stuck = 0
  // A row set aside as too large or malformed leaves a marker on the server
  // (setAsideMarker), so the instructor's report shows the gap. It is posted
  // BEFORE the row leaves the queue: until the server holds it, the row
  // itself is the durable record, and a failed post (offline) fails this
  // attempt as any other row would, so the next one posts it. A marker the
  // server refuses for its content (it is tiny and well formed, so only an
  // odd proxy would) is given up: the row is still set aside, never retried
  // forever.
  const position = new Map(rows.map((r, i) => [r, i] as const))
  const postMarker = async (row: PendingEvent, reason: 'too_large' | 'invalid'): Promise<void> => {
    const at = position.get(row) ?? -1
    const before = at > 0 ? rows[at - 1].ev.ts : NaN
    const marker = setAsideMarker(row.ev, reason, Number.isSafeInteger(before) && before >= 0 ? before : recorderNow(), nextClientSeq)
    try {
      await bounded(Promise.resolve(deps.post([marker])), 20_000)
      linkWorks = true
    } catch (err) {
      if (!contentRefusal(err)) throw err
      console.warn('[recovery] the server refused the marker for a set-aside event', err)
    }
  }
  const setRowAside = async (row: PendingEvent, reason: SetAsideReason): Promise<void> => {
    if (reason !== 'images' && !isSetAsideMarker(row.ev)) await postMarker(row, reason)
    let ok = row.id !== undefined
    if (ok) {
      try { await bounded(Promise.resolve(quarantine([row.id!], reason))) } catch (err) {
        ok = false
        console.warn('[recovery] could not move an unsendable event out of the queue', err)
      }
    }
    console.warn('[recovery] kept one event in this browser', reason, row.ev.clientSeq)
    if (reason === 'images') return // the image notice covers it
    if (ok) moved += 1
    else stuck += 1
  }
  // Slow uplinks: a group too big to finish in the request timeout is split
  // and the halves sent on their own, and a lone row with images that still
  // cannot finish is sent as a placeholder stand-in (original kept here).
  // Both only once the server is known to answer (something was accepted in
  // this drain, or one small read succeeded): that is the evidence that the
  // link works and the batch is just too big for it. Without it the drain
  // fails as before (retry later), so a dead link still fails quickly.
  let linkWorks = false, probed = false
  const serverAnswers = async (): Promise<boolean> => {
    if (linkWorks || probed) return linkWorks
    probed = true
    // The document read is small next to an image batch; its answer is
    // discarded (the real one is read after every row has been sent).
    try { await bounded(deps.doc(), 20_000); linkWorks = true } catch { /* no evidence */ }
    return linkWorks
  }
  // Lone-row timeouts so far, per row. One timeout can be a congested
  // moment rather than a slow link: like the live recorder, a figure is
  // swapped for the placeholder only after SLOW_LINK_TIMEOUTS_BEFORE_STAND_IN
  // of them; before that it is sent whole again.
  const loneTimeouts = new Map<PendingEvent, number>()
  const sendRows = async (group: PendingEvent[]): Promise<void> => {
    let res: unknown
    try {
      res = await bounded(deps.post(group.map(r => r.ev)), 20_000)
    } catch (err) {
      if (timedOut(err)) {
        const bytes = group.reduce((n, r) => n + eventBytes(r.ev), 0)
        if (bytes <= MIN_POST_BYTE_BUDGET) throw err // small: the link, not the size
        if (!(await serverAnswers())) throw err
        if (group.length > 1) {
          const mid = Math.ceil(group.length / 2)
          await sendRows(group.slice(0, mid)); await sendRows(group.slice(mid))
          return
        }
        const standIn = standInForSlowLink(group[0].ev)
        if (!standIn) throw err
        const seen = (loneTimeouts.get(group[0]) ?? 0) + 1
        loneTimeouts.set(group[0], seen)
        if (seen < SLOW_LINK_TIMEOUTS_BEFORE_STAND_IN) { await sendRows(group); return }
        await sendStandIn(group[0], standIn)
        return
      }
      const refused = contentRefusal(err)
      if (!refused) throw err
      if (group.length > 1) {
        const mid = Math.ceil(group.length / 2)
        await sendRows(group.slice(0, mid)); await sendRows(group.slice(mid))
        return
      }
      const bytes = eventBytes(group[0].ev)
      if (refused === 'too_large' && !provablyTooLarge(bytes)) throw err
      if (refused === 'too_large') {
        const standIn = standInFor(group[0].ev, bytes)
        if (standIn) { await sendStandIn(group[0], standIn); return }
      }
      await setRowAside(group[0], refused)
      return
    }
    // Events from a closed tab (sent only by beacon, whose answer nobody
    // read) are answered here: tell the student about any image the server
    // stored as a placeholder. Never throws.
    linkWorks = true
    reportImagesNotStored(res, { recovered: true })
    await bounded(deps.remove(group.flatMap(r => r.id === undefined ? [] : [r.id])))
  }
  // Only the stand-in travels. The original row is kept in this browser,
  // re-keyed once the server holds the stand-in (same clientSeq).
  const sendStandIn = async (row: PendingEvent, standIn: { ev: PendingEvent['ev']; imagesOmitted: number }) => {
    try {
      await bounded(deps.post([standIn.ev]), 20_000)
    } catch (err) {
      // Refused for its content too (a proxy limit below the stand-in's
      // size, say): set the row aside, as for any unsendable row. Any other
      // failure (timeout, 5xx) throws: the row stays and is retried.
      if (!contentRefusal(err)) throw err
      await setRowAside(row, 'too_large')
      return
    }
    linkWorks = true
    notifyImageNotice({ kind: 'not-stored', count: standIn.imagesOmitted, recovered: true })
    await setRowAside(row, 'images')
  }
  // A small byte-bounded batch also handles image events without a huge POST.
  let batch: PendingEvent[] = [], bytes = 0
  const send = async () => {
    if (!batch.length) return
    await sendRows(batch)
    batch = []; bytes = 0
  }
  try {
    for (const row of rows) {
      if (eventShapeProblem(row.ev)) {
        // The rows before it go first, so its marker follows them.
        await send()
        await setRowAside(row, 'invalid')
        continue
      }
      const size = eventBytes(row.ev)
      if (exceedsBody(size)) {
        await send()
        const standIn = standInFor(row.ev)
        if (standIn) await sendStandIn(row, standIn)
        else await setRowAside(row, 'too_large')
        continue
      }
      if (batch.length && (batch.length >= 200 || bytes + size > 3_500_000)) await send()
      batch.push(row); bytes += size
    }
    await send()
  } finally {
    if (moved && sessionId) notifySetAside(sessionId, moved, true)
  }
  const content = (await bounded(deps.doc(), 20_000)).content
  if (stuck && sessionId) notifySetAside(sessionId, stuck, true)
  return content
}

/**
 * Keep a copy of this browser's local document before the server's version
 * replaces it, under `${prefix}-${time}`. Every earlier copy is kept: each
 * one is the document as it stood at an open where it differed from the
 * server's, and the editor then loaded the server's version, so a later copy
 * does not hold an earlier one's text and may be the only copy of it. Best
 * effort: an identical newest copy is not written again (an unchanged
 * mismatch would otherwise add one full copy, images included, on every
 * open), and a full or blocked storage never throws: the caller still offers
 * the same copy for download. Only when storage is full are this document's
 * own oldest copies removed, one at a time and only as many as the new copy
 * needs (never the newest); if it still does not fit they are put back.
 * Returns whether the copy is in storage.
 */
export function archiveLocalCopy(prefix: string, raw: string, now = Date.now()): boolean {
  try {
    const mine: Array<{ key: string; at: number }> = []
    for (let i = 0; i < (localStorage.length ?? 0); i++) {
      const key = localStorage.key(i)
      if (!key || !key.startsWith(`${prefix}-`)) continue
      const rest = key.slice(prefix.length + 1)
      if (/^\d+$/.test(rest)) mine.push({ key, at: Number(rest) })
    }
    mine.sort((a, b) => a.at - b.at)
    const newest = mine[mine.length - 1]
    if (newest && localStorage.getItem(newest.key) === raw) return true
    const key = `${prefix}-${Math.max(now, (newest?.at ?? 0) + 1)}`
    try {
      localStorage.setItem(key, raw)
    } catch (full) {
      // Storage full: make room from this document's own oldest copies, one
      // at a time, keeping the newest. They can be the only stored copy of
      // what they hold, so on a final failure they are put back (they fitted
      // a moment ago) and nothing is lost for nothing.
      const removed: Array<{ key: string; value: string | null }> = []
      for (const old of mine.slice(0, Math.max(0, mine.length - 1))) {
        removed.push({ key: old.key, value: localStorage.getItem(old.key) })
        try { localStorage.removeItem(old.key) } catch { /* keep going */ }
        try {
          localStorage.setItem(key, raw)
          return true
        } catch { /* still full: try the next oldest */ }
      }
      for (const old of removed) {
        if (old.value === null) continue
        try { localStorage.setItem(old.key, old.value) } catch { /* keep going */ }
      }
      throw full
    }
    return true
  } catch (err) {
    console.warn('[recovery] could not keep a local copy in this browser', err)
    return false
  }
}

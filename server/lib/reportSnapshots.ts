/**
 * Which stored snapshots the instructor report loads (GET
 * /api/instructor/sessions/:id), and how big it may get.
 *
 * The editor posted a full snapshot every 30 s even when nothing changed, so
 * an idle open editor stored the same document again and again, embedded
 * images included. A snapshot is left out of the report when it is
 * redundant in the strictest sense: its content is identical to the last
 * snapshot kept AND no event lies between the two. The replay base and every
 * checkpoint (src/lib/replayBase.ts: a snapshot is the document after every
 * event at or before its ts) are then the same with or without it, so the
 * report reads the same. Nothing is deleted: the raw export keeps every row.
 */

export type SnapshotMeta = { id: string; ts: number; hash: string; bytes: number }

/** Above this much snapshot JSON (after dropping the redundant copies) the
 *  report is refused with a clear message instead of failing as a V8
 *  RangeError 500, or holding hundreds of MB in the API process. */
export const MAX_REPORT_SNAPSHOT_BYTES = 256 * 1024 * 1024

export const REPORT_TOO_LARGE = {
  code: 'report_too_large',
  error: 'This report is too large to load. The recorded data is kept; nothing was deleted.',
} as const

/** Number of sorted timestamps t with lo < t <= hi. */
function countBetween(sorted: number[], lo: number, hi: number): number {
  const upper = (x: number) => {
    let a = 0
    let b = sorted.length
    while (a < b) {
      const m = (a + b) >>> 1
      if (sorted[m] <= x) a = m + 1
      else b = m
    }
    return a
  }
  return Math.max(0, upper(hi) - upper(lo))
}

/**
 * The snapshots to load, in the order given (ts order). `eventTs` are the
 * session's event timestamps; they are sorted here.
 */
export function snapshotsToKeep(metas: SnapshotMeta[], eventTs: number[]): { keep: SnapshotMeta[]; dropped: number; bytes: number } {
  const ts = [...eventTs].map(Number).sort((a, b) => a - b)
  const keep: SnapshotMeta[] = []
  let bytes = 0
  for (const m of metas) {
    const last = keep[keep.length - 1]
    if (last && last.hash === m.hash && Number(last.bytes) === Number(m.bytes) && Number(m.ts) >= Number(last.ts) && countBetween(ts, Number(last.ts), Number(m.ts)) === 0) continue
    keep.push(m)
    bytes += Number(m.bytes)
  }
  return { keep, dropped: metas.length - keep.length, bytes }
}

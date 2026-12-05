/**
 * One channel for image notices, so every way an image arrives (paste, drop,
 * the toolbar button) and the server's answer to an upload reach the same
 * calm toast (ImageNoticeToast) in the student editor and the quiz.
 *
 * Nothing here may throw into its caller: reportImagesNotStored is meant to
 * run inside the recorder's flush, where a throw would look like a failed
 * upload and be retried forever.
 */

export type ImageNotice =
  /** Not inserted at all; the reason picks the advice. */
  | { kind: 'refused'; reason: 'cannot-shrink' | 'too-large' | 'unreadable'; bytes?: number }
  /** Inserted, but at a lower quality than usual to fit the size cap. */
  | { kind: 'reduced' }
  /** The server kept a placeholder instead of the image in the record.
   *  `recovered`: reported while recovering a previous visit's unsent work,
   *  so the page (rebuilt from the record) shows the placeholder too. */
  | { kind: 'not-stored'; count: number; recovered?: boolean }

type Listener = (n: ImageNotice) => void
const listeners = new Set<Listener>()
/** A "not stored" notice that arrived while nothing was listening: a recovery
 *  drain on page load can hear from the server before the toast mounts. Held
 *  (added up) and handed to the next subscriber, so the student is still told. */
let held: Extract<ImageNotice, { kind: 'not-stored' }> | null = null

export function subscribeImageNotices(fn: Listener): () => void {
  listeners.add(fn)
  if (held) {
    const n = held
    held = null
    try { fn(n) } catch (err) { console.warn('[imageNotices] listener failed', err) }
  }
  return () => { listeners.delete(fn) }
}

export function notifyImageNotice(n: ImageNotice): void {
  if (listeners.size === 0) {
    // Refusals and reductions answer something the student just did in the
    // editor, where the toast is mounted; only the server's answer can come
    // early, and it is the one that must not be lost.
    if (n.kind === 'not-stored') held = { kind: 'not-stored', count: (held?.count ?? 0) + n.count, recovered: !!(held?.recovered || n.recovered) }
    return
  }
  for (const fn of [...listeners]) {
    try { fn(n) } catch (err) { console.warn('[imageNotices] listener failed', err) }
  }
}

/** Read `imagesNotStored` (one entry per event) and `imagesNotStoredCount`
 *  (images in all; newer servers) from a POST /events response — both
 *  optional, older servers omit them — and tell the student once per
 *  response. `recovered`: the response answers a recovery drain (see
 *  ImageNotice). */
export function reportImagesNotStored(response: unknown, opts: { recovered?: boolean } = {}): void {
  try {
    if (!response || typeof response !== 'object') return
    const { imagesNotStored: list, imagesNotStoredCount: total } = response as { imagesNotStored?: unknown; imagesNotStoredCount?: unknown }
    const events = Array.isArray(list) ? list.length : 0
    const images = typeof total === 'number' && Number.isSafeInteger(total) && total > 0 ? total : 0
    const count = Math.max(events, images)
    if (count > 0) notifyImageNotice(opts.recovered ? { kind: 'not-stored', count, recovered: true } : { kind: 'not-stored', count })
  } catch { /* never break the caller */ }
}

/**
 * Poison events: what the recorder does with an event the server can never
 * accept, so that one event cannot stop a student's whole recording.
 *
 * The recorder retries every non-terminal refusal at the head of its queue.
 * That is right for an outage, and wrong for an event that will be refused
 * on every retry: an undo that restores several large images (one event
 * bigger than any request body), or an event the server rejects as
 * malformed. Before this, such an event was retried every tick forever,
 * every later keystroke stayed queued behind it, and Submit could never
 * finish its drain.
 *
 * Rules, in order:
 *  1. Only a refusal that is provably about the event acts on it: a 413
 *     (request too large) or a 400 carrying the server's `invalid_event`
 *     code. A 400 or 413 about anything else (a proxy's header limit, a
 *     413 on a batch of small events) is retried as before.
 *  2. A batch refused that way is split until the refused event is alone.
 *  3. An event too large for any request that carries embedded images is
 *     sent as a stand-in with the SAME clientSeq and its largest images
 *     swapped for the server's own "image not stored" placeholder, exactly
 *     what the server does for an event between its storage budget and its
 *     body limit (server/lib/oversizeImages.ts). Every node stays where it
 *     was, so every later step still applies and the replay is unchanged.
 *     Images are swapped until the stand-in is no bigger than an ordinary
 *     upload (STAND_IN_TARGET_BYTES), so a slow link can carry it. Once the
 *     stand-in has taken its place (live: it has its own durable row;
 *     recovery: the server accepted it), the original is re-keyed as in
 *     rule 4 (reason 'images') and kept in this browser. Both the live recorder and the
 *     recovery drain (src/lib/quizRecovery.ts) follow this.
 *  4. Anything else is SET ASIDE: removed from the upload queue, never
 *     deleted. Its durable row is re-keyed to `quarantined:<reason>:<session>`
 *     so no recovery reader (which select by session id) picks it up again,
 *     and it stays in IndexedDB for manual recovery. The student is told
 *     calmly; the writing history the server holds has a gap at that point,
 *     and the replay will say so (skipped steps / replay mismatch), which is
 *     the true state of the record. A small marker event (setAsideMarker)
 *     takes the event's place in the upload queue, so the server, the report
 *     and the exports see that the gap is there.
 */
import { imageNotStoredSrc } from '../../server/lib/oversizeImages'
import { isSetAsideMarker, SET_ASIDE_SOURCE_PREFIX } from './sessionMetrics'

/** Body limit of POST /api/sessions/:id/events (server/lib/ingestQuota.ts
 *  LARGE_RECORDER_BODY_BYTES is defined from this). */
export const EVENTS_BODY_LIMIT_BYTES = 16 * 1024 * 1024
/** What the server stores of one event before it swaps images for the
 *  placeholder itself (MAX_EVENT_BYTES). A stand-in never exceeds this (it
 *  aims for STAND_IN_TARGET_BYTES), so the server stores it exactly as sent. */
export const EVENT_STORE_BYTES = 8 * 1024 * 1024
/** What a stand-in aims for: images are swapped for the placeholder until the
 *  event is this small. Below the recorder's ordinary 3.5 MB chunk budget, so
 *  a stand-in needs no faster uplink than any other upload under the 15 s
 *  request timeout (2 MiB in 15 s is about 1.1 Mbit/s). An 8 MiB stand-in
 *  (the old target) needed about 4.5 Mbit/s and, on a slower link, timed out
 *  and was retried at the head of the queue on every tick. Text is never cut,
 *  so an event whose text alone is larger is still sent if it fits
 *  EVENT_STORE_BYTES (see standInWithoutImages). */
export const STAND_IN_TARGET_BYTES = 2 * 1024 * 1024
/** Room for the `{"events":[...]}` envelope around one event. */
const ENVELOPE_BYTES = 1024
/** A 413 on a single event smaller than this is not about the event (no
 *  sane limit is that low): it is retried, never set aside. */
const PROVABLY_LARGE_BYTES = 1024 * 1024

export type SetAsideReason = 'too_large' | 'invalid' | 'images'

/** The source of a set-aside marker (see setAsideMarker). */
export type SetAsideMarkerSource = `${typeof SET_ASIDE_SOURCE_PREFIX}:${'too_large' | 'invalid'}`

const isSeq = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

/**
 * What is uploaded in the place of an event set aside as 'too_large' or
 * 'invalid' (never 'images': the stand-in fills that slot), so the server
 * holds a visible gap instead of a silent one. No steps and delta 0: inert in
 * the replay and in every metric (sessionMetrics isSetAsideMarker); the
 * report counts them and says some changes could not be uploaded.
 *
 * It keeps the original's clientSeq when that is valid. That never costs a
 * real event: the original is never stored (the server refused it, and the
 * recorder never sends it again), and a second marker for the same event
 * (the same row met again after a reload) is dropped as a duplicate, which
 * is harmless. Without a valid seq it takes a fresh one from this tab's
 * sequence. Its time is the original's when valid, else `fallbackTs` (the
 * event before it, or now).
 */
export function setAsideMarker(
  ev: unknown, reason: 'too_large' | 'invalid', fallbackTs: number, freshSeq: () => number,
): { ts: number; clientSeq: number; source: SetAsideMarkerSource; delta: 0; steps: [] } {
  const o = (ev && typeof ev === 'object' ? ev : {}) as { ts?: unknown; clientSeq?: unknown }
  return {
    ts: isSeq(o.ts) ? o.ts : Math.max(0, Math.floor(fallbackTs)),
    clientSeq: isSeq(o.clientSeq) ? o.clientSeq : freshSeq(),
    source: `${SET_ASIDE_SOURCE_PREFIX}:${reason}`,
    delta: 0,
    steps: [],
  }
}
export { isSetAsideMarker }

/** The durable-queue key a set-aside row is moved to. Readers select rows by
 *  `sessionId === <id>`, so the row drops out of every upload path while it
 *  stays in IndexedDB. */
export function quarantineKey(sessionId: string, reason: SetAsideReason): string {
  return `quarantined:${reason}:${sessionId}`
}

/**
 * The structural check the server applies to each event (routes/sessions.ts
 * uses this same function), so the client can set a malformed event aside
 * before sending it. Null when the event is acceptable.
 */
export function eventShapeProblem(e: unknown): string | null {
  const ev = e as { ts?: unknown; steps?: unknown; clientSeq?: unknown } | null
  const ts = ev?.ts
  if (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts < 0) return 'each event needs a nonnegative safe-integer ts'
  if (!Array.isArray(ev?.steps)) return 'each event needs a steps array'
  const clientSeq = ev?.clientSeq ?? null
  if (clientSeq !== null && (typeof clientSeq !== 'number' || !Number.isSafeInteger(clientSeq) || clientSeq < 0)) {
    return 'clientSeq must be a nonnegative safe integer when provided'
  }
  return null
}

/** The machine code the server sends with a per-event structural 400. */
export const INVALID_EVENT_CODE = 'invalid_event'

/** Is this upload refusal about the content of what was sent? 'too_large'
 *  for a 413, 'invalid' for a 400 the server marked `invalid_event`, null
 *  for everything else (retry as before). */
export function contentRefusal(err: unknown): 'too_large' | 'invalid' | null {
  const e = err as { status?: unknown; code?: unknown; message?: unknown } | null
  const status = typeof e?.status === 'number' ? e.status : Number(String(e?.message ?? '').slice(0, 3))
  if (status === 413) return 'too_large'
  if (status === 400 && e?.code === INVALID_EVENT_CODE) return 'invalid'
  return null
}

const enc = new TextEncoder()
export function eventBytes(ev: unknown): number {
  return enc.encode(JSON.stringify(ev)).length
}

/** True when no POST /events body can carry this event. */
export function exceedsBody(bytes: number): boolean {
  return bytes + ENVELOPE_BYTES > EVENTS_BODY_LIMIT_BYTES
}

/** A 413 on this single event is evidence about the event itself. */
export function provablyTooLarge(bytes: number): boolean {
  return bytes >= PROVABLY_LARGE_BYTES
}

type Slot = { holder: Record<string, unknown>; key: string; src: string }
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Embedded (data:) image sources: image nodes, and attr steps setting src.
 *  Same places the server looks (oversizeImages.ts). */
function embeddedImages(value: unknown): Slot[] {
  const slots: Slot[] = []
  const pending: unknown[] = [value]
  while (pending.length) {
    const node = pending.pop()
    if (Array.isArray(node)) { for (const child of node) if (child && typeof child === 'object') pending.push(child); continue }
    if (!isRecord(node)) continue
    if (node.type === 'image' && isRecord(node.attrs) && typeof node.attrs.src === 'string' && node.attrs.src.startsWith('data:')) {
      slots.push({ holder: node.attrs, key: 'src', src: node.attrs.src })
    }
    if (node.stepType === 'attr' && node.attr === 'src' && typeof node.value === 'string' && node.value.startsWith('data:')) {
      slots.push({ holder: node, key: 'value', src: node.value })
    }
    for (const child of Object.values(node)) if (child && typeof child === 'object') pending.push(child)
  }
  return slots
}

/**
 * A copy of `ev` whose largest embedded images are replaced by the server's
 * placeholder until it serializes to at most `targetBytes` (or every image is
 * replaced). Text is never touched and no node is removed. Null when there is
 * no image to replace or the result is still over `limitBytes` (then the
 * event is set aside). The original is not modified.
 */
export function standInWithoutImages<T extends { steps: unknown[] }>(
  ev: T, targetBytes: number, limitBytes = targetBytes,
): { ev: T; imagesOmitted: number } | null {
  const maxBytes = Math.min(targetBytes, limitBytes)
  const copy = JSON.parse(JSON.stringify(ev)) as T
  let bytes = eventBytes(copy)
  const slots = embeddedImages(copy.steps).sort((a, b) => b.src.length - a.src.length)
  if (!slots.length) return null
  let imagesOmitted = 0
  for (const slot of slots) {
    if (bytes <= maxBytes) break
    const replacement = imageNotStoredSrc(Math.round(slot.src.length * 3 / 4))
    // data: URLs and the placeholder are ASCII: one char is one byte.
    bytes -= slot.src.length - replacement.length
    slot.holder[slot.key] = replacement
    imagesOmitted += 1
  }
  if (!imagesOmitted || eventBytes(copy) > limitBytes) return null
  return { ev: copy, imagesOmitted }
}

/** The stand-in for an event no request can carry (`refusedAtBytes`: or one
 *  refused for size at that many bytes, so it must come out well under it). */
export function standInFor<T extends { steps: unknown[] }>(ev: T, refusedAtBytes?: number): { ev: T; imagesOmitted: number } | null {
  const limit = refusedAtBytes === undefined ? EVENT_STORE_BYTES : Math.min(EVENT_STORE_BYTES, Math.floor(refusedAtBytes / 2))
  return standInWithoutImages(ev, STAND_IN_TARGET_BYTES, limit)
}

// ── Slow uplinks ───────────────────────────────────────────────────────────
// A request that timed out says nothing about its content: on a slow uplink
// it is the SIZE that cannot get through in time (about 1.9 Mbit/s carries
// the ordinary 3.5 MB chunk in the 15 s request timeout). Re-sending the
// same chunk on every tick never finishes. The recorder halves its chunk
// budget on each timeout (down to MIN_POST_BYTE_BUDGET), and only when one
// event with embedded images still times out at that floor while the server
// is otherwise reachable does it send the event with its images swapped for
// the placeholder (standInForSlowLink), keeping the original in this browser.

/** The ordinary chunk budget (what a chunk may carry in bytes). */
export const POST_BYTE_BUDGET = 3_500_000
/** The smallest chunk budget a run of timeouts narrows to. */
export const MIN_POST_BYTE_BUDGET = 256 * 1024
/** Lone-event timeouts at the floor before the image stand-in is used. */
export const SLOW_LINK_TIMEOUTS_BEFORE_STAND_IN = 2

/** True for a request that ran out of time (AbortSignal.timeout, or the
 *  recorder's own bound for browsers without it). */
export function isRequestTimeout(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name
  return name === 'TimeoutError' || name === 'AbortError'
}

/** The error the recorder's own request bound rejects with. */
export function requestTimeoutError(ms: number): Error {
  return Object.assign(new Error(`request timed out after ${ms} ms`), { name: 'TimeoutError' })
}

/** The chunk budget after a chunk of `chunkBytes` timed out. */
export function narrowedBudget(chunkBytes: number, budget: number): number {
  return Math.max(MIN_POST_BYTE_BUDGET, Math.floor(Math.min(chunkBytes, budget) / 2))
}

/** The chunk budget after a chunk of `chunkBytes` was accepted: grows back
 *  by a quarter, only when the chunk actually used the budget. */
export function widenedBudget(chunkBytes: number, budget: number): number {
  if (budget >= POST_BYTE_BUDGET || chunkBytes * 2 < budget) return budget
  return Math.min(POST_BYTE_BUDGET, Math.ceil(budget * 1.25))
}

/** A copy of `ev` small enough for a slow uplink: images swapped for the
 *  placeholder until it fits the floor budget. Null when it has no image. */
export function standInForSlowLink<T extends { steps: unknown[] }>(ev: T): { ev: T; imagesOmitted: number } | null {
  return standInWithoutImages(ev, MIN_POST_BYTE_BUDGET, EVENT_STORE_BYTES)
}

/** Events set aside, as the page shows them. `recovered`: some came from an
 *  earlier visit's queue, so the document now on screen was loaded from the
 *  server and does NOT contain them. */
export type SetAsideState = { count: number; recovered: boolean }

/** What the page tells the student when events were set aside. Calm, and no
 *  stronger than the facts. Live: the change is still in the editor and is
 *  what Submit sends, but a reload loads from the server without it.
 *  Recovered: the loaded document lacks it. The quiz page never describes
 *  recording (blind-quiz vocabulary, as in recorderStopped.ts), so its copy
 *  speaks only of saving. */
export function setAsideCopy(state: SetAsideState, surface: 'document' | 'quiz'): string {
  const { count, recovered } = state
  const what = count === 1 ? 'One change' : `${count} changes`
  const it = count === 1 ? 'it' : 'they'
  const quiz = surface === 'quiz'
  const where = quiz ? 'could not be saved to the server' : 'could not be added to your writing history'
  const gap = quiz ? '' : ' Your instructor may see a gap in the history at that point.'
  const page = quiz ? 'your answers' : 'your document'
  if (recovered) {
    return `${what} from an earlier visit ${where} (too large or damaged). ${count === 1 ? 'It is' : 'They are'} kept in this browser, but ${page} loaded here came from the server without ${count === 1 ? 'it' : 'them'}: check your text before you submit.${gap}`
  }
  return `${what} ${where} (too large or damaged), so ${it} ${count === 1 ? 'is' : 'are'} kept in this browser instead. ${count === 1 ? 'It is' : 'They are'} still on your screen, and submitting sends ${page} as you see ${quiz ? 'them' : 'it'}. If you reload before submitting, check your text: the reloaded page may be missing ${count === 1 ? 'that change' : 'those changes'}.${gap}`
}

// ── Notices ────────────────────────────────────────────────────────────────
// Set-aside notices can come from the recovery drain, which runs before the
// recorder (and its banner) is mounted. Held per session until a listener for
// that session subscribes, like the image "not stored" notice.
type SetAsideListener = (sessionId: string, notice: SetAsideState) => void
const listeners = new Set<SetAsideListener>()
const held = new Map<string, SetAsideState>()

export function notifySetAside(sessionId: string, count: number, recovered = false): void {
  if (count <= 0) return
  if (listeners.size === 0) {
    const prev = held.get(sessionId)
    held.set(sessionId, { count: (prev?.count ?? 0) + count, recovered: !!prev?.recovered || recovered })
    return
  }
  for (const fn of [...listeners]) {
    try { fn(sessionId, { count, recovered }) } catch (err) { console.warn('[recorder] set-aside listener failed', err) }
  }
}

export function subscribeSetAside(fn: SetAsideListener): () => void {
  listeners.add(fn)
  for (const [sid, notice] of [...held]) {
    held.delete(sid)
    try { fn(sid, notice) } catch (err) { console.warn('[recorder] set-aside listener failed', err) }
  }
  return () => { listeners.delete(fn) }
}

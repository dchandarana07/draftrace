import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Editor } from '@tiptap/react'
import type { Transaction } from '@tiptap/pm/state'
import { api, http } from '../lib/api'
import { db } from '../db/dexie'
import { consumeRecentPaste } from '../editor/extensions/PasteCapture'
import { takeAppendedTransactions } from '../editor/extensions/appendedTransactions'
import { notifyImageNotice, reportImagesNotStored } from '../editor/imageNotices'
import { transactionApplied } from '../lib/transactionApplied'
import { matchesAiMessage } from '../lib/aiSourceRegistry'
import { bounded, removeAcknowledged } from '../lib/quizRecovery'
import { classifyRecorderStop, isAttentionOnly, type RecorderStopReason } from '../lib/recorderStopped'
import {
  contentRefusal, eventShapeProblem, exceedsBody, isRequestTimeout, MIN_POST_BYTE_BUDGET, narrowedBudget,
  notifySetAside, POST_BYTE_BUDGET, provablyTooLarge, quarantineKey, requestTimeoutError, SLOW_LINK_TIMEOUTS_BEFORE_STAND_IN,
  setAsideMarker, standInFor, standInForSlowLink, subscribeSetAside, widenedBudget, type SetAsideMarkerSource,
  type SetAsideReason, type SetAsideState,
} from '../lib/recorderQuarantine'
import { isSetAsideMarker } from '../lib/sessionMetrics'
import { nextClientSeq, noteRecordedAt, raiseRecorderClock, recorderNow, startSessionClock } from '../lib/recorderClock'

const FLUSH_INTERVAL_MS = 2_000
/** A window blur is recorded only if the tab is still visible and the window
 *  still unfocused this long after it (see recordAttention). */
export const WINDOW_BLUR_SETTLE_MS = 2_000
const MAX_BUFFER_BEFORE_FLUSH = 200
// Kept well under the server's hard limit of 1000 events per batch, so a buffer
// that grew during an outage drains in pieces instead of being rejected whole.
const MAX_EVENTS_PER_POST = 500
const SNAPSHOT_INTERVAL_MS = 30_000
// Snapshots carry the WHOLE document JSON. With client_seq + the durable
// queue the event log is the source of truth and a snapshot is only a
// recovery base, so every 30 s is plenty; the old every-50-events trigger
// fired every ~6 s for a fast typist and, in the 100-student live
// simulation, put ~8 full-document POSTs per second on the box.
const EVENTS_BETWEEN_SNAPSHOTS = 400
/** A POST /events that the browser's own timeout did not end (browsers
 *  without AbortSignal.timeout) is given up on after this long. The stray
 *  request is harmless: the server drops a re-sent event by its clientSeq. */
const POST_EVENTS_BOUND_MS = 20_000
/** Snapshot retries after timeouts back off up to this many intervals. */
const MAX_SNAPSHOT_BACKOFF = 8

/** A departure recorded this close (ms) after beforeunload is the page being
 *  reloaded or closed. Short, because Quiz's "leave this page?" prompt can be
 *  cancelled; pagehide, which cannot, is what usually decides. */
const UNLOAD_ARMED_MS = 1_500

/**
 * The 30 s heartbeat when the document has not changed since the last
 * snapshot the server accepted: no document, the server only notes that the
 * editor is open (lastSeenAt). A full copy every 30 s, images included, made
 * a long sitting's report hundreds of megabytes. Servers before this answer
 * 400 to it (no document); the recorder then sends full snapshots again.
 */
function postSnapshotHeartbeat(sessionId: string, ts: number) {
  const signal = typeof AbortSignal !== 'undefined' && typeof (AbortSignal as { timeout?: unknown }).timeout === 'function'
    ? AbortSignal.timeout(20_000) : undefined
  return http<{ ok: true; unchanged?: true }>(`/api/sessions/${sessionId}/snapshots`, {
    method: 'POST', body: JSON.stringify({ ts, unchanged: true }), signal,
  })
}
const statusOf = (err: unknown): number | null => {
  const e = err as { status?: unknown; message?: unknown } | null
  if (typeof e?.status === 'number') return e.status
  const m = /^(\d{3})\b/.exec(String(e?.message ?? ''))
  return m ? Number(m[1]) : null
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([work, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(requestTimeoutError(ms)), ms)
  })]).finally(() => clearTimeout(timer))
}

type EventInput = {
  ts: number
  /** 'blur'/'focus' are attention events (the writing tab hidden and
   *  visible again; see recordAttention): no steps, delta 0 — inert in the
   *  replay and in every metric that switches on the text sources; reports
   *  read them as context (counts + away time), never a verdict. */
  source: 'input' | 'paste' | 'drop' | 'ai' | 'history' | 'format' | 'image' | 'blur' | 'focus' | 'unknown' | SetAsideMarkerSource
  delta: number
  steps: unknown[]
  /** Length of the pasted slice. (The pasted text itself travels in the
   *  steps, like every inserted character; this is only its size, kept so
   *  analyses need not re-measure the slice.) */
  pastedTextLen?: number
  /** Per-session idempotency key (random per-tab base + counter — see
   *  nextClientSeq). Lets the server drop duplicates when a retry re-sends a
   *  batch it had already committed. */
  clientSeq: number
  /** On attention events only: what produced them. 'visibility' = the
   *  writing tab hidden / visible again; 'window' = the browser window losing
   *  / regaining OS focus while the tab stayed visible (a weaker signal, kept
   *  separate; see recordAttention). Stored per event (server
   *  routes/sessions.ts storedEventMeta → events.detection_payload.attention);
   *  absent on builds before 2026-11-18, which recorded both as one stream. */
  attention?: 'visibility' | 'window'
  /** On a visibility 'blur' only: the departure happened while the page was
   *  being reloaded or closed (pagehide / beforeunload). The next page
   *  records no return, so its time away is unknown, not 0
   *  (src/lib/sessionMetrics.ts pairEpisodes). Kept by the server in
   *  detection_payload.unload. */
  unload?: true
}

/** A buffered event plus its durable-queue row id (once Dexie assigns one).
 *  `setAside`: the event was taken out of the upload queue (see
 *  src/lib/recorderQuarantine.ts); its row is re-keyed, never deleted. */
type BufferItem = {
  ev: EventInput; pid?: number; acked?: boolean; setAside?: SetAsideReason
  /** The flush that must send this event before it ends (see performFlush). */
  due?: number
  /** `ev` changed after it was written to the durable queue: write it again. */
  rewrite?: boolean
}

/**
 * A transaction's steps as recorded. Undo and redo are both source 'history';
 * each of their steps also carries `historyDir: 'undo' | 'redo'`, read from
 * prosemirror-history's own transaction meta, so the provenance engine knows
 * which removal the event puts back instead of inferring it from the
 * documents — which cannot always be done (see OriginEngine.beginEvent). The
 * field rides inside the stored steps JSON (stored byte for byte; the server
 * needs no change) and Step.fromJSON ignores it.
 */
export function stepsJson(tr: Pick<Transaction, 'steps' | 'getMeta'>, source: EventInput['source']): unknown[] {
  const steps = tr.steps.map((s) => s.toJSON() as Record<string, unknown>)
  if (source !== 'history') return steps
  const meta = tr.getMeta('history$') as { redo?: unknown } | undefined
  if (!meta || typeof meta.redo !== 'boolean') return steps
  const historyDir = meta.redo ? 'redo' : 'undo'
  return steps.map((s) => ({ ...s, historyDir }))
}

/**
 * Records every ProseMirror transaction to the backend. Replaces the old
 * useKeystrokeBuffer (which wrote to IndexedDB and went nowhere).
 *
 * - Events are batched and POSTed every 2s, or sooner if the buffer fills.
 * - Snapshots (full doc JSON) post every 30s or every 400 events.
 * - On network failure, events stay buffered (and in IndexedDB) and retry on
 *   the next tick. An event the server can never accept is set aside instead
 *   of blocking the queue (src/lib/recorderQuarantine.ts).
 * - Pass a null sessionId to disable recording (e.g. while still bootstrapping).
 */
export function useSessionRecorder(editor: Editor | null, sessionId: string | null, queueRecovered = false) {
  // Old in-flight requests keep their own queue when the editor/doc changes.
  const buffer = useMemo(() => ({ current: [] as BufferItem[] }), [editor, sessionId])
  const writes = useMemo(() => ({ current: new Set<Promise<unknown>>() }), [editor, sessionId])
  const acceptingEvents = useMemo(() => ({ current: true }), [editor, sessionId])
  /** Drops a window blur still being held (WINDOW_BLUR_SETTLE_MS) when a
   *  submit freezes the recorder: recorded after the seal it would be refused
   *  (409), stop the recorder and strand its row in IndexedDB. Set by the
   *  recording effect. */
  const dropHeldAttention = useMemo(() => ({ current: () => {} }), [editor, sessionId])
  /** Records the departures and returns that happened while the recorder
   *  was frozen for a submit that then failed (see resumeNow). Set by the
   *  recording effect. */
  const releaseFrozenAttention = useMemo(() => ({ current: () => {} }), [editor, sessionId])
  /** Upload chunk budget in bytes, narrowed on timeouts (a slow uplink) and
   *  widened again on success. Outlives a single flush. */
  const byteBudget = useMemo(() => ({ current: POST_BYTE_BUDGET }), [editor, sessionId])
  const eventsSinceSnapshot = useRef(0)
  const lastSnapshotAt = useRef(recorderNow())
  const inFlight = useMemo(() => ({ current: null as Promise<void> | null }), [editor, sessionId])
  const snapshotting = useMemo(() => ({ current: false }), [editor, sessionId])
  // Submitting SEALS the session server-side; any events still buffered at
  // that moment would be rejected (409) forever after. The submit flow must
  // therefore drain the buffer first — these give it the handle to do that.
  const flushRef = useRef<((all?: boolean) => Promise<void>) | null>(null)
  // Resolves once the durable queue (IndexedDB) has been read back into the
  // buffer. Until then pendingCount() can report 0 while unacknowledged
  // events from a previous visit still sit on disk — and a submit that seals
  // the session on that false 0 would orphan them forever (409 on every
  // later drain). The submit flow awaits ready() before it trusts the count.
  const hydratedRef = useRef<Promise<'ready' | 'failed'>>(Promise.resolve('ready'))
  /** The recorder gave up on this session (sealed elsewhere, identity lost,
   *  session gone). Surfaced so the page can stop showing a green "Saved"
   *  over an editor that is no longer being recorded. */
  const [dead, setDead] = useState(false)
  /** Why it gave up (src/lib/recorderStopped.ts): the page's advice depends on it. */
  const [stopReason, setStopReason] = useState<RecorderStopReason | null>(null)
  /** Events set aside this visit (kept in this browser, not uploaded): the
   *  page shows a calm note (setAsideCopy). */
  const [setAside, setSetAside] = useState<SetAsideState>({ count: 0, recovered: false })

  useEffect(() => {
    if (!sessionId) return
    setSetAside({ count: 0, recovered: false })
    return subscribeSetAside((sid, n) => {
      if (sid === sessionId) setSetAside((c) => ({ count: c.count + n.count, recovered: c.recovered || n.recovered }))
    })
  }, [sessionId])

  useEffect(() => {
    if (!editor || !sessionId) return
    setDead(false)
    setStopReason(null)

    // A session that is gone (404), not ours (403/401), or SEALED by
    // submission (409) must not retry forever — mark it dead and stop.
    let sessionDead = false
    const markDead = (err?: unknown) => {
      sessionDead = true
      if (!cancelled) { setStopReason(classifyRecorderStop(err)); setDead(true) }
    }
    let cancelled = false
    let hydrated = false
    // Document changes seen by this recorder (see maybeSnapshot: a heartbeat
    // instead of a full copy when none happened since the last accepted one).
    let docChanges = 0
    // Never stamp an event of this session below one this browser already
    // recorded for it, even across a reload after a clock step
    // (src/lib/recorderClock.ts), and never carry another session's clock
    // lead into this one.
    startSessionClock(sessionId)
    // The snapshot timer's last time may be another session's (ahead of this
    // one's clock): a time in the future would hold this session's timed
    // snapshots back until the clock caught up.
    lastSnapshotAt.current = Math.min(lastSnapshotAt.current, recorderNow())

    // Drain the durable queue: events a previous page load emitted but never
    // saw acknowledged. Order relative to new events doesn't matter — the
    // server replays by timestamp — and any that DID land are deduped by
    // clientSeq. This is what makes a mid-quiz crash or closed lid recoverable.
    hydratedRef.current = (queueRecovered ? Promise.resolve([]) : bounded(db.pending
      .where('sessionId')
      .equals(sessionId)
      .sortBy('id')))
      .then((stored) => {
        if (cancelled || sessionDead) return 'failed' as const
        hydrated = true
        if (stored.length === 0) return 'ready' as const
        // The effect can run twice (StrictMode) while the buffer ref survives —
        // dedupe by clientSeq so recovered rows are never double-buffered
        // (harmless server-side, but it inflates pendingCount, which gates
        // the submit drain).
        const have = new Set(buffer.current.map((i) => i.ev.clientSeq))
        const items: BufferItem[] = stored
          .filter((r) => !have.has((r.ev as EventInput).clientSeq))
          .map((r) => ({ ev: r.ev as EventInput, pid: r.id }))
        if (items.length === 0) return 'ready' as const
        // New events must sort after these recovered ones.
        raiseRecorderClock(items.reduce((m, i) => (Number.isSafeInteger(i.ev.ts) && i.ev.ts > m ? i.ev.ts : m), 0))
        buffer.current = [...items, ...buffer.current]
        console.info(`[recorder] recovered ${items.length} unacknowledged events from a previous visit`)
        // Recovered rows should land promptly, not wait for the next tick.
        void flush()
        return 'ready' as const
      })
      .catch((err) => {
        // Fail CLOSED for the caller's decision, not silently: a submit that
        // trusts an unread queue could seal over a previous visit's events.
        console.warn('[recorder] durable-queue drain failed', err)
        return 'failed' as const
      })
    const enc = new TextEncoder()
    const isTerminal = (err: unknown): boolean => {
      const msg = (err as Error).message ?? ''
      return msg.startsWith('404') || msg.startsWith('403') || msg.startsWith('409') || msg.startsWith('401')
    }

    const classify = (tr: Transaction): EventInput['source'] => {
      // The Ask AI "Insert" button tags its transaction explicitly — the
      // sanctioned channel, recorded as 'ai' (Internal AI).
      if (tr.getMeta('aiInsert')) return 'ai'
      // An image insertion (paste/drop/toolbar) carries no keystroke process and
      // is recorded as a non-text 'image' event — the provenance engine and the
      // category metrics both ignore it (image nodes hold no text).
      if (tr.getMeta('image')) return 'image'
      if (tr.getMeta('paste') || tr.getMeta('uiEvent') === 'paste') return 'paste'
      if (tr.getMeta('uiEvent') === 'drop') return 'drop'
      if (tr.getMeta('history$')) return 'history'
      // Accessibility: dictation / speech-to-text and IME composition commit
      // through ordinary input transactions (no paste meta), so they classify
      // as 'input' (typed/blue) and can NEVER be mistaken for an uncited paste.
      // A student using assistive input is recorded as composing their own
      // work — exactly right. We intentionally do NOT try to "detect dictation"
      // (it would misfire on fast typers and mobile soft-keyboards).
      if (tr.docChanged) return 'input'
      return 'format'
    }

    // Mirror an event into the durable queue. Fire-and-forget: recording must
    // never block the editor, and a failed mirror only loses crash-durability
    // for this one event, not the event itself.
    const persist = (item: BufferItem) => {
      noteRecordedAt(sessionId, item.ev.ts)
      const write = db.pending
        .add({ sessionId, ev: item.ev })
        .then((pid) => {
          item.pid = pid
          // The server can acknowledge a batch (or the recorder set the event
          // aside) before this write resolves; finish that here.
          if (item.acked) void db.pending.delete(pid).catch(() => undefined)
          else if (item.setAside) void db.pending.update(pid, { sessionId: quarantineKey(sessionId, item.setAside) }).catch(() => undefined)
          else if (item.rewrite) void db.pending.update(pid, { ev: item.ev }).catch(() => undefined)
        })
      writes.current.add(write)
      void write.finally(() => writes.current.delete(write)).catch(() => undefined)
    }

    // Take an event the server can never accept out of the upload queue. Its
    // durable row is moved to a key no upload path reads, never deleted.
    // For 'too_large' and 'invalid' a marker takes its place in the queue
    // (setAsideMarker), with its own durable row, so the server holds a
    // visible gap and a reload still sends it. 'images' needs none: the
    // stand-in already fills the slot.
    let lastAckedTs: number | null = null
    const setItemAside = (item: BufferItem, reason: SetAsideReason, why: string) => {
      item.setAside = reason
      const at = buffer.current.indexOf(item)
      let marker: BufferItem | null = null
      // A marker refused itself (it is tiny and well formed, so only an odd
      // proxy would) gets no marker of its own: that would loop forever.
      if (reason !== 'images' && at >= 0 && !isSetAsideMarker(item.ev)) {
        const before = at > 0 ? buffer.current[at - 1].ev.ts : lastAckedTs
        const ev = setAsideMarker(item.ev, reason, before ?? recorderNow(), nextClientSeq)
        // The same row met again (its re-key was lost before a reload) next
        // to the marker already queued for it: one marker is enough.
        if (!buffer.current.some((i) => i !== item && isSetAsideMarker(i.ev) && i.ev.clientSeq === ev.clientSeq)) {
          marker = { ev, due: item.due }
        }
      }
      buffer.current = marker
        ? buffer.current.map((i) => (i === item ? marker : i))
        : buffer.current.filter((i) => i !== item)
      if (marker) persist(marker)
      if (item.pid !== undefined) void db.pending.update(item.pid, { sessionId: quarantineKey(sessionId, reason) }).catch(() => undefined)
      console.warn(`[recorder] set aside one event (${reason}: ${why}); kept in this browser`, item.ev.clientSeq)
      if (reason !== 'images') notifySetAside(sessionId, 1)
    }

    // An event no request body can carry: send it with its largest images
    // swapped for the server's placeholder (same clientSeq, every node in
    // place, so later steps still apply), keeping the original here. False
    // when it has no image whose removal makes it fit.
    const replaceWithStandIn = (
      item: BufferItem, refusedAtBytes?: number, standIn = standInFor(item.ev, refusedAtBytes),
    ): boolean => {
      if (!standIn) return false
      const replacement: BufferItem = { ev: standIn.ev, due: item.due }
      buffer.current = buffer.current.map((i) => (i === item ? replacement : i))
      persist(replacement)
      setItemAside(item, 'images', `${standIn.imagesOmitted} image(s) replaced by a placeholder`)
      // The same calm notice the server's own placeholder answer produces.
      notifyImageNotice({ kind: 'not-stored', count: standIn.imagesOmitted })
      return true
    }

    // Before sending: an event that is malformed, or too large for any
    // request, is dealt with here instead of being refused on every retry.
    const screenHead = (): void => {
      while (buffer.current.length) {
        const head = buffer.current[0]
        const problem = eventShapeProblem(head.ev)
        if (problem) { setItemAside(head, 'invalid', problem); continue }
        const bytes = enc.encode(JSON.stringify(head.ev)).length
        if (!exceedsBody(bytes)) return
        if (!replaceWithStandIn(head)) setItemAside(head, 'too_large', `${bytes} bytes`)
      }
    }

    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      // Counted before anything can return early: a change the recorder did
      // not record still means the next snapshot must carry the document.
      if (transaction.docChanged) docChanges += 1
      if (sessionDead || !acceptingEvents.current) return // sealed/gone: don't grow a buffer that can never flush
      // Changes plugins appended to this transaction (autolink, paste rules,
      // the select-all clear, table fixes) are folded into this same event,
      // so the replay reaches the document the student sees. TipTap never
      // emits them on their own (src/editor/extensions/appendedTransactions.ts; PasteCapture installs it).
      const appended = takeAppendedTransactions(transaction)
      if (!transaction.docChanged && appended.length) docChanges += 1
      if (!transaction.docChanged && !appended.length) return
      // TipTap fires this for REJECTED transactions too (a `filterTransaction`
      // veto — LockedTemplate refusing a keystroke or paste inside a question
      // block). Their steps describe a change the document never took; replaying
      // them diverges the server's document from the student's and flags an
      // honest submission as a mismatch. Record only what actually landed.
      if (!transactionApplied(editor.state, transaction)) {
        // A vetoed paste still stashed its text in PasteCapture — clear it so
        // the student's next real paste is not tagged with the wrong text/ts.
        if (transaction.getMeta('paste') || transaction.getMeta('uiEvent') === 'paste') consumeRecentPaste()
        else if (transaction.getMeta('uiEvent') === 'drop') consumeRecentPaste(500, 'drop')
        return
      }
      const finalDoc = appended.length ? appended[appended.length - 1].doc : transaction.doc
      const delta = finalDoc.nodeSize - transaction.before.nodeSize
      // (A root that changed nothing itself but had a change appended: the
      // change is the editor's own, recorded as an edit like any other.)
      let source = transaction.docChanged ? classify(transaction) : 'input'
      // For paste events the PasteCapture extension stashed the plain text +
      // a timestamp moments earlier. Consume it now so source.paste_ts can be
      // aligned to event.ts (same number) for the source<->event join. A
      // text drop from outside the editor is stashed the same way.
      const pasteData = source === 'paste' ? consumeRecentPaste()
        : source === 'drop' ? consumeRecentPaste(500, 'drop') : null
      // A manual paste (or drag) whose text comes from this session's Ask AI
      // messages is Internal AI, not an external paste — same outcome as the
      // Insert button, different transport.
      if ((source === 'paste' || source === 'drop') && pasteData && matchesAiMessage(pasteData.text)) {
        source = 'ai'
      }
      const ts = pasteData?.ts ?? recorderNow()
      // Insert-button AI insertions carry their text on the meta, so the
      // event records an accurate inserted-length just like pastes do.
      const aiMeta = transaction.getMeta('aiInsert')
      const aiLen = typeof aiMeta === 'string' ? aiMeta.length : undefined
      const steps = stepsJson(transaction, source)
      for (const tr of appended) for (const step of tr.steps) steps.push(step.toJSON())
      const ev: EventInput = {
        ts,
        source,
        delta,
        steps,
        pastedTextLen: pasteData?.text.length ?? aiLen,
        clientSeq: nextClientSeq(),
      }
      const item: BufferItem = { ev }
      buffer.current.push(item)
      persist(item)
      eventsSinceSnapshot.current += 1
      if (buffer.current.length >= MAX_BUFFER_BEFORE_FLUSH) {
        void flush(true)
      }
      // Honor the every-N-events snapshot trigger immediately (previously it
      // could only fire on the 30s timer tick, so bursts went unsnapshotted).
      if (eventsSinceSnapshot.current >= EVENTS_BETWEEN_SNAPSHOTS) {
        void maybeSnapshot()
      }
    }

    // Chunks are bounded by COUNT and by BYTES. The /events body limit is
    // 16 MiB (8 MiB on every other route), and a batch over it gets a 413, so
    // a count-only chunk holding a few pasted screenshots could be refused
    // whole. Keeping chunks to 3.5 MB means an ordinary batch never comes
    // near the limit; one event that alone exceeds it is screened before
    // sending (screenHead). Same budget logic as the beacon path below, with
    // a larger budget (fetch has no 64 KB cap). A malformed event ends the
    // chunk before it, so it reaches the head and is screened on its own.
    // On a slow uplink the byte budget narrows (byteBudget; see the timeout
    // handling in performFlush).
    const takeChunk = (items: BufferItem[], maxEvents: number, budget: number): { chunk: BufferItem[]; bytes: number } => {
      let take = 0
      let bytes = 24
      while (take < items.length && take < maxEvents) {
        if (take > 0 && eventShapeProblem(items[take].ev)) break
        const next = enc.encode(JSON.stringify(items[take].ev)).length + 1
        if (take > 0 && bytes + next > budget) break
        bytes += next
        take += 1
      }
      return { chunk: items.slice(0, take), bytes }
    }
    // A lone event that keeps timing out at the smallest budget: how many
    // times in a row (reset when anything is accepted or the head changes).
    let slowHead: { clientSeq: number; timeouts: number } | null = null
    // Is the server reachable with a small request right now? Evidence that
    // a lone event timing out is too big for this uplink, not a dead link.
    const smallRequestWorks = async (): Promise<boolean> => {
      try {
        await withTimeout(api.getSession(sessionId), 15_000)
        return true
      } catch { return false }
    }
    // Send in bounded chunks. The server rejects any batch over 1000 events with
    // a 400 (not terminal, and not about any one event), so an unchunked flush
    // of a buffer that grew past 1000 during an outage would be refused and
    // retried every tick forever. Roughly five minutes of offline typing is
    // enough to cross that line, so this is a single-student failure on flaky
    // wifi, not a load problem.
    //
    // A tick's flush sends what was buffered when it STARTED (`due`), in as
    // many chunks as that takes (an offline backlog still drains in one
    // pass), and stops: anything typed meanwhile rides along in a chunk that
    // had room, or waits for the next tick. Before, the loop ran until the
    // buffer was empty, so on a link whose round trip was near the typing
    // interval it never ended, and each POST carried the one or two keys
    // typed during the previous one (317 POSTs a minute at 150 ms and about
    // 100 wpm, some refused 429 by the per-user limit Submit also uses).
    // flush(true) empties the buffer: flushNow (the Submit drain, the quiz
    // takeover and backup barriers), the buffer-full trigger and unmount.
    let flushGen = 0
    let drainRequested = false
    const performFlush = async () => {
      if (!hydrated || sessionDead || buffer.current.length === 0) { drainRequested = false; return }
      const gen = ++flushGen
      for (const i of buffer.current) i.due = gen
      const more = () => buffer.current.length > 0 && (drainRequested || buffer.current.some((i) => i.due === gen))
      try {
        // Narrowed while a refused batch is split down to the event the
        // refusal is about; this flush keeps the narrower size after that.
        let maxEvents = MAX_EVENTS_PER_POST
        while (more()) {
          screenHead()
          if (buffer.current.length === 0) return
          const { chunk, bytes: chunkBytes } = takeChunk(buffer.current, maxEvents, byteBudget.current)
          let res: Awaited<ReturnType<typeof api.postEvents>>
          try {
            // The browser's own 15 s timeout ends the request; this bound is
            // for browsers without AbortSignal.timeout, where a stalled
            // request would otherwise wait forever.
            res = await withTimeout(api.postEvents(sessionId, chunk.map((i) => i.ev)), POST_EVENTS_BOUND_MS)
          } catch (err) {
            if (isTerminal(err)) {
              markDead(err)
              // Keep pending work visible; a terminal response is not an acknowledgement.
              // Even 404 may mean lost ownership rather than deletion. Keep
              // durable rows for recovery; only explicit acknowledgements prune.
              console.warn('[recorder] session gone/sealed — recording stopped for this doc', err)
              return
            }
            // A timeout is about the SIZE of what was sent on this uplink:
            // re-sending the same chunk on every tick would never finish, and
            // everything typed afterwards would wait behind it. Send less
            // next time. One event that still times out at the smallest
            // budget while small requests get through is sent with its
            // images swapped for the placeholder (original kept here), the
            // same way an event too large for any request is.
            if (isRequestTimeout(err) && !cancelled && !sessionDead) {
              if (chunk.length > 1 || byteBudget.current > MIN_POST_BYTE_BUDGET) {
                byteBudget.current = narrowedBudget(chunkBytes, byteBudget.current)
                slowHead = null
                console.warn(`[recorder] upload timed out; sending at most ${byteBudget.current} bytes at a time`, err)
                return
              }
              const [only] = chunk
              const standIn = chunkBytes > MIN_POST_BYTE_BUDGET ? standInForSlowLink(only.ev) : null
              if (standIn) {
                slowHead = slowHead?.clientSeq === only.ev.clientSeq
                  ? { clientSeq: only.ev.clientSeq, timeouts: slowHead.timeouts + 1 }
                  : { clientSeq: only.ev.clientSeq, timeouts: 1 }
                if (slowHead.timeouts >= SLOW_LINK_TIMEOUTS_BEFORE_STAND_IN && await smallRequestWorks()
                  && !cancelled && !sessionDead && buffer.current[0] === only) {
                  slowHead = null
                  replaceWithStandIn(only, undefined, standIn)
                  continue
                }
              }
              console.warn('[recorder] upload timed out; will retry', err)
              return
            }
            // A refusal about what was sent (413, or a 400 the server marked
            // invalid_event) would be repeated on every retry: split the batch
            // until the refused event is alone, then deal with that event.
            const refused = cancelled || sessionDead ? null : contentRefusal(err)
            if (refused && chunk.length > 1) {
              maxEvents = Math.max(1, Math.floor(chunk.length / 2))
              continue
            }
            if (refused && chunk.length === 1 && buffer.current[0] === chunk[0]) {
              const [only] = chunk
              if (refused === 'invalid') { setItemAside(only, 'invalid', String((err as Error).message)); continue }
              // 413 on one event. Only evidence about the event if the event
              // is large; a tiny event refused for size is retried as before.
              const bytes = enc.encode(JSON.stringify(only.ev)).length
              if (provablyTooLarge(bytes)) {
                if (!replaceWithStandIn(only, bytes)) setItemAside(only, 'too_large', `refused at ${bytes} bytes`)
                continue
              }
            }
            // Network failed (or a refusal not about this content) — leave the
            // chunk at the head of the buffer and stop; the periodic tick
            // retries. Events leave the buffer only once the server accepted
            // them, or once set aside above (kept in this browser).
            console.warn('[recorder] event flush failed; will retry', err)
            return
          }
          // Acknowledged: release both the memory buffer and the durable rows.
          slowHead = null
          byteBudget.current = widenedBudget(chunkBytes, byteBudget.current)
          for (const i of chunk) i.acked = true
          const pids = chunk.map((i) => i.pid).filter((p): p is number => p !== undefined)
          if (pids.length) void db.pending.bulkDelete(pids).catch(() => undefined)
          buffer.current = removeAcknowledged(buffer.current, chunk)
          lastAckedTs = chunk[chunk.length - 1].ev.ts
          // The server keeps a placeholder for an image too large to store
          // (an undo, redo or drag of images already in the document skips
          // the editor's own size check). Tell the student; never throws.
          // The beacon path cannot read its answer, but it only sends copies:
          // these same events come back through here, or through the next
          // visit's recovery drain, and the server reports them again.
          reportImagesNotStored(res)
        }
      } finally {
        drainRequested = false
      }
    }
    // One full drain waits behind a running flush, however many callers ask.
    let queuedDrain: Promise<void> | null = null
    const flush = (all = false): Promise<void> => {
      if (inFlight.current) {
        if (!all) return inFlight.current
        // The running loop drains everything too; the queued call then only
        // catches what arrived after its last check.
        drainRequested = true
        return queuedDrain ??= inFlight.current.catch(() => undefined).then(() => {
          queuedDrain = null
          return flush(true)
        })
      }
      if (all) drainRequested = true
      const task = performFlush()
      inFlight.current = task
      void task.finally(() => { if (inFlight.current === task) inFlight.current = null }).catch(() => undefined)
      return task
    }

    // A snapshot refused for its size (413) is not re-sent until the
    // document has shrunk well below the refused size, and one that timed out
    // backs off: a full document re-posted every 30 s on a slow uplink would
    // only crowd out the events, which are the record.
    let snapshotRefusedAtBytes: number | null = null
    let snapshotBackoff = 1
    // The last snapshot the server ACCEPTED: how many document changes this
    // recorder had seen when its content was taken, and that document. Null
    // until one is accepted on this page (the first is always a full copy).
    let accepted: { changes: number; doc: unknown } | null = null
    // The server answered 400 to a heartbeat (it predates them): full
    // snapshots only, for the rest of this page.
    let heartbeatUnsupported = false
    const currentDoc = () => (editor as { state?: { doc?: unknown } }).state?.doc
    const unchangedSinceAccepted = () =>
      accepted !== null && accepted.changes === docChanges && accepted.doc === currentDoc()
    const snapshotDone = () => {
      eventsSinceSnapshot.current = 0
      lastSnapshotAt.current = recorderNow()
    }
    /** 'sent'; 'unsupported' (send the document instead); 'failed' (counted
     *  as this interval's attempt, retried on the next one). */
    const sendHeartbeat = async (): Promise<'sent' | 'unsupported' | 'failed'> => {
      if (heartbeatUnsupported) return 'unsupported'
      try {
        await withTimeout(postSnapshotHeartbeat(sessionId, recorderNow()), POST_EVENTS_BOUND_MS)
        snapshotDone()
        snapshotBackoff = 1
        return 'sent'
      } catch (err) {
        if (isTerminal(err)) {
          markDead(err)
          console.warn('[recorder] session gone/sealed — snapshots stopped', err)
          return 'failed'
        }
        if (statusOf(err) === 400) { heartbeatUnsupported = true; return 'unsupported' }
        snapshotDone()
        if (isRequestTimeout(err)) snapshotBackoff = Math.min(MAX_SNAPSHOT_BACKOFF, snapshotBackoff * 2)
        console.warn('[recorder] heartbeat failed; will retry on next interval', err)
        return 'failed'
      }
    }
    const maybeSnapshot = async () => {
      if (!hydrated || sessionDead || !acceptingEvents.current || snapshotting.current) return
      const dueByTime = recorderNow() - lastSnapshotAt.current >= SNAPSHOT_INTERVAL_MS * snapshotBackoff
      const dueByCount = eventsSinceSnapshot.current >= EVENTS_BETWEEN_SNAPSHOTS * snapshotBackoff
      if (!dueByTime && !dueByCount) return
      snapshotting.current = true
      try {
        // Nothing changed since the server took the last copy: say only that
        // the editor is still open.
        if (unchangedSinceAccepted() && await sendHeartbeat() !== 'unsupported') return
        if (sessionDead) return
        const changesAtCapture = docChanges
        const docAtCapture = currentDoc()
        const content = editor.getJSON()
        let bytes: number | null = null
        if (snapshotRefusedAtBytes !== null) {
          bytes = enc.encode(JSON.stringify(content)).length
          if (bytes >= snapshotRefusedAtBytes * 0.9) {
            // Still too large to send: keep the open editor counted as open.
            if (await sendHeartbeat() !== 'sent') snapshotDone()
            return
          }
        }
        try {
          // The snapshot's time joins the reload high-water mark like an
          // event's: playback starts from the latest snapshot at or before a
          // moment, so writing recorded after a reload must not sort before it.
          // Noted before posting: the server may store it even if the answer
          // never arrives.
          const at = recorderNow()
          noteRecordedAt(sessionId, at)
          await api.postSnapshot(sessionId, at, content)
          snapshotDone()
          accepted = { changes: changesAtCapture, doc: docAtCapture }
          snapshotRefusedAtBytes = null
          snapshotBackoff = 1
        } catch (err) {
          if (isTerminal(err)) {
            // The flush path may never run (e.g. nothing typed since submit) —
            // the snapshot path must be able to stop the recorder on its own.
            markDead(err)
            console.warn('[recorder] session gone/sealed — snapshots stopped', err)
          } else {
            // Back off: advance the due-counters so a flapping snapshot endpoint
            // doesn't fire a full-doc POST on EVERY subsequent keystroke (a
            // self-DDoS, esp. in the public sandbox). The periodic timer retries
            // at the normal interval instead.
            snapshotDone()
            if (contentRefusal(err) === 'too_large') {
              snapshotRefusedAtBytes = bytes ?? enc.encode(JSON.stringify(content)).length
            } else if (isRequestTimeout(err)) {
              snapshotBackoff = Math.min(MAX_SNAPSHOT_BACKOFF, snapshotBackoff * 2)
            }
            console.warn('[recorder] snapshot failed; will retry on next interval', err)
          }
        }
      } finally {
        snapshotting.current = false
      }
    }

    flushRef.current = flush
    editor.on('transaction', onTransaction)
    const flushTimer = window.setInterval(() => { void flush() }, FLUSH_INTERVAL_MS)
    const snapshotTimer = window.setInterval(maybeSnapshot, SNAPSHOT_INTERVAL_MS)

    // Durable flush on tab close/hide: a plain fetch can be cancelled
    // mid-unload, losing the last seconds of keystrokes. sendBeacon survives
    // page teardown (queued by the browser, cookies included same-origin).
    const beaconFlush = () => {
      if (!hydrated || sessionDead || buffer.current.length === 0) return
      if (typeof navigator === 'undefined' || !('sendBeacon' in navigator)) return
      // Best-effort COPIES: the buffer is deliberately not cleared. If the
      // beacon lands, the later normal flush of the same events is deduped by
      // clientSeq; if it doesn't, the durable queue still has them for the
      // next visit. Either way nothing is lost and nothing is doubled.
      // Chunks are bounded by real UTF-8 bytes — a single paste event carries
      // its whole ProseMirror slice and browsers cap beacons around 64KB.
      const BEACON_BYTE_BUDGET = 55_000
      const enc = new TextEncoder()
      let i = 0
      while (i < buffer.current.length) {
        let take = 0
        let bytes = 24 // envelope: {"events":[...]}
        while (i + take < buffer.current.length && take < MAX_EVENTS_PER_POST) {
          const next = enc.encode(JSON.stringify(buffer.current[i + take].ev)).length + 1
          if (take > 0 && bytes + next > BEACON_BYTE_BUDGET) break
          bytes += next
          take += 1
        }
        const chunk = buffer.current.slice(i, i + take).map((it) => it.ev)
        const queued = navigator.sendBeacon(
          `/api/sessions/${sessionId}/events`,
          new Blob([JSON.stringify({ events: chunk })], { type: 'application/json' }),
        )
        if (!queued) return // beacon quota exhausted — the durable queue covers the rest
        i += take
      }
    }
    // Attention events: departures from the writing are recorded in the same
    // stream as the writing (agreed design: context the instructor can see —
    // "left the tab twice, ~3 min away" — never a verdict). One 'blur' per
    // departure, one 'focus' per return; duplicates are collapsed. From this
    // build on (2026-11-18) two channels are recorded and marked apart:
    //
    //  - attention: 'visibility' — the writing tab hidden and visible again:
    //    switching tabs, minimizing, the screen locking, and in some browsers
    //    a window fully covering the browser. This is what "Left the tab" and
    //    time away count.
    //  - attention: 'window' — the browser window losing OS focus while the
    //    tab stays visible (a second app placed beside the browser). A weaker
    //    signal, counted separately and shown only as secondary context: it
    //    also fires for an OS dictation or voice-typing panel, a screen
    //    reader's own window, an emoji/IME picker, a password-manager prompt,
    //    and, inside the LMS iframe, every click on the LMS page around it.
    //    Folding it into "Left the tab" made assistive-technology users and
    //    LMS launches look away while they were writing.
    //
    // The tab hiding usually comes with a window blur, in either order, so a
    // window blur is held back for WINDOW_BLUR_SETTLE_MS (keeping its own
    // time and sequence number) and recorded only if the tab is still
    // visible and the window still unfocused then; one that comes while the
    // tab is hidden is ignored. A brief blur (a picker opened and closed) is
    // therefore not recorded. The tab can still hide LATER during a recorded
    // window episode (the window then covered, a lid closed after switching
    // apps), so the stream can carry both channels for one departure; the
    // counting rule merges those (src/lib/sessionMetrics.ts attentionCounts),
    // and every count and the timeline go through it.
    // Older builds recorded either signal, whichever fired first, as one
    // unmarked stream, and a tab opened before the deploy keeps running the
    // old build, so the cut is per client build, not per date: the server
    // keeps the marker per event.
    //
    // While the recorder is frozen for a submit, the departures and returns
    // still update this state, and their events are held (each keeping its
    // own time and sequence number) instead of being dropped. A submit that
    // succeeds discards them (the session is sealed); one that fails records
    // them on resume. Dropping them left the state stale: a return lost
    // during a freeze kept the stream "away", the next departure was then
    // ignored, and one long away episode swallowed the time between.
    let attention: 'here' | 'away' = 'here'
    let windowAway = false
    let pendingWindowBlur: { ts: number; clientSeq: number; timer: ReturnType<typeof setTimeout> } | null = null
    let heldWhileFrozen: BufferItem[] = []
    // The latest tab departure, so pagehide can mark it as an unload when
    // the browser fired visibilitychange first (see onPageHide).
    let lastTabBlur: BufferItem | null = null
    const pushAttention = (
      kind: 'blur' | 'focus', channel: 'visibility' | 'window',
      at: { ts: number; clientSeq: number } = { ts: recorderNow(), clientSeq: nextClientSeq() },
      unload = false,
    ) => {
      const item: BufferItem = { ev: { ts: at.ts, source: kind, delta: 0, steps: [], clientSeq: at.clientSeq, attention: channel } }
      if (unload) item.ev.unload = true
      if (kind === 'blur' && channel === 'visibility') lastTabBlur = item
      if (!acceptingEvents.current) { heldWhileFrozen.push(item); return }
      buffer.current.push(item)
      persist(item)
    }
    releaseFrozenAttention.current = () => {
      const held = heldWhileFrozen
      heldWhileFrozen = []
      if (sessionDead || cancelled) return
      for (const item of held) { buffer.current.push(item); persist(item) }
    }
    const recordAttention = (kind: 'blur' | 'focus', unload = false) => {
      if (sessionDead) return
      if (kind === 'blur' && attention === 'away') return
      if (kind === 'focus' && attention === 'here') return
      attention = kind === 'blur' ? 'away' : 'here'
      pushAttention(kind, 'visibility', undefined, unload)
    }
    const pageHidden = () => document.visibilityState === 'hidden'
    const windowHasFocus = () => (typeof document.hasFocus === 'function' ? document.hasFocus() : false)
    const cancelPendingWindowBlur = () => {
      if (!pendingWindowBlur) return
      clearTimeout(pendingWindowBlur.timer)
      pendingWindowBlur = null
    }
    const onWindowBlur = () => {
      // The weaker window channel is not started while frozen (a held blur
      // is dropped at the freeze too: see dropHeldAttention).
      if (sessionDead || !acceptingEvents.current) return
      if (pageHidden() || attention === 'away' || windowAway || pendingWindowBlur) return
      // The sequence number is taken now, so the event sorts by time and by
      // sequence the same way even if the student types while it is held.
      const at = { ts: recorderNow(), clientSeq: nextClientSeq() }
      const timer = setTimeout(() => {
        pendingWindowBlur = null
        if (sessionDead || !acceptingEvents.current || cancelled) return
        if (pageHidden() || attention === 'away' || windowHasFocus()) return
        windowAway = true
        pushAttention('blur', 'window', at)
      }, WINDOW_BLUR_SETTLE_MS)
      pendingWindowBlur = { ...at, timer }
    }
    const onWindowFocus = () => {
      cancelPendingWindowBlur()
      if (!windowAway || sessionDead) return
      windowAway = false
      pushAttention('focus', 'window')
    }
    window.addEventListener('blur', onWindowBlur)
    window.addEventListener('focus', onWindowFocus)
    dropHeldAttention.current = cancelPendingWindowBlur

    // A reload or a closed tab also hides the tab, and the next page records
    // no return: reported as "Left the tab · 0 ms away", and the next real
    // departure was swallowed into it. A departure during the page's own
    // unload is therefore marked `unload` (src/lib/sessionMetrics.ts reads
    // it). pagehide cannot be cancelled and comes before the tab is hidden in
    // the spec's order; beforeunload comes first on desktop browsers, but
    // Quiz's "leave this page?" prompt can cancel it, so it counts only for
    // a moment. pageshow (back from the back/forward cache) ends it.
    let pageHiding = false
    let unloadArmedAt = Number.NEGATIVE_INFINITY
    const unloading = () => pageHiding || recorderNow() - unloadArmedAt < UNLOAD_ARMED_MS
    const markUnload = (item: BufferItem) => {
      if (item.ev.unload) return
      item.ev.unload = true
      // Already written to the durable queue (or about to be): write it again.
      item.rewrite = true
      if (item.pid !== undefined && !item.acked && !item.setAside) {
        void db.pending.update(item.pid, { ev: item.ev }).catch(() => undefined)
      }
    }
    const onVisibility = () => {
      if (pageHidden()) {
        cancelPendingWindowBlur()
        if (unloading()) recordAttention('blur', true)
        else recordAttention('blur')
        beaconFlush()
      } else {
        recordAttention('focus')
      }
    }
    const onBeforeUnload = () => {
      unloadArmedAt = recorderNow()
      beaconFlush()
    }
    const onPageHide = () => {
      pageHiding = true
      cancelPendingWindowBlur()
      if (attention === 'here') recordAttention('blur', true)
      else if (lastTabBlur && !lastTabBlur.acked && recorderNow() - lastTabBlur.ev.ts < UNLOAD_ARMED_MS) {
        // The browser hid the tab just before pagehide: that departure was
        // this unload. (A beacon has usually already sent the unmarked copy;
        // the durable row and the normal flush carry the marked one, and the
        // server adds the mark to the stored row when that copy arrives as a
        // duplicate: routes/sessions.ts POST /:id/events.)
        markUnload(lastTabBlur)
      }
      beaconFlush()
    }
    const onPageShow = () => {
      pageHiding = false
      unloadArmedAt = Number.NEGATIVE_INFINITY
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('beforeunload', onBeforeUnload)
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)

    return () => {
      cancelled = true
      flushRef.current = null
      editor.off('transaction', onTransaction)
      window.clearInterval(flushTimer)
      window.clearInterval(snapshotTimer)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('blur', onWindowBlur)
      window.removeEventListener('focus', onWindowFocus)
      cancelPendingWindowBlur()
      dropHeldAttention.current = () => {}
      releaseFrozenAttention.current = () => {}
      window.removeEventListener('beforeunload', onBeforeUnload)
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
      void flush(true)
    }
  }, [editor, sessionId, queueRecovered])

  const flushNow = useCallback(async () => {
    const flush = flushRef.current
    if (await hydratedRef.current !== 'ready' || flush !== flushRef.current) return
    await flush?.(true)
  }, [])
  const pendingCount = useCallback(() => buffer.current.length, [buffer])
  /** Unsent edits only: pendingCount() without tab departures and returns,
   *  which are not writing (the stopped-recorder copy counts these). */
  const pendingChangeCount = useCallback(
    () => buffer.current.reduce((n, item) => (isAttentionOnly(item.ev) ? n : n + 1), 0),
    [buffer],
  )
  /** Resolves when the durable queue has been read back — only after this is
   *  pendingCount() trustworthy. 'failed' = IndexedDB could not be read; the
   *  in-memory buffer is still complete for THIS visit, but rows from a
   *  previous visit (if any) are unaccounted for. */
  // A wedged IndexedDB (blocked upgrade, broken profile) must not hang Submit
  // forever on a read-only editor: after a few seconds report 'failed' and
  // let the submit flow apply its own policy.
  const ready = useCallback(
    () => hydratedRef.current,
    [],
  )
  const persistNow = useCallback(async () => {
    await bounded(Promise.all([...writes.current]))
    if (buffer.current.some(item => item.pid === undefined && !item.acked)) {
      throw new Error('Some recording is not durable yet')
    }
  }, [buffer])
  const freezeNow = useCallback(() => {
    acceptingEvents.current = false
    dropHeldAttention.current()
  }, [acceptingEvents, dropHeldAttention])
  const resumeNow = useCallback(() => {
    acceptingEvents.current = true
    releaseFrozenAttention.current()
  }, [acceptingEvents, releaseFrozenAttention])
  return { flushNow, pendingCount, pendingChangeCount, ready, dead, stopReason, setAside, persistNow, freezeNow, resumeNow }
}

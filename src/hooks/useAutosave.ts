import { useEffect, useState } from 'react'
import type { Editor } from '@tiptap/react'
import { db } from '../db/dexie'

type SaveState = 'idle' | 'saving' | 'saved' | 'error'
const AUTOSAVE_DEBOUNCE_MS = 600
// A reopened document must also wait for its previous mount’s cleanup writes.
const documentWrites = new Map<string, Promise<void>>()

export function useAutosave(editor: Editor | null, docId: string) {
  const [saveState, setSaveState] = useState<SaveState>('saved')
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null)

  useEffect(() => {
    if (!editor || !docId) return
    // Everything belongs to this immutable editor/document binding. Cleanup
    // may finish after another document mounts, without touching its state.
    let timer: number | null = null
    let revision = 0, savedRevision = 0
    let content = editor.getJSON()
    let active = true
    let writes = Promise.resolve()
    setSaveState('saved')
    setLastSavedAt(null)

    const flush = () => {
      if (timer !== null) window.clearTimeout(timer)
      timer = null
      const target = revision, snapshot = content
      if (target <= savedRevision) return writes
      writes = (documentWrites.get(docId) ?? Promise.resolve()).then(async () => {
        if (target <= savedRevision) return
        try {
          const now = Date.now()
          const count = await db.docs.update(docId, { content: snapshot, updatedAt: now })
          if (!count) throw new Error('Local document is unavailable.')
          savedRevision = target
          // A completed older save must not mark newer edits as saved.
          if (active) {
            setSaveState(savedRevision === revision ? 'saved' : 'saving')
            setLastSavedAt(now)
          }
        } catch {
          if (active) setSaveState('error')
        }
      })
      documentWrites.set(docId, writes)
      const queued = writes
      void queued.then(() => { if (documentWrites.get(docId) === queued) documentWrites.delete(docId) })
      return writes
    }
    const schedule = () => {
      content = editor.getJSON()
      revision++
      setSaveState('saving')
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => { void flush() }, AUTOSAVE_DEBOUNCE_MS)
    }
    const onVisibility = () => { if (document.visibilityState === 'hidden') void flush() }
    const onUnload = () => { void flush() }
    editor.on('update', schedule)
    window.addEventListener('beforeunload', onUnload)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      active = false
      editor.off('update', schedule)
      window.removeEventListener('beforeunload', onUnload)
      document.removeEventListener('visibilitychange', onVisibility)
      // Uses the latest captured JSON, even if TipTap destroyed the old editor.
      void flush()
    }
  }, [editor, docId])

  return { saveState, lastSavedAt }
}

/**
 * Whether the writing has reached the SERVER, as opposed to this browser
 * (useAutosave above only knows about this browser):
 *  - 'synced'  the recorder's upload backlog is empty: the server has
 *              acknowledged everything recorded so far;
 *  - 'saving'  there is a backlog and the server took something recently
 *              (the normal 2 s upload rhythm);
 *  - 'sending' there is a backlog that has not shrunk for a few seconds;
 *  - 'stalled' nothing has reached the server for minutes while online
 *              (`unsentSince` says since when);
 *  - 'offline' the browser says it has no connection;
 *  - 'stopped' the recorder gave up (sealed, closed, signed out, limit);
 *  - 'local'   the document has no server session: nothing is sent at all;
 *  - 'checking' no recorder is running yet (loading), or it has not read
 *              back its saved queue, so an empty backlog proves nothing.
 */
export type ServerSync = 'synced' | 'saving' | 'sending' | 'stalled' | 'offline' | 'stopped' | 'local' | 'checking'

/** A backlog that has not shrunk for this long shows as sending rather than
 *  saving. The recorder flushes every 2 s, so a healthy connection never
 *  reaches it. */
export const SENDING_AFTER_MS = 5_000
/** No upload progress for this long, while online, is said plainly. */
export const STALLED_AFTER_MS = 120_000

export type SyncTracker = { lastPending: number; progressAt: number }

/**
 * One reading of the server-sync state. `progressAt` moves whenever the
 * backlog is empty or shrank since the last reading (the server acknowledged
 * something), so steady typing over a healthy connection never looks stuck,
 * while a backlog that only grows does. Only an empty backlog is 'synced':
 * events leave the recorder's buffer when the server accepts them, so any
 * backlog means something is not on the server yet. Pure, for tests.
 */
export function readServerSync(
  tracker: SyncTracker,
  o: { now: number; pending: number; online: boolean; dead: boolean; bound: boolean; hydrated: boolean },
): { sync: ServerSync; unsentSince: number | null; tracker: SyncTracker } {
  // Time offline is said as offline; it does not count toward 'stalled'
  // once the connection is back.
  const progressed = !o.online || o.pending === 0 || o.pending < tracker.lastPending || tracker.lastPending === 0
  const next: SyncTracker = { lastPending: o.pending, progressAt: progressed ? o.now : tracker.progressAt }
  const result = (sync: ServerSync) => ({ sync, unsentSince: sync === 'stalled' ? next.progressAt : null, tracker: next })
  if (!o.bound) return result('local')
  if (o.dead) return result('stopped')
  if (!o.online) return result('offline')
  if (!o.hydrated) return result('checking')
  if (o.pending === 0) return result('synced')
  const age = o.now - next.progressAt
  if (age >= STALLED_AFTER_MS) return result('stalled')
  if (age >= SENDING_AFTER_MS) return result('sending')
  return result('saving')
}

/**
 * The page side of the save status: polls the recorder's backlog once a
 * second (and on online/offline), and reads it again after every editor
 * transaction, so a change made since the last poll can never sit under an
 * old 'synced'. `recorder` is null while no recorder runs for this document.
 */
export function useServerSync(recorder: {
  pendingCount: () => number
  ready: () => Promise<'ready' | 'failed'>
  dead: boolean
} | null, bound: boolean, editor?: Pick<Editor, 'on' | 'off'> | null): { sync: ServerSync; unsentSince: number | null } {
  const [state, setState] = useState<{ sync: ServerSync; unsentSince: number | null }>({ sync: bound ? 'checking' : 'local', unsentSince: null })
  const pendingCount = recorder?.pendingCount
  const ready = recorder?.ready
  const dead = recorder?.dead ?? false
  const active = !!recorder
  useEffect(() => {
    let tracker: SyncTracker = { lastPending: 0, progressAt: Date.now() }
    let hydrated = false
    let cancelled = false
    const tick = () => {
      if (cancelled) return
      const online = typeof navigator === 'undefined' || navigator.onLine !== false
      const reading = readServerSync(tracker, {
        now: Date.now(),
        pending: active && pendingCount ? pendingCount() : 0,
        online,
        dead,
        bound,
        // No recorder running (loading, or an issue): no claim about the server.
        hydrated: active && hydrated,
      })
      tracker = reading.tracker
      setState((prev) => prev.sync === reading.sync && prev.unsentSince === reading.unsentSince
        ? prev
        : { sync: reading.sync, unsentSince: reading.unsentSince })
    }
    tick()
    if (active && ready) void ready().then(() => { hydrated = true; tick() }, () => { hydrated = true; tick() })
    const t = window.setInterval(tick, 1000)
    window.addEventListener('online', tick)
    window.addEventListener('offline', tick)
    // After the recorder's own transaction handler, whatever order the
    // handlers were registered in: a microtask runs once they all have.
    const onTransaction = () => { queueMicrotask(tick) }
    editor?.on('transaction', onTransaction)
    return () => {
      cancelled = true
      window.clearInterval(t)
      window.removeEventListener('online', tick)
      window.removeEventListener('offline', tick)
      editor?.off('transaction', onTransaction)
    }
  }, [active, pendingCount, ready, dead, bound, editor])
  return state
}

/**
 * The quiz page's save chip, from the same reading: 'saved' only when the
 * server has everything (an empty backlog after the saved queue was read
 * back); any backlog is 'saving'. Pure, for tests.
 */
export function quizSaveChip(sync: ServerSync): 'saved' | 'saving' | 'offline' | 'dead' {
  if (sync === 'stopped') return 'dead'
  if (sync === 'offline') return 'offline'
  if (sync === 'synced') return 'saved'
  return 'saving'
}

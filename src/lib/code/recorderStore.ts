/**
 * Where the workspace page keeps events the server has not acknowledged yet,
 * so closing the tab or losing the network does not lose work. IndexedDB,
 * one database for all attempts on this browser.
 *
 * When IndexedDB is unavailable (some private windows) the store falls back
 * to memory and says so through `durable`, so the page can warn that work
 * only survives while the tab stays open.
 *
 * Writes to IndexedDB finish after the call returns, and a page that goes
 * away may lose the ones not finished yet (seen in Chrome on a reload). So
 * as the page is hidden or closed it also writes the events still unconfirmed
 * to localStorage, which is synchronous (`spill`); the next `load` adds them
 * back. Each write is committed at once (no wait for the page to say it is
 * done), so it does not depend on the page running again. The memory store
 * (no IndexedDB) spills and reads the spill back the same way.
 *
 * A spill that cannot be written (storage full or blocked) is not silent:
 * `spill` says so, and a small note of how far the events went is left for
 * the next load if even that fits (`unkept`), so the page can tell the student
 * that changes made just before it closed may not have been kept.
 */
import type { CodeEvent } from './protocol'
import type { RecorderStore, RunOutput } from './recorder'

const DB_NAME = 'drafttrace-code'
const EVENTS = 'events'
const META = 'meta'
/** localStorage key of an attempt's spill (see spill). */
export const spillKey = (attemptId: string) => `drafttrace-code-unsent:${attemptId}`
/** localStorage key of the note a page leaves when it could not spill (see AttemptStore.unkept). */
export const unkeptKey = (attemptId: string) => `drafttrace-code-unkept:${attemptId}`

export type AttemptStore = RecorderStore & {
  durable: boolean
  /**
   * Unsent events and run outputs left by an earlier page load, in order, and the writer token they
   * were made under; and `unkept`: the last seq of events an earlier page could not keep here as it
   * went away (its spill failed), or null. The page compares it with what reached the server.
   */
  load(): Promise<{ events: CodeEvent[]; writer: string | null; runs: RunOutput[]; unkept: number | null }>
  putRuns(runs: RunOutput[]): Promise<void>
  setWriter(writer: string): Promise<void>
  /** Forget everything about this attempt (after it is sealed, or at sign-out). */
  clear(): Promise<void>
  /**
   * Synchronously keeps `events` (made under `writer`) for the next `load`, replacing what an
   * earlier call kept: for a page going away, the events whose writes have not finished
   * (Recorder.notStored). With no events it removes what `writer` kept before, never another
   * writer's. Never throws. Returns false when there were events and they could not be kept.
   */
  spill(writer: string, events: CodeEvent[]): boolean
  /** Forgets the note `load` returned as `unkept` (the page has dealt with it). */
  forgetUnkept(): void
}

type Spill = { writer: string; events: CodeEvent[] }

/** A spill as read back from localStorage, or null when there is none or it is not one. */
export function parseSpill(raw: string | null): Spill | null {
  if (!raw) return null
  try {
    const x = JSON.parse(raw) as Partial<Spill> | null
    if (!x || typeof x.writer !== 'string' || !x.writer || !Array.isArray(x.events)) return null
    const events = x.events.filter((e): e is CodeEvent => !!e && typeof e === 'object' && Number.isSafeInteger((e as CodeEvent).seq) && (e as CodeEvent).seq > 0)
    return { writer: x.writer, events }
  } catch {
    return null
  }
}

/**
 * The stored events with a spill added back: its events count only when they were made under the
 * writer the store holds (or it holds none), and an event the store has (same seq) is not added
 * twice. In seq order.
 */
export function withSpill(stored: { events: CodeEvent[]; writer: string | null }, spill: Spill | null): { events: CodeEvent[]; writer: string | null } {
  if (!spill || !spill.events.length || (stored.writer !== null && stored.writer !== spill.writer)) return stored
  const bySeq = new Map<number, CodeEvent>()
  for (const e of spill.events) bySeq.set(e.seq, e)
  for (const e of stored.events) bySeq.set(e.seq, e)
  return { events: [...bySeq.values()].sort((a, b) => a.seq - b.seq), writer: stored.writer ?? spill.writer }
}

/** One attempt's spill and its unkept note in `storage` (localStorage in the page). DOM-free. */
export type SpillSlot = {
  read(): Spill | null
  /** See AttemptStore.spill. */
  write(writer: string, events: CodeEvent[]): boolean
  /** Drops spilled events through `seq` (the server has them), whoever's they are. */
  trim(seq: number): void
  /** Removes the spill and the unkept note. */
  clear(): void
  unkept(): number | null
  forgetUnkept(): void
}

export function spillSlot(attemptId: string, storage: () => Storage | null): SpillSlot {
  const key = spillKey(attemptId)
  const noteKey = unkeptKey(attemptId)
  const get = (k: string): string | null => { try { return storage()?.getItem(k) ?? null } catch { return null } }
  const remove = (k: string) => { try { storage()?.removeItem(k) } catch { /* blocked: nothing to remove then */ } }
  const read = () => parseSpill(get(key))
  return {
    read,
    write(writer, events) {
      if (!events.length) {
        // Only this writer's own: a spill left by another page (another tab, a later claim) stays.
        const held = read()
        if (!held || held.writer === writer) remove(key)
        return true
      }
      try {
        const s = storage()
        if (!s) throw new Error('no storage')
        s.setItem(key, JSON.stringify({ writer, events } satisfies Spill))
        return true
      } catch {
        // Full or blocked. A note of how far the events went may still fit, for the next load to say so.
        const through = Math.max(...events.map((e) => e.seq), unkeptThrough(get(noteKey)) ?? 0)
        try { storage()?.setItem(noteKey, JSON.stringify({ through })) } catch { /* nothing fits: the page says so now */ }
        return false
      }
    },
    trim(seq) {
      const held = read()
      if (!held) return
      const events = held.events.filter((e) => e.seq > seq)
      if (events.length === held.events.length) return
      if (!events.length) { remove(key); return }
      try { storage()?.setItem(key, JSON.stringify({ writer: held.writer, events } satisfies Spill)) } catch { /* the longer one stays; load skips what the server has */ }
    },
    clear() {
      remove(key)
      remove(noteKey)
    },
    unkept: () => unkeptThrough(get(noteKey)),
    forgetUnkept: () => remove(noteKey),
  }
}

function unkeptThrough(raw: string | null): number | null {
  if (!raw) return null
  try {
    const t = (JSON.parse(raw) as { through?: unknown } | null)?.through
    return typeof t === 'number' && Number.isSafeInteger(t) && t > 0 ? t : null
  } catch {
    return null
  }
}

const pageStorage = (): Storage | null => { try { return globalThis.localStorage ?? null } catch { return null } }

type Row = { attempt: string; seq: number; event: CodeEvent }

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** Asks IndexedDB to commit now that every request is placed, rather than after the page has
 *  handled their results (which a busy or closing page may never do). */
function commit(tx: IDBTransaction): void {
  try { (tx as IDBTransaction & { commit?: () => void }).commit?.() } catch { /* finished or aborted already */ }
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => {
      req.result.createObjectStore(EVENTS, { keyPath: ['attempt', 'seq'] })
      req.result.createObjectStore(META)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
    req.onblocked = () => reject(new Error('blocked'))
  })
}

/** No IndexedDB (some private windows): events live as long as the page, and the spill as long as
 *  localStorage keeps it, so what a closing page spilled still reaches the server next time. */
function memoryStore(slot: SpillSlot): AttemptStore {
  let events: CodeEvent[] = []
  let writer: string | null = null
  let runs: RunOutput[] = []
  return {
    durable: false,
    load: async () => ({ ...withSpill({ events: [...events], writer }, slot.read()), runs: [...runs], unkept: slot.unkept() }),
    setWriter: async (w) => { writer = w },
    put: async (evs) => { events.push(...evs) },
    putRuns: async (r) => { runs = [...r] },
    dropThrough: async (seq) => {
      slot.trim(seq)
      events = events.filter((e) => e.seq > seq)
    },
    clear: async () => {
      slot.clear()
      events = []
      writer = null
      runs = []
    },
    spill: (w, evs) => slot.write(w, evs),
    forgetUnkept: () => slot.forgetUnkept(),
  }
}

/** `storage`: where spills go (localStorage; a test passes its own). */
export async function openAttemptStore(attemptId: string, storage: () => Storage | null = pageStorage): Promise<AttemptStore> {
  const slot = spillSlot(attemptId, storage)
  let db: IDBDatabase
  try {
    db = await open()
  } catch {
    return memoryStore(slot)
  }
  const range = (toSeq = Number.MAX_SAFE_INTEGER) => IDBKeyRange.bound([attemptId, 0], [attemptId, toSeq])
  // Run outputs not yet acknowledged, kept beside the writer token in the meta store.
  const runsKey = `${attemptId}#runs`
  return {
    durable: true,
    async load() {
      const tx = db.transaction([EVENTS, META], 'readonly')
      const rows = (await request(tx.objectStore(EVENTS).getAll(range()))) as Row[]
      const writer = (await request(tx.objectStore(META).get(attemptId))) as string | undefined
      const runs = (await request(tx.objectStore(META).get(runsKey))) as RunOutput[] | undefined
      const stored = withSpill({ events: rows.map((r) => r.event), writer: writer ?? null }, slot.read())
      return { ...stored, runs: Array.isArray(runs) ? runs : [], unkept: slot.unkept() }
    },
    spill: (writer, events) => slot.write(writer, events),
    forgetUnkept: () => slot.forgetUnkept(),
    async putRuns(runs) {
      const tx = db.transaction(META, 'readwrite')
      if (runs.length) tx.objectStore(META).put(runs, runsKey)
      else tx.objectStore(META).delete(runsKey)
      commit(tx)
      await done(tx)
    },
    async setWriter(writer) {
      const tx = db.transaction(META, 'readwrite')
      tx.objectStore(META).put(writer, attemptId)
      commit(tx)
      await done(tx)
    },
    async put(events) {
      const tx = db.transaction(EVENTS, 'readwrite')
      const store = tx.objectStore(EVENTS)
      for (const event of events) store.put({ attempt: attemptId, seq: event.seq, event } satisfies Row)
      commit(tx)
      await done(tx)
    },
    async dropThrough(seq) {
      slot.trim(seq)
      const tx = db.transaction(EVENTS, 'readwrite')
      tx.objectStore(EVENTS).delete(range(seq))
      commit(tx)
      await done(tx)
    },
    async clear() {
      slot.clear()
      const tx = db.transaction([EVENTS, META], 'readwrite')
      tx.objectStore(EVENTS).delete(range())
      tx.objectStore(META).delete(attemptId)
      tx.objectStore(META).delete(runsKey)
      commit(tx)
      await done(tx)
    },
  }
}

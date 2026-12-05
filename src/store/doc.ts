import { create } from 'zustand'
import { uid } from '../lib/uid'
import { db, type DocRecord } from '../db/dexie'
import { api, http } from '../lib/api'
import { recoverQuizBase as recoverSessionBase } from '../lib/quizRecovery'
import { noticeGate } from '../lib/noticeGate'

const EMPTY_CONTENT = {
  type: 'doc',
  content: [{ type: 'paragraph' }],
}

function newDoc(): DocRecord {
  const now = Date.now()
  return {
    id: uid(),
    sessionId: null,
    title: 'Untitled document',
    content: EMPTY_CONTENT,
    createdAt: now,
    updatedAt: now,
  }
}

/** A document as the list needs it: everything but the content. */
export type DocListEntry = Omit<DocRecord, 'content'>
export function docListEntry(d: DocRecord | DocListEntry): DocListEntry {
  return { id: d.id, sessionId: d.sessionId, assignmentId: d.assignmentId, title: d.title, createdAt: d.createdAt, updatedAt: d.updatedAt }
}

/**
 * The student page's document list, without re-reading every document.
 * `ids` is IndexedDB's own recency order (an index-only read, cheap to watch:
 * the autosave after every pause in typing changes it). `known` is what this
 * tab already has the metadata for: the store, which every create, rename,
 * removal and session binding updates. Ids IndexedDB no longer has are
 * dropped; ids this tab has never seen (made in another tab) come back as
 * `missing`, for the caller to read once. Before the first `ids` arrive the
 * known list is used as it is.
 */
export function orderDocList(
  ids: readonly string[] | undefined,
  known: ReadonlyArray<DocListEntry>,
): { list: DocListEntry[]; missing: string[] } {
  if (!ids) return { list: known.map(docListEntry), missing: [] }
  const byId = new Map<string, DocListEntry>()
  for (const d of known) if (!byId.has(d.id)) byId.set(d.id, d)
  const list: DocListEntry[] = []
  const missing: string[] = []
  for (const id of ids) {
    const d = byId.get(id)
    if (d) list.push(docListEntry(d))
    else missing.push(id)
  }
  return { list, missing }
}

type DocStore = {
  currentDocId: string | null
  docs: DocRecord[]
  darkMode: boolean
  _initPromise: Promise<void> | null
  /** The last openAssignment's result: which session it opened and whether
   *  the server created it just now (a new attempt). */
  lastOpen: { assignmentId: string; sessionId: string; created: boolean } | null

  init: (opts?: { skipDefaultDoc?: boolean }) => Promise<void>
  /** Open (or create) this student's doc for a Canvas/LTI assignment.
   *  Resolves with the attempt number, or throws (assignment locked/closed).
   *  `reopenSubmitted`: when every attempt is already submitted, show the
   *  latest one (sealed, read-only) instead of starting a new attempt. For
   *  a launch link reopened to check a submission; a new attempt is only
   *  ever started from an explicit, confirmed choice. */
  openAssignment: (assignmentId: string, opts?: { reopenSubmitted?: boolean }) => Promise<number>
  bindSession: (id: string) => Promise<void>
  select: (id: string) => void
  create: () => Promise<void>
  rename: (id: string, title: string) => Promise<void>
  remove: (id: string) => Promise<void>
  toggleDark: () => void
}

/** Bind an unbound local document once, without replacing an existing history. */
async function ensureSessionUnlocked(doc: DocRecord): Promise<DocRecord> {
  if (doc.sessionId) return doc
  // Never create a session before the student has seen the data notice.
  await noticeGate.wait()
  try {
    const { session } = await api.createSession({
      title: doc.title,
      assignmentId: doc.assignmentId ?? undefined,
    })
    // Legacy/offline local text is an initial snapshot, not invented typing
    // events. Establish its base before this session becomes editable.
    await api.postSnapshot(session.id, Date.now(), doc.content)
    const updated: DocRecord = { ...doc, sessionId: session.id }
    await db.docs.update(doc.id, { sessionId: session.id })
    return updated
  } catch (err) {
    console.warn('[doc] could not create server session — recording disabled for this doc', err)
    return doc
  }
}

const sessionBindings = new Map<string, Promise<DocRecord>>()
async function ensureSession(doc: DocRecord): Promise<DocRecord> {
  const existing = sessionBindings.get(doc.id)
  if (existing) return existing
  const bind = async () => {
    // Every path (init/create/reconnect) rereads inside the same browser lock.
    const current = await db.docs.get(doc.id)
    if (!current) throw new Error('Local document is unavailable.')
    return ensureSessionUnlocked(current)
  }
  const task = (async () => {
    if (typeof navigator !== 'undefined' && navigator.locks) {
      return navigator.locks.request(`document-session-${doc.id}`, bind)
    }
    return bind()
  })().finally(() => { sessionBindings.delete(doc.id) })
  sessionBindings.set(doc.id, task)
  return task
}

const openInflight = new Map<string, Promise<number>>()
/** Server titles are sent once typing pauses, not on every keystroke. */
const TITLE_PATCH_DELAY_MS = 800
const titlePatches = new Map<string, { timer: ReturnType<typeof setTimeout>; send: (leaving: boolean) => void }>()
/** pagehide fired and no pageshow since: the page is being left or reloaded. */
let pageLeaving = false
const pageHidden = () =>
  pageLeaving || (typeof document !== 'undefined' && document.visibilityState === 'hidden')
function sendTitle(sessionId: string, title: string, leaving: boolean) {
  // Fire-and-forget; failure doesn't block the rename. A page being hidden
  // or closed sends with keepalive: a plain request can be cancelled by the
  // unload, and the title typed just before a reload was lost on the server.
  const req = leaving
    ? http(`/api/sessions/${sessionId}`, { method: 'PATCH', body: JSON.stringify({ title }), keepalive: true })
    : api.patchSession(sessionId, { title })
  req.catch(() => undefined)
}
function scheduleTitlePatch(sessionId: string, title: string) {
  const previous = titlePatches.get(sessionId)
  if (previous) clearTimeout(previous.timer)
  titlePatches.delete(sessionId)
  // The page is going away: no timer would fire, so send it now.
  if (pageHidden()) { sendTitle(sessionId, title, true); return }
  const send = (leaving: boolean) => {
    titlePatches.delete(sessionId)
    sendTitle(sessionId, title, leaving)
  }
  titlePatches.set(sessionId, { timer: setTimeout(() => send(false), TITLE_PATCH_DELAY_MS), send })
}
/** Send any title still waiting (the tab is being hidden or closed). */
export function flushTitlePatches() {
  for (const pending of [...titlePatches.values()]) {
    clearTimeout(pending.timer)
    pending.send(true)
  }
}
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushTitlePatches()
  })
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', () => { pageLeaving = true; flushTitlePatches() })
  window.addEventListener('pageshow', () => { pageLeaving = false })
}
const bindingInflight = new Map<string, Promise<void>>()

type StoreGet = () => Pick<DocStore, 'docs'>
type StoreSet = (partial: Partial<Pick<DocStore, 'docs' | 'currentDocId'>> | ((s: DocStore) => Partial<DocStore>)) => void

/** The latest attempt when every attempt on this assignment is submitted,
 *  with its server session; null when there is an open attempt, no attempt,
 *  or the check cannot be made (the caller then asks the server as before:
 *  a failed pre-check must never lock a student out). */
async function latestSubmittedAttempt(assignmentId: string) {
  try {
    const { assignments } = await api.myAssignments()
    const attempts = assignments.find((a) => a.id === assignmentId)?.attempts ?? []
    if (attempts.length === 0 || attempts.some((t) => !t.submittedAt)) return null
    const latest = attempts.reduce((a, b) => (b.attempt > a.attempt ? b : a))
    const { session } = await api.getSession(latest.sessionId)
    return session.submittedAt ? { session, attempt: latest.attempt } : null
  } catch {
    return null
  }
}

async function openAssignmentInner(
  assignmentId: string,
  get: StoreGet,
  set: StoreSet,
  opts?: { reopenSubmitted?: boolean },
): Promise<number> {
  const submitted = opts?.reopenSubmitted ? await latestSubmittedAttempt(assignmentId) : null
  // The server owns "this student's session for this assignment" so it
  // resumes across launches — and enforces the availability window (a
  // locked/closed assignment throws and the caller shows why).
  await noticeGate.wait() // may create a fresh attempt: the data notice comes first
  const opened = submitted ? { ...submitted, created: false } : await api.sessionForAssignment(assignmentId)
  const { session, attempt } = opened
  set(() => ({ lastOpen: { assignmentId, sessionId: session.id, created: opened.created === true } }))
  const existing = get().docs.find((d) => d.sessionId === session.id)
  if (existing) {
    set({ currentDocId: existing.id })
    return attempt
  }
  // Recover before publishing a local row. A failed fetch must never leave
  // an empty replacement that subsequent opens mistake for the saved draft.
  const content = session.submittedAt
    ? (await api.getSessionDoc(session.id)).content
    : await recoverSessionBase({
    read: () => db.pending.where('sessionId').equals(session.id).toArray(),
    post: (events) => api.postEvents(session.id, events),
    remove: (ids) => db.pending.bulkDelete(ids),
    doc: () => api.getSessionDoc(session.id),
  })
  const now = Date.now()
  const doc: DocRecord = {
    id: uid(),
    sessionId: session.id,
    assignmentId,
    title: session.title,
    content: content as DocRecord['content'],
    createdAt: now,
    updatedAt: now,
  }
  // Separate tabs can finish the same recovery concurrently. The final
  // lookup/insert is one IndexedDB transaction, so they share one local row.
  const stored = await db.transaction('rw', db.docs, async () => {
    const shared = await db.docs.where('sessionId').equals(session.id).first()
    if (shared) return shared
    await db.docs.put(doc)
    return doc
  })
  set((s: DocStore) => ({
    docs: [stored, ...s.docs.filter((d) => d.id !== stored.id)],
    currentDocId: stored.id,
  }))
  return attempt
}

export const useDocStore = create<DocStore>((set, get) => ({
  currentDocId: null,
  docs: [],
  _initPromise: null,
  lastOpen: null,
  // Default to LIGHT for everyone; only go dark if the user explicitly toggled it.
  // (Previously followed the OS preference, which made it dark on dark-mode machines.)
  darkMode: typeof window !== 'undefined' && localStorage.getItem('asu-writer:dark') === '1',

  init: (opts) => {
    const existingPromise = get()._initPromise
    if (existingPromise) return existingPromise
    const p = (async () => {
      const existing = await db.docs.orderBy('updatedAt').reverse().toArray()
      if (existing.length === 0) {
        // A Canvas launch (?assignment=...) calls openAssignment right after
        // init and creates the real assignment doc + session. Creating a default
        // "Untitled" doc here would orphan a personal doc + waste a session on
        // every launch — so skip it when a launched assignment is pending.
        if (opts?.skipDefaultDoc) {
          set({ docs: [], currentDocId: null })
        } else {
          const d = newDoc()
          await db.docs.put(d)
          const withSession = await ensureSession(d)
          set({ docs: [withSession], currentDocId: withSession.id })
        }
      } else {
        // Validate every doc's session (and back-fill missing ones) — a dead
        // session reference must never silently disable recording.
        const withSessions = await Promise.all(existing.map((d) => ensureSession(d)))
        set({ docs: withSessions, currentDocId: withSessions[0].id })
      }
      const dark = get().darkMode
      document.documentElement.classList.toggle('dark', dark)
    })()
    const guarded = p.catch((error) => {
      set({ _initPromise: null })
      throw error
    })
    set({ _initPromise: guarded })
    return guarded
  },

  openAssignment: async (assignmentId, opts) => {
    if (!assignmentId) throw new Error('missing assignment id')
    // Concurrent calls for the same assignment (React StrictMode double-effect,
    // fast double-click) must coalesce, or both create a Dexie doc for the same
    // server session and the duplicate is un-deletable in the sidebar.
    const key = `${opts?.reopenSubmitted ? 'view' : 'open'}:${assignmentId}`
    const inflight = openInflight.get(key)
    if (inflight) return inflight
    const run = (async () => {
      try {
        return await openAssignmentInner(assignmentId, get, set, opts)
      } finally {
        openInflight.delete(key)
      }
    })()
    openInflight.set(key, run)
    return run
  },

  bindSession: async (id) => {
    const active = bindingInflight.get(id)
    if (active) return active
    const bind = async () => {
      const doc = await db.docs.get(id)
      if (!doc) throw new Error('Local document is unavailable.')
      const updated = await ensureSession(doc)
      if (!updated.sessionId) throw new Error('Could not connect this document. Reconnect and retry.')
      set(s => ({ docs: s.docs.map(d => d.id === id ? updated : d) }))
    }
    const task = bind().finally(() => { bindingInflight.delete(id) })
    bindingInflight.set(id, task)
    return task
  },

  select: (id) => set({ currentDocId: id }),

  create: async () => {
    const d = newDoc()
    await db.docs.put(d)
    const withSession = await ensureSession(d)
    set((s) => ({ docs: [withSession, ...s.docs], currentDocId: withSession.id }))
  },

  rename: async (id, title) => {
    const trimmed = title.trim() || 'Untitled document'
    const now = Date.now()
    // Scheduled before the local write: a rename made while the page is
    // being left must reach the server request before the page is gone.
    const doc = get().docs.find((d) => d.id === id)
    if (doc?.sessionId) scheduleTitlePatch(doc.sessionId, trimmed)
    await db.docs.update(id, { title: trimmed, updatedAt: now })
    set((s) => ({
      docs: s.docs.map((d) => (d.id === id ? { ...d, title: trimmed, updatedAt: now } : d)),
    }))
  },

  remove: async (id) => {
    await db.docs.delete(id)
    await db.events.where('docId').equals(id).delete()
    const docs = get().docs.filter((d) => d.id !== id)
    let currentDocId = get().currentDocId
    if (currentDocId === id) currentDocId = docs[0]?.id ?? null
    if (docs.length === 0) {
      const d = newDoc()
      await db.docs.put(d)
      const withSession = await ensureSession(d)
      set({ docs: [withSession], currentDocId: withSession.id })
    } else {
      set({ docs, currentDocId })
    }
  },

  toggleDark: () => {
    const next = !get().darkMode
    localStorage.setItem('asu-writer:dark', next ? '1' : '0')
    document.documentElement.classList.toggle('dark', next)
    set({ darkMode: next })
  },
}))

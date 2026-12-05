import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Extension } from '@tiptap/core'
import { isDeletedAttempt, useWorkspaceSession } from '../hooks/useWorkspaceSession'
import { useEditor } from '@tiptap/react'
import { Link, Navigate, useLocation } from 'react-router-dom'
import {
  FileText,
  Plus,
  Trash2,
  Moon,
  Sun,
  PanelLeftClose,
  PanelLeft,
  Sparkles,
  BookMarked,
  Send,
  Loader2,
  GraduationCap,
  LockKeyhole,
  ClipboardList,
  ExternalLink,
  Download,
} from '../ui/icons'
import { demoRequestMailto } from '../ui/contact'
import { docListEntry, orderDocList, useDocStore, type DocListEntry } from '../store/doc'
import { Editor } from '../editor/Editor'
import type { SaveState } from '../editor/StatusBar'
import { Sidebar } from '../editor/Sidebar'
import { SubmitConfirmDialog, type SubmitState } from '../editor/SubmitConfirmDialog'
import { PasteToast, type PendingPaste } from '../editor/PasteToast'
import { ImageNoticeToast } from '../editor/ImageNoticeToast'
import { SourcePopover } from '../editor/SourcePopover'
import { DisclosureDialog } from '../editor/DisclosureDialog'
import { ReadOnlyDocument } from '../editor/extensions/ReadOnlyDocument'
import { bounded } from '../lib/quizRecovery'
import { drainSubmission } from '../lib/submissionDrain'
import { extensions } from '../editor/extensions'
import { PasteCapture, clearPending } from '../editor/extensions/PasteCapture'
import { matchesAiMessage } from '../lib/aiSourceRegistry'
import { useAiAnswerRegistry } from '../hooks/useChatRegistry'
import { useAutosave, useServerSync } from '../hooks/useAutosave'
import { useSessionRecorder } from '../hooks/useSessionRecorder'
import { setAsideCopy } from '../lib/recorderQuarantine'
import { useCurrentUser } from '../hooks/useCurrentUser'
import Landing from '../components/Landing'
import { StudentOnboarding } from '../components/Onboarding'
import { useDataNotice } from '../hooks/useDataNotice'
import { RoleSwitcher, isLtiUser } from '../components/RoleSwitcher'
import { api, type Source, type SourceInput, type SubmissionDisclosure } from '../lib/api'
import { AssignmentHome, type MyAssignment } from '../components/AssignmentHome'
import { ConfirmDialog } from '../components/ConfirmDialog'
import {
  ASSIGNMENT_CLOSE_GRACE_MS,
  ASSIGNMENT_CLOSE_WARNING_MS,
  IS_DEV_BUILD,
  assignmentCloseNotice,
  describeAuthError,
  downloadName,
  downloadTextFile,
  sealedAttemptAction,
  serverAskedToWait,
  serverWaitCopy,
  withoutStatus,
} from '../lib/studentUx'
import { db } from '../db/dexie'
import { recorderStoppedCopy } from '../lib/recorderStopped'
import { RecoveryDownloads } from '../editor/RecoveryDownloads'
import { useLiveQuery } from 'dexie-react-hooks'
import { WIDE_LAYOUT_QUERY, matchesMedia, useMediaQuery } from '../hooks/useMediaQuery'
import { when } from '../lib/dateFormat'

const MIN_SUBMIT_CHARS = 50

/** Did this browser hold an attempt of this assignment, other than the one
 *  now open, that staff deleted? The server cannot say this by itself (its
 *  deletion record lists attempt ids, not students), so only a browser that
 *  kept the earlier attempt's id can be told. Asks the server once per such
 *  local document; any failure counts as no. */
async function earlierAttemptDeleted(assignmentId: string, open: string): Promise<boolean> {
  const { docs } = useDocStore.getState()
  const others = [...new Set(docs
    .filter((d) => d.assignmentId === assignmentId && d.sessionId && d.sessionId !== open)
    .map((d) => d.sessionId as string))]
  for (const sid of others) {
    try { await bounded(api.getSession(sid), 15_000) } catch (err) { if (isDeletedAttempt(err)) return true }
  }
  return false
}

/** The assignment's window dates for a gate message, or null if the list
 *  cannot be loaded (the message then has no date). */
async function assignmentInfo(assignmentId: string) {
  try {
    const { assignments } = await api.myAssignments()
    return assignments.find((a) => a.id === assignmentId) ?? null
  } catch {
    return null
  }
}
// Don't pester the student with a toast for tiny pastes (a few chars).
// 40 chars ≈ ~8 words; below this it's almost never worth attributing.
const MIN_PASTE_CHARS_FOR_TOAST = 40

type RightTab = 'ask' | 'sources'

export default function Student() {
  const userState = useCurrentUser()
  // The data notice comes before any session exists: a student's documents
  // and attempts are only created (init / openAssignment below) once this
  // identity has acknowledged it, so every new session is stamped truthfully.
  const notice = useDataNotice(userState.status === 'ready' ? userState.user : null)
  const noticeSettled = notice.status === 'acknowledged' || notice.status === 'not_applicable'
  const { currentDocId, docs: storeDocs, darkMode, init, openAssignment, select, create, remove, rename, toggleDark, bindSession } =
    useDocStore()
  // Phones: the document list and the assistant panel open OVER the editor
  // (they took 64 + 80 of a 375px screen side by side, leaving ~119px to
  // write in), and the list starts closed.
  const wide = useMediaQuery(WIDE_LAYOUT_QUERY)
  const [leftOpen, setLeftOpen] = useState(() => matchesMedia(WIDE_LAYOUT_QUERY))
  const [rightOpen, setRightOpen] = useState(false)
  const [rightTab, setRightTab] = useState<RightTab>('ask')
  const [titleLocked, setTitleLocked] = useState(false)

  // Assignment-first flow: students land on their assignment list and step
  // INTO the editor — except Canvas launches, which carry ?assignment and go
  // straight to that assignment's workspace.
  const launchedAssignment = useMemo(
    () => new URLSearchParams(window.location.search).get('assignment'),
    [],
  )
  // Inside the Canvas iframe the workspace is cramped — offer a full-window
  // escape hatch (the LTI cookie is SameSite=None, so the new tab stays
  // logged in).
  const embedded = useMemo(() => {
    try {
      return window.self !== window.top
    } catch {
      return true
    }
  }, [])
  const [view, setView] = useState<'home' | 'editor'>(launchedAssignment ? 'editor' : 'home')
  const [homeRefresh, setHomeRefresh] = useState(0)
  /** The session of a new attempt the server created in place of one this
   *  browser held and staff deleted (see earlierAttemptDeleted): said on
   *  that attempt, in this page load. */
  const [deletedEarlier, setDeletedEarlier] = useState<string | null>(null)
  /** Bumped to open the launched assignment again after a rate limit passes. */
  const [launchRetry, setLaunchRetry] = useState(0)
  const launchWaited = useRef(false)
  const [gateMsg, setGateMsg] = useState<string | null>(null)
  const gateTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Published-assignment metadata (due dates, my attempts) — powers the editor
  // header chip and the submitted-lock banner.
  const [assignments, setAssignments] = useState<MyAssignment[]>([])
  // What the first-run data notice says about Ask AI: nothing on a server
  // with no AI provider; for a Canvas launch, what is true of that
  // assignment (Off: nothing; Clarify only: the draft is not sent); else the
  // broader Coach wording, as before (unknown counts as available). The Ask
  // AI panel says where a question goes again before the first one.
  const askAiOnServer = !(userState.status === 'ready' && userState.askAiAvailable === false)
  const launchedRow = launchedAssignment ? assignments.find((a) => a.id === launchedAssignment) : undefined
  const noticeAi = !askAiOnServer
    ? { aiEnabled: false }
    : launchedRow
      ? { aiEnabled: launchedRow.aiEnabled !== false, aiLevel: launchedRow.aiLevel }
      : { aiEnabled: true }
  // The active session's server state; a submitted session is a sealed record.
  const [sessionLockedByStatus, setSessionLocked] = useState(false)
  const [sealedSessions, setSealedSessions] = useState<Set<string>>(() => new Set())
  /** Sessions whose submit the server refused because the assignment (or
   *  the attempt's time) had closed: read-only, with the reason. */
  const [closedSessions, setClosedSessions] = useState<Map<string, string>>(() => new Map())
  const [submitState, setSubmitState] = useState<SubmitState>({ status: 'idle' })
  const [submissionHolds, setSubmissionHolds] = useState<Set<string>>(() => new Set())
  const submittingSessions = useRef(new Set<string>())
  const submissionCompletions = useRef(new Map<string, { promise: Promise<void>; resolve: () => void; uncertain: boolean }>())
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  const showGate = useCallback((msg: string, durationMs = 8000) => {
    setGateMsg(msg)
    if (gateTimer.current) clearTimeout(gateTimer.current)
    gateTimer.current = setTimeout(() => setGateMsg(null), durationMs)
  }, [])
  const dismissGate = useCallback(() => {
    if (gateTimer.current) clearTimeout(gateTimer.current)
    setGateMsg(null)
  }, [])

  const refreshAssignments = useCallback(() => {
    if (userState.status !== 'ready' || userState.user.role === 'instructor') return
    api
      .myAssignments()
      .then((r) => setAssignments(r.assignments))
      .catch(() => undefined)
  }, [userState])

  useEffect(() => {
    refreshAssignments()
  }, [refreshAssignments, homeRefresh])

  /** Opens an assignment's workspace. Resolves to null on success, or to a
   *  student-readable reason — the caller decides where to show it and always
   *  gets control back, so no button is left spinning. */
  const enterAssignment = useCallback(
    async (aid: string): Promise<string | null> => {
      try {
        await openAssignment(aid)
        setView('editor')
        // The open may have just created a session (a fresh attempt) — re-pull
        // so the header's attempt chip reflects it.
        setHomeRefresh((n) => n + 1)
        return null
      } catch (err) {
        setHomeRefresh((n) => n + 1) // re-pull — the window may have just changed
        return assignmentGateMessage(err, await assignmentInfo(aid))
      }
    },
    [openAssignment],
  )
  // Destructive / irreversible choices are confirmed in-app.
  const [confirmAttempt, setConfirmAttempt] = useState(false)
  const submitButtonRef = useRef<HTMLButtonElement>(null)
  const [startingAttempt, setStartingAttempt] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState<{ id: string; title: string } | null>(null)

  // Paste-attribution state.
  const [pendingPaste, setPendingPaste] = useState<PendingPaste | null>(null)
  const [popoverPaste, setPopoverPaste] = useState<PendingPaste | null>(null)
  const [manualPopover, setManualPopover] = useState(false)
  const [sources, setSources] = useState<Source[]>([])
  // Recent pastes (last 5) so a student can attribute AFTER the toast expires —
  // the popover-from-toast was the only linking path, and it died at 18s.
  const [recentPastes, setRecentPastes] = useState<PendingPaste[]>([])
  // Disclosure state. `disclosureOpen` shows the modal; `pendingDisclosure`
  // holds the answers (or skip) until the detection round-trip finishes.
  const [disclosureOpen, setDisclosureOpen] = useState(false)
  const pendingDisclosure = useRef<SubmissionDisclosure | null>(null)

  // Ref pattern keeps the editor's onPaste callback stable across React renders
  // while still seeing the latest setState closures.
  const onPasteRef = useRef<(info: PendingPaste & { ownText?: boolean }) => void>(() => {})
  useEffect(() => {
    onPasteRef.current = (info) => {
      if (info.textLength < MIN_PASTE_CHARS_FOR_TOAST) return
      // A paste of THIS session's own Ask-AI answer is sanctioned, frictionless
      // positive-AI use — the recorder already auto-attributes it as internal_ai,
      // so don't nag the student to "tag the source" (contradicts the story).
      if (matchesAiMessage(info.text)) return
      // A copy of the student's own text from this same document is not a
      // source to cite: no prompt, and not listed as a paste without a source.
      // The record is unchanged: the report counts the copy as the student's
      // own once it stands in for its original (a move), and as pasted while
      // it sits beside the original (a duplicate adds no new writing).
      if (info.ownText) return
      setPendingPaste(info)
      setRecentPastes((prev) => [info, ...prev].slice(0, 5))
    }
  })

  useEffect(() => {
    if (userState.status !== 'ready' || !noticeSettled) return
    const uid = userState.user.id
    void (async () => {
      // Local docs (IndexedDB) are per-BROWSER, but identities (esp. throwaway
      // demo guests) change under the same browser. If the server user differs
      // from the last owner of this local store, wipe it — otherwise a new
      // guest inherits the previous visitor's text bound to a session with no
      // matching keystrokes (incoherent provenance + a privacy leak).
      const OWNER_KEY = 'asu-writer:owner'
      try {
        if (localStorage.getItem(OWNER_KEY) !== uid) {
          await db.docs.clear()
          await db.events.clear()
          localStorage.setItem(OWNER_KEY, uid)
        }
      } catch { /* storage unavailable — proceed; server state still wins */ }
      await init({ skipDefaultDoc: !!launchedAssignment })
    })().then(() => {
      // Launched from a Canvas assignment? Open this student's bound session.
      // Reopening the launch link after submitting shows the submitted
      // attempt; a new attempt starts only from the confirmed button.
      if (launchedAssignment) {
        void openAssignment(launchedAssignment, { reopenSubmitted: true })
          .then(() => {
            // Back from the wait of a rate-limited first try (only then).
            if (launchWaited.current) { launchWaited.current = false; setView('editor') }
            setHomeRefresh((n) => n + 1) // pick up the fresh attempt for the header chip
            // Said once, on the attempt the server has just created in place
            // of one staff deleted; never on a resumed or submitted attempt.
            const opened = useDocStore.getState().lastOpen
            if (opened?.assignmentId !== launchedAssignment || !opened.created) return
            void earlierAttemptDeleted(launchedAssignment, opened.sessionId).then((gone) => {
              if (gone && mounted.current) setDeletedEarlier(opened.sessionId)
            })
          })
          .catch(async (err) => {
            // The server asked this page to slow down (many reloads in a
            // short time): say so, and open it again by itself afterwards.
            const wait = serverAskedToWait(err)
            if (wait) {
              // Not over some other document while it waits.
              launchWaited.current = true
              setView('home')
              showGate(serverWaitCopy(wait, 'The assignment opens'), wait.retryMs + 2_000)
              window.setTimeout(() => { if (mounted.current) setLaunchRetry((n) => n + 1) }, wait.retryMs)
              return
            }
            // Locked/closed assignment: fall back to the home list with the
            // reason, long enough to read (it is the only explanation).
            setView('home')
            showGate(assignmentGateMessage(err, await assignmentInfo(launchedAssignment)), 20_000)
          })
      }
    })
  }, [init, openAssignment, userState.status, launchedAssignment, showGate, noticeSettled, launchRetry])

  // The document list. Watching the whole docs table re-read every document,
  // full content and embedded images included, after each autosave. Now the
  // watched query reads only the recency index (ids), the titles come from
  // the store, and only a document this tab has never seen (made in another
  // tab) is read once. See orderDocList.
  const docIds = useLiveQuery(() => db.docs.orderBy('updatedAt').reverse().primaryKeys(), [])
  const [otherTabDocs, setOtherTabDocs] = useState<Map<string, DocListEntry>>(() => new Map())
  const docList = useMemo(
    () => orderDocList(docIds, [...storeDocs, ...otherTabDocs.values()]),
    [docIds, storeDocs, otherTabDocs],
  )
  const docs = docList.list
  const missingDocIds = docList.missing.join('\n')
  const requestedDocIds = useRef(new Set<string>())
  useEffect(() => {
    const ids = missingDocIds ? missingDocIds.split('\n').filter((id) => !requestedDocIds.current.has(id)) : []
    if (ids.length === 0) return
    for (const id of ids) requestedDocIds.current.add(id)
    void db.docs.bulkGet(ids).then((rows) => {
      if (!mounted.current) return
      setOtherTabDocs((previous) => {
        const next = new Map(previous)
        for (const row of rows) if (row) next.set(row.id, docListEntry(row))
        return next
      })
    }).catch(() => { for (const id of ids) requestedDocIds.current.delete(id) })
  }, [missingDocIds])
  // The open document, read fresh from IndexedDB (its content seeds the
  // editor). Only this one document is re-read when it is saved. The hook
  // keeps the previous document's row while a new id loads, so a row for any
  // other id is treated as not loaded yet.
  const currentRow = useLiveQuery(() => (currentDocId ? db.docs.get(currentDocId) : undefined), [currentDocId])
  const current = currentRow && currentRow.id === currentDocId ? currentRow : undefined

  const sessionLocked = sessionLockedByStatus || (!!current?.sessionId && sealedSessions.has(current.sessionId))
  const bindingsInFlight = useRef(new Set<string>())
  const retryBinding = useCallback(async () => {
    const id = current?.id
    if (!id || current?.sessionId || bindingsInFlight.current.has(id)) return
    bindingsInFlight.current.add(id)
    try { await bindSession(id) }
    catch (err) {
      if (mounted.current && useDocStore.getState().currentDocId === id) showGate((err as Error).message)
    } finally { bindingsInFlight.current.delete(id) }
  }, [current?.id, current?.sessionId, bindSession, showGate])
  useEffect(() => {
    if (!current || current.sessionId) return
    void retryBinding()
    const online = () => { void retryBinding() }
    window.addEventListener('online', online)
    return () => window.removeEventListener('online', online)
  }, [current?.id, current?.sessionId, retryBinding])

  // Public "Try it now" guests: drop them straight into the editor (their default
  // doc + session was created by init), and show a CTA to request a live demo (their own
  // report is no longer available to anonymous visitors).
  const isGuest = userState.status === 'ready' && userState.user.handle.startsWith('guest-')
  // The deployment's contact address for that CTA (DEMO_CONTACT_EMAIL); none set, no CTA.
  const contactEmail = userState.status === 'ready' ? userState.contactEmail : undefined
  // Demo routing: the chooser (Landing) owns "/", the guest editor owns "/write".
  const { pathname } = useLocation()
  const atWrite = pathname === '/write'
  const guestOpened = useRef(false)
  useEffect(() => {
    if (!isGuest || !atWrite || guestOpened.current) return
    const personal = docs.find((d) => !d.assignmentId)
    if (!personal) return
    guestOpened.current = true
    void (async () => {
      let target = personal
      // Returning guest whose draft was submitted: the session is sealed, so
      // resuming it means a read-only editor with no escape. Start them on a
      // fresh, writable draft instead (the old one stays in the sidebar).
      if (personal.sessionId) {
        try {
          const { session } = await api.getSession(personal.sessionId)
          if (session.submittedAt) target = null as unknown as typeof personal
        } catch { /* dead session — ensureSession already re-minted or will */ }
      }
      if (target) select(target.id)
      else await create()
      setView('editor')
      // Drop any vestigial query (?try=1 from old links) for a clean URL.
      if (location.search) history.replaceState(null, '', '/write')
    })()
  }, [isGuest, atWrite, docs, select, create])

  const candidateEditor = useEditor(
    {
      extensions: [
        ...extensions,
        ReadOnlyDocument,
        Extension.create({ name: 'documentBinding', addStorage: () => ({ id: current?.id, sid: current?.sessionId }) }),
        PasteCapture.configure({
          onPaste: (info) => onPasteRef.current(info),
        }),
      ],
      content: current?.content,
      editable: false,
      autofocus: 'end',
      // Paste rules (pasted **bold**, `code`, links) rewrite the document in
      // an appended transaction that never reaches the recorder, so the
      // server's replay would silently differ from what the student sees.
      // Off: pasted text keeps its literal characters, which is what was pasted.
      enablePasteRules: false,
      editorProps: {
        attributes: { class: 'ProseMirror', spellcheck: 'true' },
      },
    },
    [current?.id, current?.sessionId],
  )
  // useEditor recreates in an effect. Never pair the old A instance with B's IDs.
  const binding = candidateEditor?.storage.documentBinding as { id?: string; sid?: string | null } | undefined
  const editor = current && binding?.id === current.id && binding.sid === current.sessionId ? candidateEditor : null
  const releaseBarriers = useRef(new WeakMap<object, () => Promise<unknown>>())
  const workspace = useWorkspaceSession(editor, current, releaseBarriers.current, showGate)
  useEffect(() => { setSessionLocked(workspace.locked) }, [workspace.locked, current?.sessionId])

  // The session's saved Ask AI answers, loaded whether or not the chat panel
  // ever opens, so a paste of an older answer classifies as Internal AI. The
  // hook clears the registry on every session change and retries a failed
  // load (a 503 at reload would otherwise record that paste as uncited).
  useAiAnswerRegistry(current?.sessionId)

  // Load the session's sources whenever the active session changes.
  useEffect(() => {
    const sid = current?.sessionId
    if (!sid) {
      setSources([])
      return
    }
    let cancelled = false
    api
      .listSources(sid)
      .then((res) => {
        if (!cancelled) setSources(res.sources)
      })
      .catch((err) => console.warn('[student] listSources failed', err))
    return () => {
      cancelled = true
    }
  }, [current?.sessionId])

  // Dismiss any open paste-toast / popover when switching docs.
  useEffect(() => {
    setPendingPaste(null)
    setPopoverPaste(null)
    setManualPopover(false)
    setRecentPastes([])
    clearPending() // drop any stashed paste so it can't leak onto the next doc
  }, [current?.id])

  const currentAssignment = useMemo(
    () => assignments.find((a) => a.id === current?.assignmentId) ?? null,
    [assignments, current?.assignmentId],
  )
  // Instructor switched Ask AI off for this assignment (the chat route refuses
  // too), or this server has no AI provider, so Ask AI could only say it is
  // not available: no button for it then.
  const aiOff = currentAssignment?.aiEnabled === false ||
    (userState.status === 'ready' && userState.askAiAvailable === false)
  const currentAttempt = useMemo(() => {
    if (!currentAssignment || !current?.sessionId) return null
    return (
      currentAssignment.attempts.find((t) => t.sessionId === current.sessionId)?.attempt ?? null
    )
  }, [currentAssignment, current?.sessionId])
  // The assignment's close (lockAt), said in the editor before and after it
  // happens. The notice text holds no ticking count, so the page only needs
  // to re-render at the three moments it changes: the warning starts, the
  // close, and the end of the grace. At each, the assignment list is read
  // again too: an instructor may have moved the close since it was loaded.
  const lockAt = current?.assignmentId ? currentAssignment?.lockAt ?? null : null
  const [closeClock, setCloseClock] = useState(() => Date.now())
  // Whether this attempt has a time limit of its own: only an untimed one is
  // told the exact end of the close grace (a timed deadline's grace is shorter).
  const [attemptTimed, setAttemptTimed] = useState<{ sid: string; timed: boolean } | null>(null)
  const closeSid = lockAt ? current?.sessionId ?? null : null
  useEffect(() => {
    if (!closeSid) return
    let cancelled = false
    api.getSession(closeSid)
      .then(({ session }) => { if (!cancelled) setAttemptTimed({ sid: closeSid, timed: !!session.deadlineAt }) })
      .catch(() => undefined)
    return () => { cancelled = true }
  }, [closeSid])
  useEffect(() => {
    if (!lockAt) return
    const lock = Date.parse(lockAt)
    if (!Number.isFinite(lock)) return
    setCloseClock(Date.now())
    const timers = [lock - ASSIGNMENT_CLOSE_WARNING_MS, lock, lock + ASSIGNMENT_CLOSE_GRACE_MS]
      .map((at) => at - Date.now() + 1_000)
      .filter((ms) => ms > 0 && ms < 2_147_000_000)
      .map((ms) => window.setTimeout(() => { setCloseClock(Date.now()); refreshAssignments() }, ms))
    // A laptop that slept through a boundary catches up when it wakes.
    const wake = () => { if (document.visibilityState === 'visible') setCloseClock(Date.now()) }
    document.addEventListener('visibilitychange', wake)
    return () => {
      timers.forEach((t) => window.clearTimeout(t))
      document.removeEventListener('visibilitychange', wake)
    }
  }, [lockAt, refreshAssignments])

  /** What the sealed banner offers: continue an existing open attempt (the
   *  server reuses it) or start the next one. */
  const nextAttempt = useMemo(
    () => (currentAssignment ? sealedAttemptAction(currentAssignment.attempts, current?.sessionId) : null),
    [currentAssignment, current?.sessionId],
  )



  const handleSaveSource = useCallback(
    async (input: SourceInput) => {
      const sid = current?.sessionId
      // Throw (instead of silently returning) so the popover surfaces the problem
      // and keeps the student's entered attribution rather than dropping it.
      if (!sid) {
        throw new Error('Source recording is unavailable right now — reload to enable it.')
      }
      try {
        const { source } = await api.postSource(sid, input)
        if (!mounted.current || activeSubmissionDoc.current.id !== current?.id || activeSubmissionDoc.current.sid !== sid || activeSubmissionDoc.current.editor !== editor) return
        setSources((prev) => [source, ...prev])
        setPopoverPaste(null)
        setManualPopover(false)
        setRightTab('sources')
        // On a phone the panel would cover the editor the student came from.
        if (matchesMedia(WIDE_LAYOUT_QUERY)) setRightOpen(true)
      } catch (err) {
        console.warn('[student] postSource failed', err)
        throw err instanceof Error ? err : new Error("Couldn't save — please try again.")
      }
    },
    [current?.id, current?.sessionId, editor],
  )

  const handleDeleteSource = useCallback(
    async (sourceId: string) => {
      const sid = current?.sessionId
      if (!sid) return
      try {
        await api.deleteSource(sid, sourceId)
        if (!mounted.current || activeSubmissionDoc.current.id !== current?.id || activeSubmissionDoc.current.sid !== sid || activeSubmissionDoc.current.editor !== editor) return
        setSources((prev) => prev.filter((s) => s.id !== sourceId))
      } catch (err) {
        // Non-optimistic (the row stays until the server confirms), but tell
        // the student instead of failing mutely — e.g. a sealed session 409s.
        const msg = (err as Error).message ?? ''
        showGate(
          msg.includes('locked') || msg.startsWith('409')
            ? 'This submission is locked — sources can no longer be changed.'
            : "Couldn't remove that source — please try again.",
        )
      }
    },
    [current?.id, current?.sessionId, editor],
  )

  const { saveState, lastSavedAt } = useAutosave(workspace.ready && !workspace.locked ? editor : null, current?.id ?? '')
  const recording = useSessionRecorder(workspace.ready && !sessionLocked ? editor : null, workspace.ready && !sessionLocked ? current?.sessionId ?? null : null, true)
  if (editor && workspace.ready && !workspace.locked) {
    const sid = current!.sessionId!
    releaseBarriers.current.set(editor, async () => {
      await recording.persistNow()
      // A different tab must not begin writing while this session's submit
      // could still commit. Ambiguous outcomes retain the lock until confirmed.
      await submissionCompletions.current.get(sid)?.promise
    })
  }
  const activeSubmissionDoc = useRef({ id: current?.id, sid: current?.sessionId, editor })
  activeSubmissionDoc.current = { id: current?.id, sid: current?.sessionId, editor }
  const submissionHeld = !!current?.sessionId && submissionHolds.has(current.sessionId)
  const closedMessage = current?.sessionId ? closedSessions.get(current.sessionId) ?? null : null
  const closeNotice = assignmentCloseNotice({
    lockAt,
    now: closeClock,
    submitted: sessionLocked,
    timed: attemptTimed && attemptTimed.sid === current?.sessionId ? attemptTimed.timed : undefined,
  })
  useEffect(() => {
    editor?.setEditable(workspace.ready && !workspace.locked && !sessionLocked && !submissionHeld && !closedMessage && !recording.dead)
  }, [editor, workspace.ready, workspace.locked, sessionLocked, submissionHeld, closedMessage, recording.dead])
  // Whether the writing has reached the server, not just this browser.
  const serverSync = useServerSync(
    editor && workspace.ready && !sessionLocked && current?.sessionId ? recording : null,
    !!current?.sessionId,
    editor,
  )
  useEffect(() => {
    setSubmitState({ status: 'idle' })
    setDisclosureOpen(false)
  }, [current?.id])

  useEffect(() => {
    setTitleLocked(current ? current.title !== 'Untitled document' : false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id])

  // The title field edits a local draft: the stored title comes back from
  // IndexedDB asynchronously, and binding the field to it put the old value
  // back after every keystroke (spaces vanished, select-all + type garbled).
  // Every keystroke is still saved in this browser at once (rename), so a
  // reload or a closed tab right after typing keeps the title; the store
  // sends it to the server once typing pauses, or at once when the page is
  // hidden or left. The draft is trimmed for display only on blur and Enter.
  const [titleDraft, setTitleDraft] = useState<{ id: string; text: string } | null>(null)
  const editTitle = useCallback((id: string, text: string) => {
    setTitleDraft({ id, text })
    void rename(id, text)
  }, [rename])
  // Show the settled form (trimmed, or the default for an empty field).
  const settleTitle = useCallback(() => {
    setTitleDraft((d) => (d ? { id: d.id, text: d.text.trim() || 'Untitled document' } : d))
  }, [])
  useEffect(() => { setTitleDraft(null) }, [current?.id])

  useEffect(() => {
    if (!editor || !current || titleLocked) return
    const update = () => {
      const first = editor.state.doc.firstChild
      const text = first?.textContent?.trim() ?? ''
      if (text && text.slice(0, 80) !== current.title) {
        void rename(current.id, text.slice(0, 80))
      }
    }
    editor.on('update', update)
    return () => {
      editor.off('update', update)
    }
  }, [editor, current, rename, titleLocked])

  // A window narrowed past the breakpoint (rotation, split screen) must not
  // pop the list open over the editor and take focus.
  useEffect(() => { if (!wide) setLeftOpen(false) }, [wide])
  const docListRef = useRef<HTMLElement>(null)
  const listToggleRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (wide || !leftOpen) return
    docListRef.current?.querySelector<HTMLElement>('button')?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setLeftOpen(false)
      requestAnimationFrame(() => listToggleRef.current?.focus())
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [wide, leftOpen])

  // ⌘K for link
  useEffect(() => {
    if (!editor) return
    const onKey = (e: KeyboardEvent) => {
      if (editor.isEditable && (e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault()
        const prev = editor.getAttributes('link').href as string | undefined
        const url = window.prompt('URL', prev ?? 'https://')
        if (url === null) return
        if (url === '') editor.chain().focus().extendMarkRange('link').unsetLink().run()
        else editor.chain().focus().extendMarkRange('link').setLink({ href: url }).run()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [editor])

  const docText = editor?.getText() ?? ''
  // The advice depends on WHY recording stopped: a reload clears nothing for a
  // full document or a closed assignment (src/lib/recorderStopped.ts).
  const stoppedCopy = recorderStoppedCopy(recording.stopReason ?? 'unavailable', 'document', recording.dead ? recording.pendingChangeCount() : 0)
  const canSubmit =
    !!current?.sessionId && workspace.ready && !workspace.locked && !sessionLocked && !closedMessage && !recording.dead && docText.trim().length >= MIN_SUBMIT_CHARS
  const submitBlocked = canSubmit ? null : submitBlockedReason({
    hasSession: !!current?.sessionId,
    ready: workspace.ready,
    loadIssue: !!workspace.issue,
    sealed: workspace.locked || sessionLocked,
    closed: !!closedMessage,
    stoppedChip: recording.dead ? stoppedCopy.chip : null,
    characters: docText.trim().length,
  })

  // The reason a press of Submit showed is a snapshot ("6 so far"): once it
  // no longer applies (the student wrote enough, or the reason changed), it
  // goes, so it cannot sit over the submit dialog with an old count.
  const submitGateShown = useRef<string | null>(null)
  useEffect(() => {
    const shown = submitGateShown.current
    if (shown === null || shown === submitBlocked) return
    submitGateShown.current = null
    if (gateMsg === shown) dismissGate()
  }, [submitBlocked, gateMsg, dismissGate])

  const onSubmit = useCallback(() => {
    if (!canSubmit || !current?.sessionId || !editor) return
    pendingDisclosure.current = null
    setDisclosureOpen(true)
  }, [canSubmit, current, editor])

  // After the disclosure step, persist the submission directly. The instructor
  // reviews the recorded writing process — there is no external analysis step.
  const finalizeSubmit = useCallback(
    async (disclosure: SubmissionDisclosure) => {
      if (!current?.sessionId || !editor || !workspace.ready || workspace.locked || sessionLocked || recording.dead || submittingSessions.current.has(current.sessionId)) return
      const sid = current.sessionId, id = current.id, capturedEditor = editor
      const isCurrent = () => mounted.current && activeSubmissionDoc.current.id === id
        && activeSubmissionDoc.current.sid === sid && activeSubmissionDoc.current.editor === capturedEditor
      submittingSessions.current.add(sid)
      let completion = submissionCompletions.current.get(sid)
      if (!completion) {
        let resolve!: () => void
        const promise = new Promise<void>(done => { resolve = done })
        completion = { promise, resolve, uncertain: false }
        submissionCompletions.current.set(sid, completion)
      }
      setSubmissionHolds(previous => new Set(previous).add(sid))
      capturedEditor.setEditable(false)
      recording.freezeNow()
      const payload = { content: capturedEditor.getJSON(), plainText: capturedEditor.getText(), disclosure }
      setDisclosureOpen(false)
      setSubmitState({ status: 'submitting' })
      let sent = false, sealed = false
      // (Widened on purpose: it is assigned inside the nested catch below.)
      let refusal = null as { message: string; closed: boolean } | null
      try {
        await drainSubmission(recording, isCurrent)
        if (!isCurrent()) return
        sent = true
        completion.uncertain = true
        try {
          await bounded(api.submit(sid, payload), 20_000)
          sealed = true
        } catch (err) {
          // A response may be lost after the transaction committed. Confirm
          // the same session; never unlock an ambiguously sealed editor.
          let confirmedOpen = false
          try {
            const result = await bounded(api.getSession(sid), 15_000)
            sealed = !!result.session.submittedAt
            confirmedOpen = !sealed
          } catch { /* retain the hold until retry/status confirmation */ }
          if (!sealed) {
            // The server answered with a refusal and confirms nothing was
            // sealed: definitive, so the hold is released (closed stays read-only).
            refusal = confirmedOpen ? submitRefusal(err) : null
            if (refusal) completion.uncertain = false
            throw err
          }
        }
        if (!isCurrent()) return
        setSubmitState({ status: 'done' })
        setSessionLocked(true)
        setHomeRefresh(n => n + 1)
      } catch (err) {
        if (isCurrent()) setSubmitState({ status: 'error', error: refusal
          ? refusal.message
          : sent
            ? 'Could not confirm submission. This document remains read-only; retry Submit when connected.'
            : (err as Error).message })
      } finally {
        submittingSessions.current.delete(sid)
        if (mounted.current && sealed) setSealedSessions(previous => new Set(previous).add(sid))
        const closedBy = refusal?.closed ? refusal.message : null
        if (mounted.current && closedBy) setClosedSessions(previous => new Map(previous).set(sid, closedBy))
        if (!completion.uncertain || sealed) {
          completion.resolve()
          submissionCompletions.current.delete(sid)
        }
        if (mounted.current && (!completion.uncertain || sealed)) {
          setSubmissionHolds(previous => { const next = new Set(previous); next.delete(sid); return next })
        }
        if (isCurrent() && !completion.uncertain && !closedBy) {
          recording.resumeNow()
          capturedEditor.setEditable(workspace.ready && !workspace.locked && !sessionLocked && !recording.dead)
        }
      }
    },
    [current?.id, current?.sessionId, editor, workspace.ready, workspace.locked, sessionLocked, recording],
  )

  const checkSubmissionStatus = async () => {
    const sid = current?.sessionId
    if (!sid) return
    try {
      const { session } = await bounded(api.getSession(sid), 15_000)
      if (!mounted.current) return
      if (session.submittedAt) {
        submissionCompletions.current.get(sid)?.resolve()
        submissionCompletions.current.delete(sid)
        setSealedSessions(previous => new Set(previous).add(sid))
        setSubmissionHolds(previous => { const next = new Set(previous); next.delete(sid); return next })
        if (activeSubmissionDoc.current.sid === sid) setSessionLocked(true)
      } else if (activeSubmissionDoc.current.sid === sid) {
        // Not released here: a submit that timed out may still be committing.
        // Pressing Submit again settles it either way.
        showGate(submissionHolds.has(sid)
          ? 'The server has no submission from you yet. Your writing is kept here. Press Submit to try again.'
          : 'The server has not confirmed a submission. Your local copy is still kept.')
      }
    } catch { if (activeSubmissionDoc.current.sid === sid) showGate('Could not check submission status. Reconnect and try again.') }
  }

  const openTab = (t: RightTab) => {
    setRightTab(t)
    setRightOpen(true)
    // One overlay at a time on a phone.
    if (!wide) setLeftOpen(false)
  }
  /** Phones: picking something in the document list also closes it. */
  const closeListIfOverlay = () => { if (!wide) setLeftOpen(false) }

  // No session in the production build (no Canvas launch): show the landing /
  // demo entry rather than a broken auth state.
  if (userState.status === 'anon') return <Landing />
  if (userState.status !== 'ready') {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-slate-100 px-6 text-sm text-slate-500 dark:bg-slate-950 dark:text-slate-400">
        {userState.status === 'loading' ? 'Logging you in…' : (
          <div role="alert" className="max-w-sm text-center">
            <p className="text-base font-medium text-slate-800 dark:text-slate-100">We couldn't sign you in</p>
            <p className="mt-2">
              {describeAuthError(userState.error, typeof navigator === 'undefined' || navigator.onLine !== false)}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-4 rounded-md bg-violet-600 px-3.5 py-2 text-xs font-medium text-white shadow-sm transition hover:bg-violet-700"
            >
              Try again
            </button>
          </div>
        )}
      </div>
    )
  }

  // The student workspace is for students. An instructor landing on '/' (old
  // link, bookmark, direct URL) belongs on the dashboard — role decides the
  // interface, not the URL. (The dev RoleSwitcher changes the role itself, so
  // it still works for testing both sides.)
  if (userState.user.role === 'instructor') {
    return <Navigate to="/instructor" replace />
  }

  // A returning guest at the demo root gets the CHOOSER again — with a resume
  // option — never silently locked into whatever they picked last time.
  if (isGuest && !atWrite) {
    return <Landing canResume />
  }

  // Guest boot: until their doc is selected, hold a quiet loader instead of
  // flashing the (empty) assignment home for a beat — this is a first-time
  // visitor's very first screen. Their doc is only created once the data
  // notice is acknowledged, so the notice must be shown over this loader too,
  // or a new guest waits here forever.
  if (isGuest && !guestOpened.current && view === 'home') {
    return (
      <>
        <StudentOnboarding needed={notice.status === 'needed'} onAcknowledge={notice.acknowledge} ai={noticeAi} />
        <div className="flex h-screen w-screen items-center justify-center bg-slate-100 text-sm text-slate-500 dark:bg-slate-950 dark:text-slate-400">
          Preparing your editor…
        </div>
      </>
    )
  }

  // The live region stays mounted so screen readers announce each message
  // (a region inserted together with its text is often not announced).
  const gateToast = (
    <div role="status" aria-live="polite" className="pointer-events-none fixed bottom-5 left-1/2 z-50 w-max max-w-[calc(100vw-2rem)] -translate-x-1/2">
      {gateMsg && (
        <div data-testid="gate-toast" className="pointer-events-auto flex items-start gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm text-amber-800 shadow-lg dark:border-amber-700 dark:bg-amber-900/80 dark:text-amber-100">
          <span className="min-w-0">{gateMsg}</span>
          <button
            type="button"
            onClick={dismissGate}
            aria-label="Dismiss message"
            className="-mr-1 shrink-0 rounded px-1 text-amber-700 hover:bg-amber-100 dark:text-amber-200 dark:hover:bg-amber-800/60"
          >
            <span aria-hidden>×</span>
          </button>
        </div>
      )}
    </div>
  )

  if (view === 'home') {
    return (
      <>
        {userState.user.role === 'student' && <StudentOnboarding needed={notice.status === 'needed'} onAcknowledge={notice.acknowledge} ai={noticeAi} />}
        <div className="relative">
          <div className="absolute right-6 top-6 z-10 flex items-center gap-2">
            {embedded && <OpenFullView />}
            {IS_DEV_BUILD && !isLtiUser(userState.user.handle) && (
              <Link
                to="/instructor"
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-slate-500 hover:bg-slate-200 dark:text-slate-400 dark:hover:bg-slate-800"
                title="Instructor view (dev)"
              >
                <GraduationCap size={13} /> Instructor
              </Link>
            )}
            <RoleSwitcher />
          </div>
          <AssignmentHome
            refreshKey={homeRefresh}
            onOpenAssignment={enterAssignment}
            onOpenPersonal={() => {
              const personal = docs.find((d) => !d.assignmentId)
              if (personal) select(personal.id)
              else void create()
              setView('editor')
            }}
          />
        </div>
        {gateToast}
      </>
    )
  }

  return (
    <div
      className="flex h-screen w-screen overflow-hidden bg-slate-100 text-slate-900 dark:bg-slate-950 dark:text-slate-100"
      data-session-id={current?.sessionId ?? undefined}
    >
      {/* On a phone the demo pills would sit on top of an open panel. */}
      {isGuest && current?.sessionId && (wide || (!leftOpen && !rightOpen)) && (
        <div className="fixed bottom-20 left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-1.5 sm:bottom-14">
          {contactEmail && (
            <>
              <a
                href={demoRequestMailto(contactEmail)}
                className="inline-flex items-center gap-2 rounded-full bg-slate-900 px-4 py-2 text-xs font-semibold text-white sm:px-6 sm:py-3 sm:text-sm shadow-xl ring-1 ring-black/5 transition hover:bg-slate-700 dark:bg-white dark:text-slate-900 dark:hover:bg-slate-200"
              >
                Want the analysis of your own writing? Request a live demo →
              </a>
              <span className="hidden rounded-full bg-white/80 px-2 py-0.5 text-[11px] text-slate-500 sm:inline shadow-sm dark:bg-slate-900/80 dark:text-slate-400">
                or write to {contactEmail}
              </span>
            </>
          )}
          <a
            href="/api/demo/launch"
            className="rounded-full bg-white/80 px-3 py-1 text-[12px] font-medium text-slate-600 underline-offset-2 shadow-sm hover:text-slate-900 hover:underline dark:bg-slate-900/80 dark:text-slate-300 dark:hover:text-white"
          >
            don't feel like writing? view a finished example →
          </a>
        </div>
      )}
      {userState.user.role === 'student' && <StudentOnboarding needed={notice.status === 'needed'} onAcknowledge={notice.acknowledge} ai={noticeAi} />}
      {leftOpen && (
        <aside
          ref={docListRef}
          aria-label="Documents"
          className="fixed inset-y-0 left-0 z-40 flex w-72 max-w-[85vw] shrink-0 flex-col border-r border-slate-200 bg-white shadow-xl dark:border-slate-800 dark:bg-slate-900 md:static md:z-auto md:w-64 md:max-w-none md:bg-white/80 md:shadow-none md:dark:bg-slate-900/60"
        >
          <div className="flex items-center justify-between px-3 py-3">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <FileText size={16} className="text-slate-500" />
              DraftTrace
            </div>
            <button
              type="button"
              title="Hide documents"
              aria-label="Hide documents"
              className="rounded-md p-1 text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-700"
              onClick={() => setLeftOpen(false)}
            >
              <PanelLeftClose size={16} />
            </button>
          </div>
          <button
            type="button"
            onClick={() => { closeListIfOverlay(); setView('home') }}
            className="mx-3 mb-2 inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:border-violet-300 hover:text-violet-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
          >
            <ClipboardList size={14} />
            Assignments
          </button>
          <div className="flex-1 overflow-y-auto px-1.5 py-1">
            {(['assignment', 'personal'] as const).map((kind) => {
              const list = docs.filter((d) => (kind === 'assignment' ? d.assignmentId : !d.assignmentId))
              if (list.length === 0 && kind === 'assignment') return null
              return (
                <div key={kind} className="mb-2">
                  <p className="px-2 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    {kind === 'assignment' ? 'Assignment work' : 'Personal'}
                  </p>
                  {list.map((d) => {
                    const active = d.id === currentDocId
                    return (
                      // Two sibling buttons (open, delete) — never a button
                      // nested in a clickable div — so both are reachable by
                      // keyboard and announced as what they are.
                      <div
                        key={d.id}
                        className={`group mb-0.5 flex items-center rounded-md text-sm transition focus-within:ring-1 focus-within:ring-violet-300 dark:focus-within:ring-violet-700 ${
                          active
                            ? 'bg-slate-200/80 text-slate-900 dark:bg-slate-700/70 dark:text-white'
                            : 'text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
                        }`}
                      >
                        <button
                          type="button"
                          aria-current={active ? 'true' : undefined}
                          onClick={() => { select(d.id); closeListIfOverlay() }}
                          className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left focus:outline-none"
                        >
                          <FileText size={14} className="shrink-0 text-slate-400" aria-hidden />
                          <span className="flex-1 truncate">{d.title || 'Untitled document'}</span>
                        </button>
                        {!d.assignmentId && (
                          <button
                            type="button"
                            title="Delete"
                            aria-label={`Delete "${d.title || 'Untitled document'}"`}
                            // Hidden until hover on a mouse; always shown to
                            // keyboard focus and on touch screens (no hover).
                            className="mr-1 shrink-0 rounded p-1 text-slate-400 opacity-0 transition hover:bg-red-100 hover:text-red-600 focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 dark:hover:bg-red-900/40 [@media(hover:none)]:opacity-100"
                            onClick={() => setConfirmDelete({ id: d.id, title: d.title || 'Untitled document' })}
                          >
                            <Trash2 size={13} aria-hidden />
                          </button>
                        )}
                      </div>
                    )
                  })}
                  {kind === 'personal' && (
                    <button
                      type="button"
                      onClick={() => { closeListIfOverlay(); void create() }}
                      className="mt-0.5 inline-flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                    >
                      <Plus size={14} />
                      New document
                    </button>
                  )}
                </div>
              )
            })}
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-slate-200 px-3 py-2 text-xs text-slate-500 dark:border-slate-800">
            {IS_DEV_BUILD && !isLtiUser(userState.user.handle) && (
              <Link
                to="/instructor"
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                title="Instructor view (dev)"
              >
                <GraduationCap size={13} /> Instructor
              </Link>
            )}
            <RoleSwitcher />
            <button
              type="button"
              title={darkMode ? 'Light mode' : 'Dark mode'}
              aria-label={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
              className="rounded-md p-1 hover:bg-slate-200 dark:hover:bg-slate-700"
              onClick={toggleDark}
            >
              {darkMode ? <Sun size={14} /> : <Moon size={14} />}
            </button>
          </div>
        </aside>
      )}
      {leftOpen && !wide && (
        <div aria-hidden className="fixed inset-0 z-30 bg-slate-900/40 md:hidden" onClick={() => setLeftOpen(false)} />
      )}

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-2 border-b border-slate-200 bg-white px-3 py-2 dark:border-slate-800 dark:bg-slate-900 sm:gap-3 sm:px-4">
          {!leftOpen && (
            <button
              ref={listToggleRef}
              type="button"
              title="Show documents"
              aria-label="Show documents"
              className="rounded-md p-1 text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-700"
              onClick={() => setLeftOpen(true)}
            >
              <PanelLeft size={16} />
            </button>
          )}
          {current?.assignmentId ? (
            // Assignment work: the title is the assignment's — what the student
            // controls is the writing, and the chips say exactly where it goes.
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="truncate text-base font-medium text-slate-800 dark:text-slate-100">
                {current.title}
              </span>
              {currentAttempt != null && (
                <span className="shrink-0 rounded-full border border-violet-200 bg-violet-50 px-2 py-0.5 text-[10px] font-medium text-violet-700 dark:border-violet-800 dark:bg-violet-900/30 dark:text-violet-300">
                  Attempt {currentAttempt}
                </span>
              )}
              {currentAssignment?.dueAt && (
                <span className="hidden shrink-0 text-xs text-slate-400 sm:inline">
                  Due {when(currentAssignment.dueAt)}
                </span>
              )}
            </div>
          ) : (
            <input
              type="text"
              name="doc-title"
              aria-label="Document title"
              value={titleDraft && titleDraft.id === current?.id ? titleDraft.text : current?.title ?? ''}
              placeholder="Untitled document"
              onChange={(e) => {
                if (!current) return
                setTitleLocked(true)
                editTitle(current.id, e.target.value)
              }}
              onBlur={settleTitle}
              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
              className="min-w-0 flex-1 bg-transparent text-base font-medium text-slate-800 placeholder:text-slate-400 focus:outline-none dark:text-slate-100"
            />
          )}
          {embedded && <OpenFullView />}
          <HeaderTab
            active={rightOpen && (rightTab === 'sources' || aiOff)}
            onClick={() => openTab('sources')}
            icon={<BookMarked size={13} />}
            label="Sources"
          />
          {!aiOff && <HeaderTab
            active={rightOpen && rightTab === 'ask'}
            onClick={() => openTab('ask')}
            icon={<Sparkles size={13} />}
            label="Ask AI"
          />}
          <button
            ref={submitButtonRef}
            type="button"
            // Not `disabled` when blocked: a press says why (touch screens
            // never show the tooltip), and the reason is its description.
            onClick={() => { if (submitBlocked) { submitGateShown.current = submitBlocked; showGate(submitBlocked) } else onSubmit() }}
            disabled={submitState.status === 'submitting'}
            aria-disabled={submitBlocked ? true : undefined}
            aria-describedby={submitBlocked ? 'submit-blocked-reason' : undefined}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-violet-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm transition hover:bg-violet-700 disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-violet-600"
            title={submitBlocked ?? 'Submit your work'}
          >
            {submitState.status === 'submitting' ? (
              <>
                <Loader2 size={12} className="animate-spin" />
                Submitting…
              </>
            ) : (
              <>
                <Send size={12} />
                Submit
              </>
            )}
          </button>
          {submitBlocked && <span id="submit-blocked-reason" className="sr-only">{submitBlocked}</span>}
        </header>
        {current ? (
          <>
            {closedMessage && !sessionLocked && (
              <div role="alert" className="border-b border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200">
                {closedMessage}
                <span className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={!editor}
                    onClick={() => {
                      if (!editor) return
                      downloadTextFile(downloadName(current.title, 'copy', 'txt'), editor.getText({ blockSeparator: '\n\n' }))
                    }}
                    className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-red-700 disabled:opacity-50"
                  >
                    <Download size={12} aria-hidden /> Download my text (.txt)
                  </button>
                </span>
              </div>
            )}
            {/* Non-modal and visible at every width (the due date in the
                header is hidden on phones). Once the server has refused a
                submit, or recording stopped, those banners say it instead. */}
            {deletedEarlier && current?.sessionId === deletedEarlier && !workspace.deleted && (
              <div role="status" data-testid="deleted-earlier" className="flex items-start justify-between gap-3 border-b border-sky-200 bg-sky-50 px-4 py-2 text-sm text-sky-900 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-100">
                <span>Your earlier attempt on this assignment was deleted by your instructor or the site administrator, with everything recorded in it. This is a new attempt.</span>
                <button type="button" onClick={() => setDeletedEarlier(null)} className="shrink-0 font-medium underline underline-offset-2">Dismiss</button>
              </div>
            )}
            {/* The live region stays mounted so the first notice is announced. */}
            <div role="status">
            {closeNotice && !sessionLocked && !closedMessage && !recording.dead && (
              <div
                data-testid="close-notice"
                className={`border-b px-4 py-2 text-sm ${closeNotice.phase === 'soon'
                  ? 'border-sky-200 bg-sky-50 text-sky-900 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-100'
                  : 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800/60 dark:bg-amber-900/20 dark:text-amber-100'}`}
              >
                {closeNotice.text}
              </div>
            )}
            </div>
            {submissionHeld && !sessionLocked && (
              <div role="status" className="border-b border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:border-amber-800/60 dark:bg-amber-900/20 dark:text-amber-100">
                We sent your submission but have not heard back from the server yet. This document stays read-only until it is confirmed.
                <button type="button" onClick={() => void checkSubmissionStatus()} className="ml-3 font-medium underline underline-offset-2">Check submission status</button>
              </div>
            )}
            {!workspace.ready && (
              <div role="status" className="border-b border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800/60 dark:bg-amber-900/20 dark:text-amber-100">
                {workspace.issue ?? 'Loading your saved work…'}
                {workspace.issue && !workspace.deleted && <button type="button" onClick={() => { if (current.sessionId) workspace.retry(); else void retryBinding() }} className="ml-3 font-medium underline underline-offset-2">Retry</button>}
              </div>
            )}
            {workspace.localCopy && (
              <div role="status" className="border-b border-slate-200 bg-slate-50 px-4 py-2 text-sm text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
                This browser kept a copy of this document that may differ from what the server has. Download it if you want to keep it.
                <RecoveryDownloads raw={workspace.localCopy} title={current.title} className="ml-3" />
              </div>
            )}
            {recording.setAside.count > 0 && !recording.dead && !sessionLocked && (
              <div role="status" className="border-b border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
                {setAsideCopy(recording.setAside, 'document')}
              </div>
            )}
            {recording.dead && !sessionLocked && (
              <div role="alert" className="border-b border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200">
                {stoppedCopy.message}
                <span className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={!editor}
                    onClick={() => {
                      if (!editor) return
                      downloadTextFile(
                        downloadName(current.title, 'copy', 'txt'),
                        editor.getText({ blockSeparator: '\n\n' }),
                      )
                    }}
                    className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-red-700 disabled:opacity-50"
                  >
                    <Download size={12} aria-hidden /> Download my text (.txt)
                  </button>
                  {stoppedCopy.offerReload && <button type="button" onClick={() => window.location.reload()} className="rounded-md border border-red-300 px-2.5 py-1 text-xs font-medium transition hover:bg-red-100 dark:border-red-800 dark:hover:bg-red-900/40">Reload page</button>}
                  {stoppedCopy.offerCheckSubmission && <button type="button" onClick={() => void checkSubmissionStatus()} className="text-xs font-medium underline underline-offset-2">Check submission status</button>}
                </span>
              </div>
            )}
            {sessionLocked && (
              <div className="flex items-center justify-between gap-3 border-b border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-900/20 dark:text-emerald-200">
                <span className="inline-flex items-center gap-2">
                  <LockKeyhole size={14} />
                  {currentAttempt != null ? `Attempt ${currentAttempt} submitted` : 'Submitted'} —
                  this record is sealed and can no longer be edited.
                </span>
                {current.assignmentId && currentAssignment?.state === 'open' && nextAttempt && (
                  <button
                    type="button"
                    disabled={startingAttempt}
                    onClick={() => {
                      // An unsubmitted attempt already exists: the server reopens
                      // it, so go straight there — no "blank page" confirmation.
                      if (nextAttempt.kind === 'start') { setConfirmAttempt(true); return }
                      const aid = current.assignmentId!
                      setStartingAttempt(true)
                      void enterAssignment(aid).then((failure) => {
                        if (!mounted.current) return
                        setStartingAttempt(false)
                        if (failure) showGate(failure)
                      })
                    }}
                    className="shrink-0 rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-emerald-700"
                  >
                    {nextAttempt.kind === 'continue' ? 'Continue attempt' : 'Start attempt'} {nextAttempt.attempt}
                  </button>
                )}
              </div>
            )}
            <Editor
              editor={editor}
              saveState={saveState as SaveState}
              lastSavedAt={lastSavedAt}
              sync={sessionLocked ? undefined : serverSync.sync}
              unsentSince={serverSync.unsentSince}
              stoppedLabel={stoppedCopy.chip}
              // The too-short reason has no banner of its own; once there is
              // some writing, say it where a phone user can see it.
              note={!sessionLocked && submitBlocked && docText.trim().length > 0 && docText.trim().length < MIN_SUBMIT_CHARS ? submitBlocked : null}
              forAssignment={!!current.assignmentId}
            />
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center text-sm text-slate-400">
            Loading…
          </div>
        )}
      </main>

      <Sidebar
        editor={editor}
        sessionId={current?.sessionId ?? null}
        recentPastes={recentPastes}
        attributedTs={sources.filter((x) => x.pasteTs != null).map((x) => x.pasteTs as number)}
        onAttributePaste={(p) => setPopoverPaste(p)}
        open={rightOpen}
        tab={rightTab}
        onTabChange={setRightTab}
        onClose={() => setRightOpen(false)}
        sources={sources}
        onAddManual={() => setManualPopover(true)}
        onDelete={handleDeleteSource}
        hideAsk={aiOff}
        aiLevel={currentAssignment?.aiLevel}
      />
      <SubmitConfirmDialog
        state={submitState}
        onClose={() => { if (submitState.status !== 'submitting') setSubmitState({ status: 'idle' }) }}
        returnFocus={() => submitButtonRef.current}
      />
      <DisclosureDialog
        open={disclosureOpen}
        onSubmit={(d) => finalizeSubmit(d)}
        onSkip={() =>
          finalizeSubmit({
            usedAI: false,
            pastedExternal: false,
            selfOnly: false,
            skipped: true,
            answeredAt: new Date().toISOString(),
          })
        }
        onClose={() => setDisclosureOpen(false)}
      />
      <PasteToast
        pending={pendingPaste}
        onAddSource={(p) => {
          setPopoverPaste(p)
          setPendingPaste(null)
        }}
        onDismiss={() => setPendingPaste(null)}
      />
      <ImageNoticeToast />
      <SourcePopover
        open={popoverPaste !== null || manualPopover}
        pasteTs={popoverPaste?.ts ?? null}
        pastedTextPreview={popoverPaste?.text ?? ''}
        pastedTextLength={popoverPaste?.textLength ?? 0}
        onSave={handleSaveSource}
        onSkip={() => {
          setPopoverPaste(null)
          setManualPopover(false)
        }}
        onClose={() => {
          setPopoverPaste(null)
          setManualPopover(false)
        }}
      />
      {confirmAttempt && current?.assignmentId && (
        <ConfirmDialog
          title={`Start a new attempt on “${current.title}”?`}
          confirmLabel={nextAttempt?.kind === 'start' ? `Start attempt ${nextAttempt.attempt}` : 'Start new attempt'}
          cancelLabel="Not now"
          busy={startingAttempt}
          onCancel={() => setConfirmAttempt(false)}
          onConfirm={() => {
            const aid = current.assignmentId!
            setConfirmAttempt(false)
            setStartingAttempt(true)
            void enterAssignment(aid).then((failure) => {
              if (!mounted.current) return
              setStartingAttempt(false)
              if (failure) showGate(failure)
            })
          }}
        >
          A new attempt starts from a blank page and is recorded separately. The attempt you already
          submitted stays on record and is not changed.
        </ConfirmDialog>
      )}
      {confirmDelete && (
        <ConfirmDialog
          title={`Delete “${confirmDelete.title}”?`}
          confirmLabel="Delete document"
          tone="danger"
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => {
            const id = confirmDelete.id
            setConfirmDelete(null)
            void remove(id)
          }}
        >
          This removes the document from this browser. It cannot be undone.
        </ConfirmDialog>
      )}
      {gateToast}
    </div>
  )
}

/** Why Submit is unavailable, most important first, or null when it is
 *  available. Shown as the button's tooltip and description, and as a toast
 *  when the button is pressed (touch screens never show a tooltip). */
export function submitBlockedReason(o: {
  hasSession: boolean
  ready: boolean
  loadIssue: boolean
  sealed: boolean
  closed: boolean
  stoppedChip: string | null
  characters: number
}): string | null {
  if (!o.hasSession) return 'Setting up your document…'
  if (o.sealed) return 'Already submitted'
  if (o.closed) return 'This assignment is closed'
  if (o.stoppedChip) return o.stoppedChip
  if (!o.ready) return o.loadIssue ? 'Your saved work has not loaded yet' : 'Loading your saved work…'
  if (o.characters < MIN_SUBMIT_CHARS) {
    return `Write at least ${MIN_SUBMIT_CHARS} characters to submit (${o.characters} so far)`
  }
  return null
}

/** A submit the server answered with a refusal (a 4xx that is not a timeout
 *  or rate limit) and that the server confirms did not seal: definitive, so
 *  the editor need not stay held. Null for anything that may still have
 *  committed. `closed` keeps the editor read-only. */
export function submitRefusal(err: unknown): { message: string; closed: boolean } | null {
  const e = err as { status?: unknown; code?: unknown; message?: unknown }
  const status = typeof e?.status === 'number' ? e.status : null
  if (status === null || status < 400 || status >= 500 || status === 408 || status === 429) return null
  if (e.code === 'assignment_closed') {
    return { closed: true, message: 'This assignment closed before your submission arrived, so it was not submitted. Your writing is kept here. Download a copy and contact your instructor.' }
  }
  if (e.code === 'deadline_passed') {
    return { closed: true, message: 'The time for this attempt ran out before your submission arrived, so it was not submitted. Your writing is kept here. Download a copy and contact your instructor.' }
  }
  const reason = withoutStatus(typeof e.message === 'string' ? e.message : '').trim().replace(/\.$/, '')
  return {
    closed: false,
    message: `The server did not accept this submission${reason ? ` (${reason})` : ''}. Your writing is kept, and you can keep editing and submit again.`,
  }
}

/** The student-facing reason an assignment could not be opened. Dates come
 *  from the assignment list and are shown in the student's own time zone
 *  (the server's own text formats them in the server's). */
export function assignmentGateMessage(
  err: unknown,
  assignment?: { unlockAt: string | null; lockAt: string | null } | null,
): string {
  const e = err as { code?: unknown; message?: unknown }
  const at = (iso: string) => when(iso)
  if (e?.code === 'assignment_locked') {
    return assignment?.unlockAt ? `This assignment opens ${at(assignment.unlockAt)}.` : 'This assignment is not open yet.'
  }
  if (e?.code === 'assignment_closed') {
    return assignment?.lockAt ? `This assignment closed ${at(assignment.lockAt)}.` : 'This assignment is closed.'
  }
  const text = withoutStatus(typeof e?.message === 'string' ? e.message : '').trim()
  return text
    ? text[0].toUpperCase() + text.slice(1)
    : 'Could not open this assignment. Check your connection and try again.'
}

/** Shown only inside an LMS iframe: open the same workspace in its own tab. */
function OpenFullView() {
  return (
    <a
      href={window.location.href}
      target="_blank"
      rel="noreferrer"
      title="Open DraftTrace in a full browser tab — your work stays in sync"
      className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-700 transition hover:border-violet-300 hover:bg-violet-50 hover:text-violet-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 sm:px-2.5"
    >
      <ExternalLink size={12} aria-hidden />
      {/* Icon-only on phones, like the panel buttons beside it. */}
      <span className="sr-only sm:not-sr-only">Full view</span>
    </a>
  )
}

function HeaderTab({
  active,
  onClick,
  icon,
  label,
}: {
  active: boolean
  onClick: () => void
  icon: React.ReactNode
  label: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium transition sm:px-2.5 ${
        active
          ? 'border-violet-300 bg-violet-50 text-violet-700 dark:border-violet-800 dark:bg-violet-900/30 dark:text-violet-300'
          : 'border-slate-200 bg-white text-slate-700 hover:border-violet-300 hover:bg-violet-50 hover:text-violet-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-violet-800 dark:hover:bg-violet-900/20'
      }`}
    >
      <span aria-hidden className="inline-flex">{icon}</span>
      {/* Icon-only on phones; the name stays for screen readers. */}
      <span className="sr-only sm:not-sr-only">{label}</span>
    </button>
  )
}

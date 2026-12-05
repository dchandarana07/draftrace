/**
 * /q/:token — the anonymous in-class quiz.
 *
 * This is the pilot's dedicated route, and it is deliberately NOT a fork of
 * the Student editor: it mounts only the pieces a blind, timed data-collection
 * quiz needs. What is intentionally ABSENT is the point —
 *   - no paste toast, no source popover, no "visible to your instructor"
 *     strip, no disclosure dialog, no consent modal, no Sources tab:
 *     a true blind test shows a student nothing but a clean editor
 *   - the data notice (src/lib/dataNotice.ts) appears on the NAME screen,
 *     before anything is recorded, and only when the quiz is NOT blind. A
 *     blind quiz shows nothing new: the approved protocol covers disclosure,
 *     and the server stamps each blind attempt as such (sessions.notice_mode)
 *   - no doc sidebar, no role switcher, no navigation to the rest of the app
 * Recording itself is IDENTICAL to the normal editor: same extensions, same
 * PasteCapture (silent), same recorder — the data pipeline is the product.
 *
 * Flow: link/QR → waiting room (if early) → full name → questions + editor
 * with a server-clocked countdown → submit (manual or at zero) → the answers
 * are with the instructor; the student can also download them as a file, for
 * a course that asks for one (in Canvas, say).
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { EditorContent, useEditor, type Editor, type JSONContent } from '@tiptap/react'
import { Check, Clock, CloudOff, Download, FileText, Loader2, Sparkles } from '../ui/icons'
import { extensions } from '../editor/extensions'
import { LockedTemplate } from '../editor/extensions/LockedTemplate'
import { PasteCapture } from '../editor/extensions/PasteCapture'
import { Sidebar } from '../editor/Sidebar'
import { useSessionRecorder } from '../hooks/useSessionRecorder'
import { quizSaveChip, useServerSync } from '../hooks/useAutosave'
import { setAsideCopy } from '../lib/recorderQuarantine'
import { useAiAnswerRegistry } from '../hooks/useChatRegistry'
import { api, type QuizInfo, type ServerSession } from '../lib/api'
import { templatePromptTexts, templateWordCount } from '../lib/quizTemplate'
import { db } from '../db/dexie'
import { recorderStoppedCopy } from '../lib/recorderStopped'
import { RecoveryDownloads } from '../editor/RecoveryDownloads'
import { docStats, nodeWords } from '../editor/docStats'
import { archiveLocalCopy, bounded, recoverQuizBase } from '../lib/quizRecovery'
import {
  downloadName,
  downloadTextFile,
  isInvalidLinkError,
  quizConfirmCopy,
  quizCopyAfterSeal,
  quizLoadPhase,
  quizNameEnterAction,
  quizPendingCopy,
  quizStartRefusedPhase,
  quizTimeCopy,
  quizWaitingCopy,
  QUIZ_BAD_LINK,
  quizDoneHeading,
  quizSealedAtTimeUp,
  quizWordCount,
  serverAskedToWait,
  serverWaitCopy,
  timerAnnouncement,
  type QuizAttemptAccess,
  type QuizPhase,
} from '../lib/studentUx'
import { ImageNoticeToast } from '../editor/ImageNoticeToast'
import { DataNotice } from '../components/DataNotice'
import { HelpTip } from '../components/HelpTip'
import { NOTICE_VERSION, noticeVariant } from '../lib/dataNotice'

type Phase = QuizPhase

/** The sealed answer's content, or undefined when it cannot be read right now
 *  (offline, timed out, sealed record missing). Never throws. */
async function readSealed(sessionId: string): Promise<unknown> {
  try {
    return (await bounded(api.getSessionDoc(sessionId), 15_000)).content
  } catch {
    return undefined
  }
}

/** attemptAccess from GET /api/quiz/:token. Read past the client type (which
 *  predates the field): undefined when an older server leaves it out. */
function attemptAccessOf(res: object): QuizAttemptAccess | undefined {
  const v = (res as { attemptAccess?: unknown }).attemptAccess
  return v === null || v === 'sealed' || v === 'resume' || v === 'recovery' ? v : undefined
}

/** mm:ss, clamped at zero. */
function fmt(ms: number) {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** Word count of the answer region the cursor sits in (region = everything
 *  between one top-level question block and the next). Feeds the floating
 *  counter pill — the per-question count lives OFF the paper by design. */
function cursorQuestionWords(editor: Editor): { q: number; words: number } | null {
  const doc = editor.state.doc
  const sel = editor.state.selection.from
  type Region = { start: number; end: number; words: number }
  const regions: Region[] = []
  let cur: Region | null = null
  doc.forEach((node, offset) => {
    if (node.type.name === 'blockquote') {
      if (cur) regions.push(cur)
      cur = { start: offset, end: offset + node.nodeSize, words: 0 }
    } else if (cur) {
      cur.words += nodeWords(node)
      cur.end = offset + node.nodeSize
    }
  })
  if (cur) regions.push(cur)
  for (let i = 0; i < regions.length; i++) {
    if (sel >= regions[i].start && sel <= regions[i].end) return { q: i + 1, words: regions[i].words }
  }
  return null
}

export default function Quiz() {
  const { token = '' } = useParams()
  const [phase, setPhase] = useState<Phase>('loading')
  const [quiz, setQuiz] = useState<QuizInfo | null>(null)
  const [session, setSession] = useState<ServerSession | null>(null)
  const [resumed, setResumed] = useState(false)
  const [recoveryOnly, setRecoveryOnly] = useState(false)
  const [doneRecovery, setDoneRecovery] = useState<string | null>(null)
  /** serverNow - Date.now() at the moment we heard it — corrects student clocks. */
  const [clockOffset, setClockOffset] = useState(0)
  const [name, setName] = useState('')
  const [errorMsg, setErrorMsg] = useState('')
  const [starting, setStarting] = useState(false)
  const enteredRef = useRef(false)
  // The data notice on the name screen: Enter brings it into view rather than
  // starting, so only Begin records the acknowledgement (quizNameEnterAction).
  const noticeRef = useRef<HTMLDivElement>(null)
  // Begin waits for the identity round-trip (the server also copes if it
  // doesn't — /start mints an identity when the cookie is missing — but the
  // button should not invite a race on slow Wi-Fi).
  const [entered, setEntered] = useState(false)
  const [enterFailures, setEnterFailures] = useState(0)
  /** Consecutive failed loads that were NOT a bad link (timeout, offline, 5xx). */
  const [loadFailures, setLoadFailures] = useState(0)
  /** This browser has an unsubmitted attempt on this quiz (GET resumable). */
  const [inProgress, setInProgress] = useState(false)
  /** What /start would do with this browser's attempt (undefined: not said). */
  const [attemptAccess, setAttemptAccess] = useState<QuizAttemptAccess | undefined>(undefined)
  /** /start refused to resume while the quiz was not open (a server without
   *  the unpublished-resume path): stay on waiting until it opens or closes. */
  const resumeRefusedRef = useRef(false)

  const load = useCallback(async () => {
    try {
      const res = await bounded(api.getQuiz(token), 15_000)
      const { quiz: q, serverNow, userName, resumable } = res
      const access = attemptAccessOf(res)
      setAttemptAccess(access)
      setQuiz(q)
      setLoadFailures(0)
      setClockOffset(serverNow - Date.now())
      if (userName) setName((n) => n || userName)
      setInProgress(!!resumable && !!userName)
      if (q.state === 'open' || q.state === 'closed') resumeRefusedRef.current = false
      // 'unpublished' is a waiting state, not a dead end: the class opens the
      // link from the slide BEFORE the professor hits publish, and this page
      // must flip to the name form on its own when they do. A reload / crashed
      // tab mid-quiz goes back into the attempt, same clock, after ONE click
      // confirming who this is — also while the quiz is unpublished or its
      // open time was moved, so an honest student is not locked out of their
      // own attempt (see quizLoadPhase). The identity is a browser cookie, so
      // on a shared computer "Not me" mints a fresh identity.
      const resumeRefused = resumeRefusedRef.current
      setPhase((p) => quizLoadPhase({ state: q.state, resumable: !!resumable, userName, current: p, resumeRefused, attemptAccess: access }))
      // Identity cookie is minted ONCE per page load — never from the waiting
      // room's poll loop (a review proved polling /enter burned the whole
      // classroom's shared rate-limit bucket before the quiz even opened).
      if (!enteredRef.current) {
        enteredRef.current = true
        const tryEnter = async (attempt: number) => {
          try {
            await api.enterQuiz(token)
            setEntered(true)
          } catch {
            // Flaky Wi-Fi: retry with backoff. After two failures let Begin
            // through anyway — /start mints an identity itself when the
            // cookie is missing. (80 real browsers with 1 % request loss
            // found three students stuck on "Connecting…" forever.)
            setEnterFailures(attempt + 1)
            if (attempt < 4) window.setTimeout(() => void tryEnter(attempt + 1), 1500 * 2 ** attempt)
          }
        }
        void tryEnter(0)
      }
    } catch (err) {
      // Only the server saying "no such quiz" makes the link invalid. A
      // timeout, an offline laptop or a 5xx is transient: a first load offers
      // a retry, and a waiting-room poll simply tries again on its next tick —
      // one dropped poll must never eject a student who is waiting to start.
      if (isInvalidLinkError(err)) {
        setPhase('error')
        setErrorMsg(`${QUIZ_BAD_LINK.heading}. ${QUIZ_BAD_LINK.body}`)
        return
      }
      setLoadFailures((n) => n + 1)
      setPhase((p) => (p === 'loading' ? 'retry' : p))
    }
  }, [token])

  useEffect(() => {
    void load()
  }, [load])

  // The meeting's requirement is the UI, not just the URL, staying neutral:
  // the browser tab must read as the course quiz, never as this tool.
  useEffect(() => {
    const prev = document.title
    document.title = quiz?.title ?? 'Quiz'
    return () => { document.title = prev }
  }, [quiz?.title])

  // Waiting room: poll until the window opens — the class sits on this screen
  // while the professor talks, and it flips to the name form by itself.
  useEffect(() => {
    if (phase !== 'waiting') return
    const t = window.setInterval(() => void load(), 10_000)
    return () => window.clearInterval(t)
  }, [phase, load])

  // A failed first load retries by itself when the connection comes back (and
  // on a slow timer), so a student is not stranded if they miss the button.
  useEffect(() => {
    if (phase !== 'retry') return
    const again = () => void load()
    const t = window.setInterval(again, 10_000)
    window.addEventListener('online', again)
    return () => { window.clearInterval(t); window.removeEventListener('online', again) }
  }, [phase, load])

  // The name screen's time line counts down to the window's close, so it is
  // refreshed while a student sits on it.
  const [, setNameTick] = useState(0)
  useEffect(() => {
    if (phase !== 'name' || !quiz?.lockAt) return
    const t = window.setInterval(() => setNameTick((n) => n + 1), 30_000)
    return () => window.clearInterval(t)
  }, [phase, quiz?.lockAt])
  const timeLine = quiz ? quizTimeCopy({ timeLimitMin: quiz.timeLimitMin, lockAt: quiz.lockAt, now: Date.now() + clockOffset }) : null

  const start = async (nameArg?: string) => {
    const trimmed = (nameArg ?? name).trim().replace(/\s+/g, ' ')
    // Accept whatever the student types (trial feedback): non-empty, ≤120.
    if (trimmed.length < 1 || trimmed.length > 120) {
      setErrorMsg('Please enter your name.')
      setPhase('name')
      return
    }
    setStarting(true)
    setErrorMsg('')
    // Only Begin on the name screen of a non-blind quiz is an acknowledgement
    // of the notice shown there; it says which version and which Ask AI
    // wording that was, so the server can refuse a start whose notice is out
    // of date. An auto-resume (nameArg) showed no notice and says nothing.
    const shownAi = nameArg === undefined && quiz && !quiz.blind
      ? noticeVariant({ aiEnabled: quiz.aiEnabled, aiLevel: quiz.aiLevel })
      : undefined
    try {
      const { session: s, sealed, resumed: wasResumed, serverNow, questions: startedQuestions, recoveryOnly: readOnlyRecovery = false } = await bounded(api.startQuiz(token, trimmed, nameArg === undefined && quiz && !quiz.blind ? NOTICE_VERSION : undefined, shownAi), 20_000)
      setClockOffset(serverNow - Date.now())
      if (!sealed) {
        if (startedQuestions !== undefined) {
          setQuiz(current => current ? { ...current, questions: startedQuestions } : current)
        } else {
          // Compatibility with a server still rolling out the /start metadata.
          const latest = await bounded(api.getQuiz(token), 15_000)
          if (latest.quiz.questions === null) throw new Error('Could not load the attempt questions. Please retry.')
          setQuiz(latest.quiz)
        }
      }
      setSession(s)
      setResumed(wasResumed)
      setRecoveryOnly(readOnlyRecovery)
      if (sealed) {
        // A local copy is left only when a submit was not seen to succeed. It
        // is offered (with a warning) only when it differs from the sealed
        // answer; one that matches is no longer needed.
        try {
          const backupKey = `quiz-doc-${s.id}`
          let local: string | null = null
          try { local = localStorage.getItem(backupKey) } catch { /* optional local copy */ }
          const copy = local === null ? null : quizCopyAfterSeal({ local, sealed: await readSealed(s.id), drained: false })
          if (local !== null && copy === null) {
            try { localStorage.removeItem(backupKey) } catch { /* ignore */ }
          }
          setDoneRecovery(copy)
        } catch { /* the done screen still opens */ }
      }
      // Already submitted (re-clicked the link after finishing): straight back
      // to the download screen — a quiz is one attempt.
      setPhase(sealed ? 'done' : 'writing')
    } catch (err) {
      const msg = (err as Error).message
      // The instructor changed Ask AI after this page loaded, so the notice
      // on screen describes a setting that is no longer true and no attempt
      // was created. Load the quiz again so the notice shows the current
      // setting, and stay on the name screen for the student to read it and
      // press Begin again. Without the reload every Begin would be refused.
      if ((err as { code?: unknown }).code === 'notice_outdated') {
        try {
          const latest = await bounded(api.getQuiz(token), 15_000)
          setQuiz(latest.quiz)
          // The quiz may also have closed, been unpublished or locked since:
          // go where a fresh load would (the waiting screen polls), not to a
          // name form with nothing to start.
          if (latest.quiz.state !== 'open') {
            setErrorMsg('')
            // A Continue screen names the attempt this browser holds, as a
            // fresh load does, never the name typed into the form.
            if (latest.userName) setName(latest.userName)
            const access = attemptAccessOf(latest)
            setAttemptAccess(access)
            setPhase(quizLoadPhase({
              state: latest.quiz.state, resumable: !!latest.resumable, userName: latest.userName ?? null,
              current: 'loading', resumeRefused: false, attemptAccess: access,
            }))
            return
          }
          // A quiz that turned blind shows no notice on the name screen.
          if (latest.quiz.blind) {
            setErrorMsg('The settings for this quiz changed after the page loaded. Select Begin again.')
          } else {
            setErrorMsg('The Ask AI setting for this quiz changed after the page loaded. The notice below now shows the current setting. Read it, then select Begin again.')
            window.setTimeout(() => {
              noticeRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
              noticeRef.current?.focus({ preventScroll: true })
            }, 0)
          }
        } catch {
          setErrorMsg('The Ask AI setting for this quiz changed after the page loaded. Reload the page to read the updated notice, then begin.')
        }
        setPhase('name')
        return
      }
      // Otherwise decide from the state we last loaded. A refused resume
      // while the quiz is not open goes back to the waiting screen (it polls
      // and offers Continue again when the quiz opens), never to a name form
      // with no poll.
      const code = (err as { code?: unknown }).code
      const next = quizStartRefusedPhase(quiz?.state, msg, typeof code === 'string' ? code : undefined)
      if (next === 'closed') {
        setErrorMsg('')
        setPhase('closed')
        return
      }
      if (next === 'waiting') {
        resumeRefusedRef.current = true
        setErrorMsg('')
        setPhase('waiting')
        return
      }
      if (next === 'confirm') {
        setErrorMsg('Could not open your attempt — check your connection and try again.')
        setPhase('confirm')
        return
      }
      setErrorMsg(msg.replace(/^\d+\s*/, '') || 'Could not start. Try again.')
      setPhase('name') // an auto-resume that failed falls back to the form
    } finally {
      setStarting(false)
    }
  }

  return (
    <div className="flex h-screen flex-col bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      {(phase === 'loading' || phase === 'resuming') && <Center>Loading…</Center>}
      {phase === 'confirm' && quiz && (
        <Center>
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-8 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <h1 className="text-xl font-semibold">{quiz.title}</h1>
            <p className="mt-3 text-slate-700 dark:text-slate-300">
              Continue as <span className="font-semibold">{name}</span>? {quizConfirmCopy(attemptAccess)}
            </p>
            <button
              type="button"
              disabled={starting}
              onClick={() => { setPhase('resuming'); void start(name) }}
              className="mt-5 w-full rounded-lg bg-blue-600 px-4 py-2.5 font-medium text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {starting ? 'Opening…' : `Continue as ${name}`}
            </button>
            <button
              type="button"
              disabled={starting}
              onClick={async () => {
                setStarting(true)
                try {
                  await api.leaveQuiz(token)
                  setName('')
                  setAttemptAccess(null)
                  // A new identity has no attempt, and a closed quiz starts none.
                  setPhase(quiz.state === 'closed' ? 'closed' : 'name')
                } catch {
                  setErrorMsg('Could not switch — reload the page and try again.')
                } finally {
                  setStarting(false)
                }
              }}
              className="mt-2 w-full rounded-lg border border-slate-300 px-4 py-2.5 font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              Not me — start as someone else
            </button>
            {errorMsg && <p className="mt-2 text-sm text-red-600 dark:text-red-400">{errorMsg}</p>}
          </div>
        </Center>
      )}
      {/* Only a link the server does not know reaches 'error'. Same words as
          the coding entry page (src/pages/CodeEntry.tsx). */}
      {phase === 'error' && (
        <Center>
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-8 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <h1 className="text-lg font-semibold">{QUIZ_BAD_LINK.heading}</h1>
            <p className="mt-2 text-sm leading-6 text-slate-600 dark:text-slate-400">{QUIZ_BAD_LINK.body}</p>
          </div>
        </Center>
      )}
      {phase === 'retry' && (
        <Center>
          <div className="max-w-sm text-center" role="alert">
            <h1 className="text-lg font-semibold">Could not load the quiz</h1>
            <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
              This looks like a connection problem, not a problem with your link. Check your internet
              connection — this page keeps trying by itself.
            </p>
            <button
              type="button"
              onClick={() => { setPhase('loading'); void load() }}
              className="mt-5 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-blue-700"
            >
              Try again
            </button>
          </div>
        </Center>
      )}
      {phase === 'closed' && <Center>This quiz is closed.</Center>}
      {phase === 'waiting' && quiz && (
        <Center>
          <div className="text-center">
            <h1 className="text-xl font-semibold">{quiz.title}</h1>
            <p className="mt-3 max-w-md text-slate-600 dark:text-slate-400">
              {quizWaitingCopy({ unlockAt: quiz.unlockAt, inProgress, timed: quiz.timeLimitMin != null || quiz.lockAt != null, now: Date.now() + clockOffset })}
            </p>
            {loadFailures > 0 && (
              <p role="status" className="mt-3 inline-flex items-center gap-1.5 text-sm text-amber-700 dark:text-amber-400">
                <CloudOff size={14} /> Connection trouble — still checking. Keep this page open.
              </p>
            )}
          </div>
        </Center>
      )}
      {phase === 'name' && quiz && (
        <Center>
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-8 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <h1 className="text-xl font-semibold">{quiz.title}</h1>
            {timeLine && (
              <p className="mt-2 flex items-start gap-1.5 text-sm text-slate-600 dark:text-slate-400">
                <Clock size={14} className="mt-0.5 shrink-0" aria-hidden /> <span>{timeLine}</span>
              </p>
            )}
            <label className="mt-6 block text-sm font-medium" htmlFor="quiz-name">
              Your full name
            </label>
            <input
              id="quiz-name"
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return
                const action = quizNameEnterAction({ blind: quiz.blind, ready: entered || enterFailures >= 2, starting })
                if (action === 'start') { void start(); return }
                if (action === 'show-notice') {
                  e.preventDefault()
                  // Focusing the notice (not Begin) also closes a phone keyboard;
                  // a second Enter must not acknowledge a notice still unread.
                  noticeRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
                  noticeRef.current?.focus({ preventScroll: true })
                }
              }}
              enterKeyHint={quiz.blind ? 'go' : 'next'}
              placeholder="First Last"
              className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-base outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-200 dark:border-slate-700 dark:bg-slate-950 dark:focus:ring-blue-900"
            />
            {errorMsg && <p className="mt-2 text-sm text-red-600 dark:text-red-400">{errorMsg}</p>}
            {!quiz.blind && (
              <div className="mt-5 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-blue-500" ref={noticeRef} tabIndex={-1}>
                <DataNotice compact aiEnabled={quiz.aiEnabled} aiLevel={quiz.aiLevel} title="Before you begin: about your data" />
              </div>
            )}
            <button
              type="button"
              disabled={starting || (!entered && enterFailures < 2)}
              onClick={() => void start()}
              aria-describedby={!quiz.blind ? 'quiz-notice-ack' : undefined}
              className="mt-5 w-full rounded-lg bg-blue-600 px-4 py-2.5 font-medium text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {starting ? 'Starting…' : entered || enterFailures >= 2 ? 'Begin' : 'Connecting…'}
            </button>
            {!quiz.blind && (
              <p id="quiz-notice-ack" className="mt-2 text-center text-xs text-slate-600 dark:text-slate-400">
                Selecting Begin confirms you have read this notice.
              </p>
            )}
          </div>
        </Center>
      )}
      {phase === 'writing' && quiz && session && (
        <QuizWriting
          quiz={quiz}
          session={session}
          resumed={resumed}
          recoveryOnly={recoveryOnly}
          clockOffset={clockOffset}
          onDone={(copy) => { setDoneRecovery(copy ?? null); setPhase('done') }}
        />
      )}
      {phase === 'done' && session && <DoneScreen sessionId={session.id} recoveryCopy={doneRecovery} title={quiz?.title}
        timeUp={quizSealedAtTimeUp(session, Date.now() + clockOffset)} />}
    </div>
  )
}

function Center({ children }: { children: React.ReactNode }) {
  // Scrolls instead of clipping when a card (the name screen with its data
  // notice, on a phone) is taller than the window; m-auto keeps it centred
  // whenever it fits.
  return (
    <div className="flex min-h-0 flex-1 overflow-y-auto p-6">
      <div className="m-auto flex w-full justify-center">{children}</div>
    </div>
  )
}

function QuizWriting({
  quiz,
  session,
  recoveryOnly,
  clockOffset,
  onDone,
}: {
  quiz: QuizInfo
  session: ServerSession
  resumed: boolean
  recoveryOnly: boolean
  clockOffset: number
  onDone: (recoveryCopy?: string) => void
}) {
  const [askOpen, setAskOpen] = useState(false)
  // Saved Ask AI answers, so a paste of one after a reload records as Ask AI.
  // Not gated on the panel (it mounts the chat only while open) or on
  // aiEnabled (answers given before Ask AI was switched off are still AI).
  useAiAnswerRegistry(session.id)
  const [tabConflict, setTabConflict] = useState(false)
  /** This tab handed the attempt over to another tab and is now inert. */
  const [movedAway, setMovedAway] = useState(false)
  const movedAwayRef = useRef(false)
  /** Escape hatch on the conflict screen: 'asking' = we posted a takeover
   *  request and are waiting for the lock; 'stalled' = no hand-over after a
   *  few seconds (other tab frozen, or an older build). */
  const [takeover, setTakeover] = useState<'idle' | 'asking' | 'stalled'>('idle')
  /** Every lock grant drains durable work and loads the server replay before
   * exposing an editable document. */
  const [rebasing, setRebasing] = useState(false)
  /** Recovery is uncertain: remain read-only and preserve local copies. */
  const [rebaseFailed, setRebaseFailed] = useState(false)
  /** The server asked this page to wait (a 429, e.g. many reloads): said
   *  while the quiz opens again by itself. */
  const [rebaseWait, setRebaseWait] = useState<string | null>(null)
  /** True once this tab actually holds the Web Lock. The recorder arms on
   *  THIS, not on "no conflict known yet": between mount and the 1.5 s
   *  conflict timer a second tab is rendered and focused, so a student who
   *  reopened the link and typed immediately would interleave a second
   *  document into the same event stream. */
  const [holdsLock, setHoldsLock] = useState(!('locks' in navigator))
  const handingOver = useRef(false)
  /** The Web Lock's resolver, shared with the takeover listener. Non-null in
   *  exactly one place: the tab that currently holds the lock. */
  const releaseLock = useRef<null | (() => void)>(null)
  const saveBackupRef = useRef<null | (() => void)>(null)
  const channelRef = useRef<BroadcastChannel | null>(null)
  const [words, setWords] = useState(0)
  const [qWords, setQWords] = useState<{ q: number; words: number } | null>(null)
  const [remaining, setRemaining] = useState<number | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const finished = useRef(false)
  const confirmed = useRef(false)
  const requested = useRef<'manual' | 'time' | null>(null)
  const nextSubmitAttempt = useRef(0)
  const [pendingSubmission, setPendingSubmission] = useState(false)
  const [recoveryAttempt, setRecoveryAttempt] = useState(0)
  const [recoveryCopy, setRecoveryCopy] = useState<string | null>(null)
  /** Is THIS tab the live writer right now — holding the lock, on a
   *  trustworthy document, not handing over? The recorder arms on exactly
   *  this predicate, and so must the countdown's auto-submit and the
   *  localStorage backup writer. Every hook runs before the early returns, so
   *  a second tab parked on the "already open in another tab" screen still
   *  runs the countdown — and at the bell it used to submit its mount-time
   *  document and WIN the race (nothing to flush), sealing the attempt over
   *  the live tab's work and truncating the student's download. */
  const liveWriterRef = useRef(false)

  // One tab per attempt, enforced with the Web Locks API. Two tabs on the
  // same resumed session would each run their own editor and recorder — two
  // different documents interleaved into one event stream, unrecoverable at
  // analysis time. The second tab gets a clear message instead.
  useEffect(() => {
    if (!('locks' in navigator)) return // very old browser: accept the risk
    let release: (() => void) | null = null
    let cancelled = false
    const ctrl = new AbortController()
    // Wait briefly instead of checking ifAvailable: StrictMode double-mounts
    // effects, so the first mount's lock is often still held for a beat when
    // the second requests it — an instant check would false-flag every dev
    // load. A real second tab keeps the lock forever, so the timer fires; and
    // if the first tab closes, the pending request acquires and the conflict
    // message clears itself.
    const timer = window.setTimeout(() => {
      setTabConflict(true)
    }, 1_500)
    navigator.locks
      .request(`quiz-tab-${session.id}`, { signal: ctrl.signal }, () => {
        // The grant can arrive AFTER this effect's cleanup already ran
        // (StrictMode mounts/unmounts synchronously; the lock grant is a
        // microtask later). Holding it then would zombie-block the real
        // mount's request forever — release immediately instead.
        if (cancelled) return Promise.resolve()
        window.clearTimeout(timer)
        setTabConflict(false)
        setHoldsLock(true)
        // Even a grant before the conflict timer fires needs a fresh base.
        setServerDocLoaded(false)
        setRebasing(true)
        return new Promise<void>((resolve) => {
          const self = () => {
            // Only clear the shared pointer if it is still ours — a stale
            // resolver from a StrictMode first mount must never unmark the
            // real holder (that would make it deaf to takeover requests).
            if (releaseLock.current === self) {
              releaseLock.current = null
              setHoldsLock(false)
            }
            resolve()
          }
          release = self
          releaseLock.current = self // held until unmount or hand-over
        })
      })
      .catch(() => undefined) // aborted on unmount — expected
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      release?.()
      ctrl.abort()
    }
  }, [session.id])

  const backupKey = `quiz-doc-${session.id}`
  const [serverDocLoaded, setServerDocLoaded] = useState(false)

  const editor = useEditor({
    extensions: [
      // Same extension set as the real editor, with a quiz-appropriate
      // placeholder (the "/" commands hint reads as writer-app noise here).
      // No placeholder hints on the paper (2026-08-31: keep the page as clean
      // as a blank Docs sheet — the cursor under the question is enough).
      ...extensions.map((e) =>
        e.name === 'placeholder'
          ? e.configure({ placeholder: '' })
          : // Autolink adds its mark in an APPENDED transaction, which TipTap
            // never emits to the recorder — the replay would lack it. Off for
            // the quiz (a typed URL stays plain text; nothing is lost).
            e.name === 'link'
            ? (e as unknown as { configure: (o: { autolink: boolean }) => typeof e }).configure({ autolink: false })
            : e,
      ),
      // Silent capture: the paste is still measured and recorded exactly like
      // the normal editor (blind changes what the student SEES, not the data).
      PasteCapture.configure({ onPaste: () => undefined }),
      // The professor's question blocks are read-only (trial feedback). The
      // texts come from the same helper that seeds them, so the lock matches
      // the template exactly and never freezes a student's own quote block.
      LockedTemplate.configure({ questionTexts: templatePromptTexts(quiz.questions) }),
    ],
    editable: false,
    // Pasted markdown stays the literal text that was pasted, as in the
    // writing editor (the recorder captures appended paste-rule changes too).
    enablePasteRules: false,
    autofocus: false, // placed by the effect below: first answer on a fresh template
    editorProps: { attributes: { class: 'ProseMirror', spellcheck: 'true' } },
  })

  // Every lock grant establishes an authoritative base, even a fresh start:
  // the questions in the earlier name-screen response may have changed.
  useEffect(() => {
    if (!holdsLock || !editor || movedAway) return
    let cancelled = false
    editor.setEditable(false)
    setRebaseFailed(false)
    let waitTimer: number | undefined
    // The local escape hatch must work even if the first network call fails.
    let raw: string | null = null
    try { raw = localStorage.getItem(backupKey) } catch { /* optional local copy */ }
    setRecoveryCopy(raw)
    void recoverQuizBase({
      read: () => db.pending.where('sessionId').equals(session.id).sortBy('id'),
      post: events => api.postEvents(session.id, events),
      remove: ids => db.pending.bulkDelete(ids),
      doc: () => api.getSessionDoc(session.id),
    }).then(content => {
      if (cancelled) return
      // Preserve any older local document separately before the normal backup
      // writer starts. Its relationship to the event log is unknown.
      if (raw && raw !== JSON.stringify(content)) {
        // Best effort and deduped (src/lib/quizRecovery.ts): a full
        // storage must not fail the rebase; the recovery banner already
        // offers this same copy for download.
        setRecoveryCopy(raw)
        archiveLocalCopy(`${backupKey}-recovery`, raw)
      } else { setRecoveryCopy(null) }
      const recoveredDoc = editor.schema.nodeFromJSON(content)
      const prompts = templatePromptTexts(quiz.questions)
      let promptIndex = 0
      recoveredDoc.forEach(node => {
        if (node.type.name === 'blockquote' && node.textContent === prompts[promptIndex]) promptIndex++
      })
      if (promptIndex !== prompts.length) throw new Error('The attempt questions do not match its recorded template.')
      editor.commands.setContent(content as JSONContent, false)
      const expected = recoveredDoc.toJSON()
      if (JSON.stringify(editor.getJSON()) !== JSON.stringify(expected)) {
        throw new Error('The editor could not load the recorded document.')
      }
      setServerDocLoaded(true)
      setRebasing(false)
      setRebaseWait(null)
    }).catch(async (err) => {
      if (cancelled) return
      const wait = serverAskedToWait(err)
      if (wait) {
        setRebaseWait(serverWaitCopy(wait, 'Your quiz opens'))
        waitTimer = window.setTimeout(() => { if (!cancelled) setRecoveryAttempt(n => n + 1) }, wait.retryMs)
        return
      }
      if (/^(403|409)/.test((err as Error).message ?? '')) {
        try {
          const result = await bounded(api.getSession(session.id), 15_000)
          if (cancelled) return
          if (result.session.submittedAt) {
            confirmed.current = true
            // Some recorded changes were refused by the sealed session. The
            // warning (and the local copy) stays only if the sealed answer
            // differs from this browser's copy, or cannot be checked.
            const sealed = await readSealed(session.id)
            if (cancelled) return
            const copy = quizCopyAfterSeal({ local: raw, sealed, drained: false })
            if (copy === null) {
              try { localStorage.removeItem(backupKey) } catch { /* ignore */ }
            }
            onDone(copy ?? undefined)
            return
          }
        } catch { /* retry remains available; no local work is deleted */ }
      }
      if (!cancelled) setRebaseFailed(true)
    })
    return () => { cancelled = true; window.clearTimeout(waitTimer) }
  }, [holdsLock, editor, session.id, backupKey, movedAway, recoveryAttempt, quiz.questions])

  // Recorder stays DISABLED (null session) until the resume base is in the
  // editor: setContent dispatches a ProseMirror transaction, and recording it
  // would double the whole document in the replay. Same reason for `rebasing`
  // (a hand-over rewrites the document). `movedAway` detaches it for good:
  // this tab must never record, snapshot, or beacon again — a snapshot of its
  // now-stale document would poison the other tab's replay base. `tabConflict`
  // is the same hazard before the fact: a tab parked on the conflict screen
  // holds a document from whenever it loaded, and its 30-second snapshot timer
  // would keep posting that stale document over the real writer's.
  // Put plainly: this tab records only while it is the one holding the lock.
  const deadlineMs = session.deadlineAt ? new Date(session.deadlineAt).getTime() : null
  const liveWriter = serverDocLoaded && holdsLock && !rebasing && !movedAway && !rebaseFailed && !tabConflict
  liveWriterRef.current = liveWriter
  const { flushNow, pendingCount, pendingChangeCount, ready, dead, stopReason, setAside, persistNow, freezeNow, resumeNow } = useSessionRecorder(editor, liveWriter ? session.id : null, true)
  // Why saving stopped decides the advice — a reload cannot clear a full
  // document, and after a lost sign-in it can start a new attempt.
  const stopped = recorderStoppedCopy(stopReason ?? 'unavailable', 'quiz', dead ? pendingChangeCount() : 0)
  useEffect(() => {
    editor?.setEditable(liveWriter && !requested.current && !handingOver.current && !dead
      && !recoveryOnly && (deadlineMs === null || Date.now() + clockOffset < deadlineMs))
  }, [editor, liveWriter, dead, recoveryOnly, deadlineMs, clockOffset])
  // Word meter + throttled local backup, one transaction listener for both.
  useEffect(() => {
    if (!editor) return
    let backupTimer: number | null = null
    const tWords = templateWordCount(quiz.questions ?? [])
    const saveBackup = () => {
      // After a hand-over this tab's document is frozen and behind the tab that
      // took over. Writing it back (on pagehide, say, when the student finally
      // closes this tab) would put a stale document over the fresh backup and
      // hand a later resume a base the server never had.
      if (confirmed.current || movedAwayRef.current || !liveWriterRef.current) return
      try {
        localStorage.setItem(backupKey, JSON.stringify(editor.getJSON()))
      } catch {
        /* storage full/blocked — the server record is the real safety net */
      }
    }
    // The hand-over listener writes the final backup through this, before it
    // sets movedAwayRef — so that one write is the last and freshest.
    saveBackupRef.current = saveBackup
    const onTr = () => {
      // Same word definition as the instructor report (src/editor/docStats.ts).
      const total = docStats(editor.state.doc).words
      setWords(Math.max(0, total - tWords))
      setQWords(cursorQuestionWords(editor))
      // The backup must never lag the recording: a tab closed 1–2 s after
      // its last keystroke used to reopen from a backup that was BEHIND the
      // events already sent, so every later step was recorded against a
      // document the server did not have (60-browser rehearsal: three
      // sessions the server could not replay). Write within 250 ms and,
      // synchronously, the moment the tab hides or unloads.
      if (backupTimer === null) {
        backupTimer = window.setTimeout(() => { backupTimer = null; saveBackup() }, 250)
      }
    }
    const onHide = () => { if (document.visibilityState === 'hidden') saveBackup() }
    editor.on('transaction', onTr)
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', saveBackup)
    onTr()
    return () => {
      editor.off('transaction', onTr)
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', saveBackup)
      if (backupTimer !== null) window.clearTimeout(backupTimer)
      if (saveBackupRef.current === saveBackup) saveBackupRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, backupKey])

  // Handover freezes edits, waits for durable writes, then releases the lock.
  // The receiver drains those rows before loading the server replay. A submit
  // request (including an ambiguous timeout) excludes handover until confirmed.
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return
    const ch = new BroadcastChannel(`quiz-tab-${session.id}`)
    channelRef.current = ch
    ch.onmessage = async (e: MessageEvent) => {
      if ((e.data as { type?: string } | null)?.type !== 'takeover') return
      const release = releaseLock.current
      if (!release || movedAwayRef.current || handingOver.current || requested.current || !serverDocLoaded) return // only the live writer hands over
      handingOver.current = true
      editor?.setEditable(false)
      saveBackupRef.current?.()
      try {
        await persistNow()
      } catch {
        handingOver.current = false
        editor?.setEditable(!requested.current && !recoveryOnly && (deadlineMs === null || Date.now() + clockOffset < deadlineMs))
        setSubmitError('Could not save this tab for handover. Keep this tab open and try again.')
        return
      }
      movedAwayRef.current = true
      liveWriterRef.current = false
      setMovedAway(true)
      release()
    }
    return () => {
      channelRef.current = null
      ch.close()
    }
  }, [session.id, editor, persistNow, serverDocLoaded, recoveryOnly, deadlineMs, clockOffset])

  const requestTakeover = useCallback(() => {
    setTakeover('asking')
    // Repeat a couple of times: a holder that just loaded may have its lock
    // before its channel. Repeats are ignored once it has stepped aside.
    const ping = () => channelRef.current?.postMessage({ type: 'takeover' })
    ping()
    window.setTimeout(ping, 500)
    window.setTimeout(ping, 1_500)
    // Nothing here waits for a reply. The ONLY proof the other tab really
    // stopped is this tab's still-pending lock request being granted, which
    // clears the conflict screen on its own. If that has not happened in a few
    // seconds, say so honestly rather than spin forever.
    window.setTimeout(() => setTakeover((t) => (t === 'asking' ? 'stalled' : t)), 6_000)
  }, [])

  // First focus: a fresh template used to autofocus 'end' — the caret landed
  // under the LAST question, so a student who just started typing answered
  // Question 2 first. Put it in the first answer space; a resumed document
  // (student text present) continues at the end.
  const focusedOnce = useRef(false)
  useEffect(() => {
    if (!editor || !liveWriter || focusedOnce.current) return
    focusedOnce.current = true
    const doc = editor.state.doc
    let firstAnswer = -1
    let seenQuestion = false
    doc.forEach((node, offset) => {
      if (firstAnswer >= 0) return
      if (node.type.name === 'blockquote') seenQuestion = true
      else if (seenQuestion) firstAnswer = offset + 1
    })
    let rest = doc.textContent
    for (const q of templatePromptTexts(quiz.questions)) rest = rest.replace(q, '')
    const untouched = firstAnswer >= 0 && rest.trim() === ''
    editor.commands.focus(untouched ? firstAnswer : 'end')
  }, [editor, liveWriter, quiz.questions])

  // Sync status for the header: what the recorder has NOT yet been able to
  // hand to the server, read the same way as the writing editor's save line
  // (useServerSync). 'saved' only once the server has everything; 'offline'
  // the moment the browser says so; 'dead' when the recorder gave up, so
  // the chip never shows a green check while nothing is being saved.
  const sync = quizSaveChip(useServerSync({ pendingCount, ready, dead }, true, editor).sync)

  const finish = useCallback(
    async (reason: 'manual' | 'time') => {
      // A tab that handed the attempt over must never seal it — its countdown
      // keeps ticking, and submitting at time-up would cut off the tab the
      // student is actually writing in (which runs the same countdown).
      if (finished.current || handingOver.current || !editor || movedAwayRef.current || !liveWriterRef.current) return
      if (Date.now() < nextSubmitAttempt.current) return
      // The countdown and the 5 s retry call this again while a hand-in is
      // pending. Only the first call clears the last message: clearing it on
      // every automatic retry made "keep this page open" flash on and off.
      const retrying = requested.current !== null
      requested.current = reason
      setPendingSubmission(true)
      nextSubmitAttempt.current = Date.now() + 5_000
      finished.current = true
      setSubmitting(true)
      if (!retrying) setSubmitError('')
      editor.setEditable(false)
      // Stop attention events (tab hidden, window blur) before the drain, as
      // Student does: one recorded after the seal is refused (409), stops the
      // recorder and leaves its row in IndexedDB for good. Every path that
      // leaves the attempt open resumes recording.
      freezeNow()
      // A recorder rejected by a sealed session retains its queue. Confirm
      // the seal without mistaking that retained count for a fresh drain.
      if (dead) {
        try {
          const result = await bounded(api.getSession(session.id), 15_000)
          if (result.session.submittedAt) {
            confirmed.current = true
            // Rows the server refused are still queued here, so the page
            // warns unless the sealed answer is exactly what is on screen.
            const sealed = await readSealed(session.id)
            const copy = quizCopyAfterSeal({ local: JSON.stringify(editor.getJSON()), sealed, drained: false })
            if (copy === null) {
              try { localStorage.removeItem(backupKey) } catch { /* ignore */ }
            }
            onDone(copy ?? undefined)
            return
          }
        } catch { /* retain all local work and keep the pending screen */ }
        finished.current = false
        resumeNow()
        setSubmitting(false)
        setSubmitError('Recording stopped. Could not confirm submission; your local work has been kept.')
        return
      }
      const content = editor.getJSON()
      const plainText = editor.getText()

      // Submitting SEALS the session — any recorded transactions still in the
      // buffer at that moment would be 409'd and lost forever. Drain first.
      // If this pass cannot drain, leave the recorder mounted and retry.
      // The server remains responsible for its deadline/ingest grace policy.
      const attempts = 4
      // pendingCount() is meaningless until the durable queue has been read
      // back (a resumed student who clicks Submit within a second of the page
      // loading would otherwise seal over their own recovered keystrokes).
      const hydration = await ready()
      if (hydration === 'failed') {
        finished.current = false
        resumeNow()
        setSubmitting(false)
        setSubmitError('Could not read your saved recording. Keep this page open and reload when connected; your backup has been kept.')
        return
      }
      for (let a = 0; a < attempts && pendingCount() > 0; a++) {
        await flushNow()
        if (pendingCount() === 0) break
        await new Promise((r) => setTimeout(r, 1_500))
      }

      if (pendingCount() > 0) {
        // Refuse to seal over unflushed recording. Nothing is lost — the
        // buffer and the durable queue keep everything — the student just
        // needs the network back for a moment.
        finished.current = false
        resumeNow()
        editor.setEditable(false)
        setSubmitting(false)
        setSubmitError('Submission pending — keep this page open. Your saved recording will retry when connected.')
        return
      }

      // The drain above takes seconds; a takeover can land inside it. Sealing
      // then would cut off the tab the student has just moved to (every later
      // event 409s). Re-check at the last possible moment and stand down.
      if (movedAwayRef.current || !liveWriterRef.current) {
        finished.current = false
        resumeNow()
        setSubmitting(false)
        return
      }
      try {
        // Empty answers submit too: "Submit" must mean sealed now, not
        // "looks done but stays open until the sweeper".
        await bounded(api.submit(session.id, { content, plainText }), 20_000)
      } catch (err) {
        const msg = (err as Error).message
        if (msg.startsWith('409') || msg.startsWith('403')) {
          // Confirm a seal explicitly. A rejection alone may only mean the
          // deadline or ownership gate; preserve the backup in either case.
          try {
            const result = await bounded(api.getSession(session.id), 15_000)
            if (!result.session.submittedAt) throw new Error('Not sealed')
            // Sealed by an earlier submit whose answer was lost, or by the
            // server at time-up. The drain above already delivered every
            // recorded change, so this is an ordinary finish unless the
            // sealed answer is readable and really differs from the page.
            // The backup is removed only once the sealed answer is seen to
            // match; otherwise it stays in this browser.
            confirmed.current = true
            const sealed = await readSealed(session.id)
            const copy = quizCopyAfterSeal({ local: JSON.stringify(editor.getJSON()), sealed, drained: true })
            if (copy === null && sealed !== undefined) {
              try { localStorage.removeItem(backupKey) } catch { /* ignore */ }
            }
            setSubmitting(false)
            onDone(copy ?? undefined)
            return
          } catch {
            finished.current = false
            resumeNow()
            setSubmitting(false)
            setSubmitError('Could not confirm submission. Keep this page open; your backup has been kept.')
            return
          }
        } else {
          finished.current = false
          resumeNow()
          editor.setEditable(false)
          setSubmitting(false)
          setSubmitError('Submission pending — check your connection and keep this page open. Your backup has been kept.')
          return
        }
      }
      try {
        localStorage.removeItem(backupKey)
      } catch { /* ignore */ }
      setSubmitting(false)
      confirmed.current = true
      onDone()
    },
    [editor, session.id, backupKey, onDone, flushNow, pendingCount, ready, dead, freezeNow, resumeNow],
  )

  useEffect(() => {
    const retry = () => { if (requested.current) void finish(requested.current) }
    const timer = window.setInterval(retry, 5_000)
    window.addEventListener('online', retry)
    return () => { window.clearInterval(timer); window.removeEventListener('online', retry) }
  }, [finish])

  // Recovery-only grants can arise from an instructor closing availability
  // before the original deadline. Drain/seal without ever enabling editing.
  useEffect(() => {
    if (recoveryOnly && liveWriter) void finish('time')
  }, [recoveryOnly, liveWriter, finish])

  // The countdown. Server-clocked: remaining time comes from deadlineAt and
  // the measured client-server clock offset, never the local clock alone.
  useEffect(() => {
    if (!deadlineMs) return
    const tick = () => {
      const left = deadlineMs - (Date.now() + clockOffset)
      setRemaining(left)
      if (left <= 0) void finish('time')
    }
    tick()
    const t = window.setInterval(tick, 500)
    return () => window.clearInterval(t)
  }, [deadlineMs, clockOffset, finish, liveWriter])

  // Leaving mid-quiz should take one deliberate extra click.
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      // Closing a handed-over tab is exactly what we asked the student to do.
      if (!confirmed.current && !movedAwayRef.current) e.preventDefault()
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [])

  // The pending banner promises a copy in this browser only when the saved
  // recording could be read (finish's hydration-failure message says not).
  const recordingUnreadable = submitError.startsWith('Could not read your saved recording')
  const low = remaining !== null && remaining < 5 * 60_000
  const critical = remaining !== null && remaining < 60_000

  const cancelConfirm = useCallback(() => setConfirming(false), [])
  // A submission that started without the dialog (time-up, recovery) closes
  // it, so it does not come back once that submission is settled.
  useEffect(() => {
    if (submitting || pendingSubmission) setConfirming(false)
  }, [submitting, pendingSubmission])

  // Screen readers hear the countdown at milestones (10, 5, 2, 1 min, 30 s,
  // 10 s), politely — never a per-second interruption of the student's typing.
  const announcedRemaining = useRef<number | null>(null)
  const [timerSpoken, setTimerSpoken] = useState('')
  useEffect(() => {
    if (remaining === null) return
    const message = timerAnnouncement(announcedRemaining.current, remaining)
    announcedRemaining.current = remaining
    if (message) setTimerSpoken(message)
  }, [remaining])

  // What the save chip says. One source for the label and the tooltip, so the
  // two can never disagree (the tooltip used to claim "saved" while dead).
  const saveChip = pendingSubmission
    ? { tone: 'warn' as const, label: 'Submission pending', detail: 'Submission pending. Keep this page open until the server confirms it.' }
    : sync === 'dead'
      ? { tone: 'dead' as const, label: stopped.chip, detail: stopped.message }
      : sync === 'offline'
        ? { tone: 'warn' as const, label: 'Offline — keep writing', detail: 'No connection. Keep writing — everything is kept in this browser and sent when you are back online.' }
        : sync === 'saving'
          ? { tone: 'busy' as const, label: 'Saving…', detail: 'Sending your recent writing to the server…' }
          : { tone: 'ok' as const, label: 'Saved', detail: 'Everything you have written is saved on the server.' }


  if (movedAway) {
    return (
      <Center>
        <div className="max-w-md text-center">
          <h1 className="text-lg font-semibold">Your quiz moved to your other tab.</h1>
          <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
            Everything you wrote is there and your time is still running. You can close this tab.
          </p>
        </div>
      </Center>
    )
  }

  if (rebaseFailed) {
    return (
      <Center>
        <div className="max-w-md text-center">
          <h1 className="text-lg font-semibold">Could not recover your recorded writing yet.</h1>
          <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
            Keep this page open. Reconnect and retry; local backups are being preserved.
          </p>
          {recoveryCopy && (
            <p className="mt-4 text-sm text-slate-700 dark:text-slate-300">
              Save the copy this browser kept: <RecoveryDownloads raw={recoveryCopy} title={quiz.title} />
            </p>
          )}
          <button type="button" onClick={() => setRecoveryAttempt(n => n + 1)} className="mt-4 rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800">Retry recovery</button>
        </div>
      </Center>
    )
  }

  // Not yet holding the lock: the editor must not be typeable, because the
  // recorder is not armed and unrecorded keystrokes are worse than a moment's
  // wait. The grant is normally a microtask, so this flashes only when another
  // tab really holds the attempt.
  if (!holdsLock || tabConflict || rebasing || !serverDocLoaded) {
    return (
      <Center>
        <div className="max-w-md text-center">
          {!tabConflict && !rebasing ? (
            rebaseWait
              ? <p role="status" className="text-sm text-slate-600 dark:text-slate-400">{rebaseWait}</p>
              : <p className="text-sm text-slate-500 dark:text-slate-400">Opening your quiz…</p>
          ) : rebasing || takeover === 'asking' ? (
            <>
              <h1 className="text-lg font-semibold">Moving your quiz to this tab…</h1>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
                One moment — everything you have written comes with it.
              </p>
            </>
          ) : (
            <>
              <h1 className="text-lg font-semibold">This quiz is already open in another tab.</h1>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
                Close this tab and continue where you were — your work is there.
              </p>
              {takeover === 'stalled' && (
                <p className="mt-4 text-sm text-amber-700 dark:text-amber-400">
                  The other tab hasn't answered yet. Try once more, or find it and keep writing there.
                </p>
              )}
              <button
                type="button"
                onClick={requestTakeover}
                className="mt-5 rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                {takeover === 'stalled' ? 'Try again' : 'Continue here instead'}
              </button>
              <p className="mt-2 text-xs text-slate-500 dark:text-slate-500">
                Can't find the other tab? This brings your writing here and stops the other one. Nothing is lost.
              </p>
            </>
          )}
        </div>
      </Center>
    )
  }

  return (
    <>
      <header className="flex items-center justify-between gap-3 border-b border-slate-200 bg-white px-4 py-2.5 dark:border-slate-800 dark:bg-slate-900">
        <h1 className="min-w-0 truncate text-sm font-semibold">{quiz.title}</h1>
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
          {/* Visible at every width: a phone has no hover, so the chip itself
              must say when work is NOT being saved. The calm states collapse to
              an icon on small screens; the ones that need action keep their text. */}
          <span
            role="status"
            aria-live="polite"
            title={saveChip.detail}
            className={`flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium ${
              saveChip.tone === 'dead'
                ? 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300'
                : saveChip.tone === 'warn'
                  ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
                  : saveChip.tone === 'busy'
                    ? 'text-slate-500 dark:text-slate-400'
                    : 'text-emerald-700 dark:text-emerald-400'
            }`}
          >
            {pendingSubmission || saveChip.tone === 'busy'
              ? <Loader2 size={13} className="animate-spin" aria-hidden />
              : saveChip.tone === 'ok' ? <Check size={13} aria-hidden /> : <CloudOff size={13} aria-hidden />}
            <span className={saveChip.tone === 'ok' || saveChip.tone === 'busy' ? 'sr-only sm:not-sr-only' : ''}>
              {saveChip.label}
            </span>
          </span>
          {/* The chip's detail without a mouse (its title is hover-only). */}
          {saveChip.detail && <HelpTip topic="saving">{saveChip.detail}</HelpTip>}
          {/* With a word target the page says "Aim for about N words in
              total", so the total must stay visible on phones too — in a
              compact "212/300" form. Without a target it may hide there. */}
          {(() => {
            const wc = quizWordCount(words, quiz.wordTarget)
            return (
              <span
                className={`${wc.showOnPhone ? '' : 'hidden sm:inline '}text-xs tabular-nums text-slate-500 dark:text-slate-400`}
                title={wc.spoken}
              >
                {wc.showOnPhone ? (
                  <>
                    <span className="sm:hidden" aria-hidden>{wc.short}</span>
                    <span className="sr-only sm:hidden">{wc.spoken}</span>
                    <span className="hidden sm:inline">{wc.long}</span>
                  </>
                ) : (
                  wc.long
                )}
              </span>
            )
          })()}
          {remaining !== null && (
            <span
              role="timer"
              // The visible clock is silent to assistive tech; the polite
              // milestone region below speaks instead of every tick.
              aria-live="off"
              aria-label={`Time remaining ${fmt(remaining)}`}
              // The countdown was easy to miss, so:
              // bigger type, roomier chip, same calm→amber→red escalation.
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-base font-bold tabular-nums ${
                critical
                  ? 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300'
                  : low
                    ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
                    : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              <Clock size={16} aria-hidden /> {fmt(remaining)}
            </span>
          )}
          <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{timerSpoken}</span>
          {quiz.aiEnabled !== false && <button
            type="button"
            onClick={() => setAskOpen((v) => !v)}
            className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium ${
              askOpen
                ? 'border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-300'
                : 'border-slate-300 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
            }`}
          >
            <Sparkles size={13} /> Ask AI
          </button>}
          <button
            type="button"
            disabled={submitting || pendingSubmission}
            onClick={() => setConfirming(true)}
            className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {submitting ? 'Submitting…' : pendingSubmission ? 'Submission pending' : 'Submit'}
          </button>
        </div>
      </header>
      {/* A hand-in that could not get through yet (offline at the bell, a
          failed drain): a steady banner outside the scrolling page, visible
          at every width, instead of a hover title a phone cannot show. */}
      {/* The live region stays mounted so the banner is announced when it appears. */}
      <div role="status">
        {pendingSubmission && (sync === 'offline' || submitError) && (
          <div className="border-b border-amber-300 bg-amber-50 px-4 py-2.5 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
            <p className="font-medium">{quizPendingCopy({ reason: requested.current, offline: sync === 'offline', localCopy: !recordingUnreadable })}</p>
            {submitError && <p className="mt-0.5 text-xs">{submitError}</p>}
          </div>
        )}
      </div>

      {/* On phones the Ask AI panel is a full-screen `fixed inset-0` layer
          (Sidebar). The transform makes this row its containing block, so the
          panel fills the space below the header and the countdown and Submit
          stay in view (a quiz-only need; the Sidebar itself is unchanged). */}
      <div className="flex min-h-0 flex-1 max-md:[transform:translateZ(0)]">
        {/* The writing canvas is the student editor's paper metaphor — a white
            page on a gray surface, Google-Docs familiar — not an app card. */}
        <main className="quiz-canvas editor-surface min-w-0 flex-1 overflow-y-auto bg-slate-100 dark:bg-slate-950">
          <div className="mx-auto max-w-[880px]">
            {recoveryCopy && (
              <div role="status" className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
                Loaded your saved answers. This browser also kept a different copy, preserved in case you need it.
                <RecoveryDownloads raw={recoveryCopy} title={quiz.title} className="ml-2" />
              </div>
            )}
            {setAside.count > 0 && !dead && !pendingSubmission && (
              <div role="status" className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
                {setAsideCopy(setAside, 'quiz')}
              </div>
            )}
            {dead && !pendingSubmission && (
              <div role="alert" className="mb-4 rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200">
                {stopped.message}
                <span className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={!editor}
                    onClick={() => {
                      if (!editor) return
                      downloadTextFile(downloadName(quiz.title, 'answers', 'txt'), editor.getText({ blockSeparator: '\n\n' }))
                    }}
                    className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-red-700 disabled:opacity-50"
                  >
                    <Download size={12} aria-hidden /> Download my answers (.txt)
                  </button>
                  {stopped.offerReload && (
                    <button type="button" onClick={() => window.location.reload()} className="rounded-md border border-red-300 px-2.5 py-1 text-xs font-medium transition hover:bg-red-100 dark:border-red-800 dark:hover:bg-red-900/40">
                      Reload page
                    </button>
                  )}
                </span>
              </div>
            )}
            {submitError && !pendingSubmission && (
              <p role="alert" className="mb-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
                {submitError}
              </p>
            )}
            {quiz.instructions && (
              <p className="mb-4 whitespace-pre-wrap text-sm text-slate-600 dark:text-slate-400">{quiz.instructions}</p>
            )}
            {quiz.wordTarget != null && (
              <p className="mb-4 text-xs text-slate-500 dark:text-slate-400">
                Aim for about {quiz.wordTarget} words in total.
              </p>
            )}
            <div className="editor-paper">
              <EditorContent editor={editor} />
            </div>
          </div>
          {qWords && (
            <div
              className="pointer-events-none fixed bottom-4 left-4 z-40 rounded-full border border-slate-200 bg-white/95 px-3 py-1.5 text-xs font-medium tabular-nums text-slate-600 shadow-sm dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-300"
              title="Word count for the question your cursor is in"
            >
              Question {qWords.q} · {qWords.words} {qWords.words === 1 ? 'word' : 'words'}
            </div>
          )}
        </main>
        <Sidebar
          editor={editor as Editor | null}
          sessionId={session.id}
          open={askOpen && quiz.aiEnabled !== false}
          tab="ask"
          askOnly
          aiLevel={quiz.aiLevel}
          onTabChange={() => undefined}
          onClose={() => setAskOpen(false)}
          sources={[]}
        />
      </div>

      {/* Never lingers over a submission already under way (time-up). */}
      {confirming && !submitting && !pendingSubmission && (
        <QuizSubmitDialog
          onCancel={cancelConfirm}
          onConfirm={() => { setConfirming(false); void finish('manual') }}
        />
      )}
      <ImageNoticeToast where="quiz" blind={quiz.blind} />
    </>
  )
}

/** "Submit your answers?" — a modal named by its title and described by its
 *  text. Focus starts on Keep writing (the safe choice), Tab stays inside,
 *  Escape or a click outside keeps writing, and focus goes back to the header's
 *  Submit button on close. It keeps role="dialog" (not ConfirmDialog's
 *  alertdialog): the rehearsal scripts find it with getByRole('dialog'). */
function QuizSubmitDialog({ onCancel, onConfirm }: { onCancel: () => void; onConfirm: () => void }) {
  const titleId = useId()
  const bodyId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    cancelRef.current?.focus()
    return () => previous?.focus?.()
  }, [])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onCancel()
      } else if (e.key === 'Tab') {
        e.preventDefault()
        ;(document.activeElement === cancelRef.current ? confirmRef.current : cancelRef.current)?.focus()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onCancel])
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onCancel}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm rounded-xl bg-white p-6 shadow-xl dark:bg-slate-900"
      >
        <h2 id={titleId} className="text-base font-semibold">Submit your answers?</h2>
        <p id={bodyId} className="mt-2 text-sm text-slate-600 dark:text-slate-400">
          You won't be able to edit after submitting.
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            className="rounded-lg border border-slate-300 px-3.5 py-2 text-sm font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
          >
            Keep writing
          </button>
          <button
            ref={confirmRef}
            type="button"
            onClick={onConfirm}
            className="rounded-lg bg-blue-600 px-3.5 py-2 text-sm font-semibold text-white hover:bg-blue-700"
          >
            Submit
          </button>
        </div>
      </div>
    </div>
  )
}

/** recoveryCopy: null = the submitted answers hold everything (no warning);
 *  '' = something may be missing and there is no local copy; else the local
 *  copy to offer (quizCopyAfterSeal). The page cannot tell whether the course
 *  also collects a file (no LMS flag in the quiz payload), so the download is
 *  offered without claiming it is required. */
function DoneScreen({ sessionId, recoveryCopy, title, timeUp = false }: { sessionId: string; recoveryCopy: string | null; title?: string; timeUp?: boolean }) {
  return (
    <Center>
      <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-8 text-center shadow-sm dark:border-slate-800 dark:bg-slate-900">
        {/* Said like the coding workspace: time is up, so the work was handed in. */}
        <h1 className="text-xl font-semibold">{quizDoneHeading({ recovery: recoveryCopy !== null, timeUp })}</h1>
        {recoveryCopy !== null && (
          <div role="alert" className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
            {recoveryCopy
              ? 'Your submitted answers may not include everything you wrote in this browser. Download the copy below and contact your instructor.'
              : 'Your submitted answers may not include your last changes. Contact your instructor if something is missing.'}
            {recoveryCopy && <RecoveryDownloads raw={recoveryCopy} title={title || 'quiz'} className="mt-2 flex justify-center" />}
          </div>
        )}
        <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">
          {recoveryCopy !== null ? 'Your instructor can see the answers that were submitted.' : 'Your instructor can see your answers.'}
          {' '}If your instructor asked you to hand in a file as well (in Canvas, for example), download it here.
        </p>
        <a
          href={`/api/sessions/${sessionId}/export?format=docx`}
          className="mt-6 flex w-full items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 font-medium text-white hover:bg-blue-700"
        >
          <Download size={16} /> Download (.docx)
        </a>
        <a
          href={`/api/sessions/${sessionId}/export?format=txt`}
          className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg border border-slate-300 px-4 py-2 text-sm text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
        >
          <FileText size={14} /> Plain text (.txt)
        </a>
        <p className="mt-4 text-xs text-slate-400 dark:text-slate-500">You can close this tab.</p>
      </div>
    </Center>
  )
}

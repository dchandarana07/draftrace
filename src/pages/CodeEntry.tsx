/**
 * Front door of a coding assignment, reached from the link an instructor
 * shares (/c/:token). Collects the student's name, shows the data notice for
 * coding assignments (src/lib/code/dataNotice.ts) above the start button, and
 * hands over to the workspace page (/ide/), which is a separate full page
 * because the workbench can only be started once per page load. The start
 * request says which version of the notice was shown; the server stamps a new
 * attempt with it (code_attempts.notice_*).
 */
import { useCallback, useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { Clock } from '../ui/icons'
import { useSystemTheme } from '../code/ui/useSystemTheme'
import { CodeDataNotice } from '../code/ui/DataControls'
import { codeNoticeVersion } from '../lib/code/dataNotice'
import { when } from '../code/format'
import { RUN_BROWSERS } from '../code/runnerProbe'

type EntryInfo = {
  /** Null on an unpublished assignment, for anyone but its owner or a student with an attempt. */
  title: string | null
  instructions: string | null
  /** Why `instructions` is null although the assignment has some: a timed
   *  assignment shows them at the start (the clock starts then), and others
   *  once they open. */
  instructionsWithheld?: 'timed' | 'not-open' | null
  language: string
  state: 'open' | 'locked_until' | 'closed' | 'unpublished'
  unlockAt: string | null
  lockAt: string | null
  timeLimitMin: number | null
  knownName: string | null
  /** False for a signed-in account (instructor, LMS launch): the attempt
   *  carries the account's own name, and no typed name is taken. */
  nameEditable?: boolean
  /** How this browser's identity was established: 'lms' after opening the assignment from Canvas. */
  identity?: 'lms' | 'typed' | 'account' | null
  /** The assignment takes course launches only. */
  lmsOnly?: boolean
  /** This browser cannot start here: the assignment takes course launches only. */
  lmsBlocked?: boolean
  attempt: { id: string; submitted: boolean } | null
  /** The server lets staff delete coding records: which text of the data notice to show, and
   *  which version to send with Start. Absent (read as off) from older servers. */
  dataDeletion?: boolean
  serverNow: number
}

const LANGUAGE_NAME: Record<string, string> = { python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript' }

/** `status`: the server's answer, or 0 when it could not be reached. */
class EntryError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => { throw new EntryError('Could not reach the server. Check your connection and try again.', 0) })
  const json = (await res.json().catch(() => null)) as (T & { error?: string }) | null
  if (!res.ok || !json) throw new EntryError(json?.error ?? `Request failed (${res.status})`, res.status)
  return json
}

/** "1 minute", "45 minutes". */
export const minutes = (n: number) => `${n} minute${n === 1 ? '' : 's'}`

export const workspaceUrl = (attemptId: string) => `/ide/?attempt=${encodeURIComponent(attemptId)}`

// The coding pages' one date form ("Sat, Nov 21, 10:49 PM"): src/code/format.ts.
const clock = (iso: string) => when(iso)
/** A phone-size screen: the workspace this page opens needs a laptop or desktop. */
const PHONE = '(max-width: 640px)'

/** Inside another site's page (an LMS frame) the browser does not keep this site's sign-in, so nothing started there could be reopened. */
function framedByAnotherSite(): boolean {
  if (window.top === window.self) return false
  try { return window.top!.location.origin !== window.location.origin } catch { return true }
}

export default function CodeEntry() {
  // Dark or light as the system is set, like the workspace this page opens.
  useSystemTheme()
  const { token = '' } = useParams()
  const framed = framedByAnotherSite()
  const base = `/api/code/entry/${encodeURIComponent(token)}`
  const [info, setInfo] = useState<EntryInfo | null>(null)
  const [missing, setMissing] = useState(false)
  /** The assignment could not be loaded for another reason than a link that leads nowhere. */
  const [loadError, setLoadError] = useState('')
  const [phone, setPhone] = useState(() => typeof matchMedia === 'function' && matchMedia(PHONE).matches)
  useEffect(() => {
    if (typeof matchMedia !== 'function') return
    const m = matchMedia(PHONE)
    const on = () => setPhone(m.matches)
    m.addEventListener('change', on)
    return () => m.removeEventListener('change', on)
  }, [])
  const [name, setName] = useState('')
  const [asSomeoneElse, setAsSomeoneElse] = useState(false)
  /** "I am not X" was pressed on an attempt in progress: the consequence is shown before anything changes. */
  const [confirmingSwitch, setConfirmingSwitch] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    try {
      const next = await call<EntryInfo>(base)
      setInfo(next)
      setLoadError('')
    } catch (err) {
      // Only a 404 means the link leads nowhere; anything else (offline, a server error) is said as itself.
      if (err instanceof EntryError && err.status === 404) setMissing(true)
      else setLoadError(err instanceof EntryError && err.status === 0 ? err.message : 'The assignment could not be loaded. Reload the page to try again.')
    }
  }, [base])
  useEffect(() => { void load() }, [load])

  // An assignment that has not opened yet opens by itself.
  useEffect(() => {
    if (info?.state !== 'locked_until') return
    const wait = info.unlockAt ? Math.max(2_000, new Date(info.unlockAt).getTime() - info.serverNow + 500) : 30_000
    const t = setTimeout(() => void load(), Math.min(wait, 60_000))
    return () => clearTimeout(t)
  }, [info, load])

  async function start() {
    setBusy(true)
    setError('')
    try {
      // Continuing under the name this browser already has sends no name: a
      // different name on a link starts a new identity (someone else on this computer).
      // The notice version shown on this page: a new attempt records it, and a page left open
      // across a change of the notice is asked to reload rather than start under the old text.
      const r = await call<{ attemptId: string; submitted: boolean; studentName?: string }>(`${base}/start`, { name: known ? '' : name.trim(), noticeVersion: codeNoticeVersion(deletable) })
      if (r.submitted) await load()
      else window.location.assign(workspaceUrl(r.attemptId))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function switchPerson() {
    setBusy(true)
    setError('')
    try {
      await call(`${base}/leave`, {})
      setName('')
      setAsSomeoneElse(true)
      setConfirmingSwitch(false)
      await load()
    } catch (err) {
      // The server says why when it can (too many new names from this network, say).
      const why = (err as Error).message
      setError(why && !/^Request failed/.test(why) ? why : 'Could not switch. Reload the page and try again.')
    } finally {
      setBusy(false)
    }
  }

  // The name this browser already carries: a link identity named earlier (here
  // or on another assignment), or an account's own. Shown, not edited: typing a
  // different one on a link would start a new identity, which "Not X?" does plainly.
  const known = !asSomeoneElse && info?.knownName ? info.knownName : null
  // Which text of the data notice this page shows, and so which version Start sends.
  const deletable = info?.dataDeletion === true
  // A link identity's attempt in progress, which anyone at this computer could open.
  const inProgress = !!known && !!info?.attempt && !info.attempt.submitted && info.nameEditable !== false
  const account = info?.nameEditable === false
  const heading = info?.title ?? 'Coding assignment'
  // Indigo, the accent of the workspace this page opens and of the record pages.
  const button = 'w-full rounded-lg border border-transparent bg-indigo-600 px-4 py-2.5 font-medium text-white hover:bg-indigo-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 disabled:opacity-50'
  // Switching person when nothing is under way is the rare path: a quiet text button under the main one.
  const quiet = 'mt-3 w-full rounded-md py-1 text-center text-sm text-slate-600 underline decoration-slate-300 underline-offset-2 hover:text-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-500 disabled:opacity-50 dark:text-slate-400 dark:decoration-slate-600 dark:hover:text-slate-100'
  // With someone's attempt in progress, "not me" is as plain as continuing: same size, beside it.
  const second = 'w-full rounded-lg border border-slate-300 bg-white px-4 py-2.5 font-medium text-slate-800 hover:bg-slate-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 disabled:opacity-50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800'
  // A timed attempt started now may be cut short by the close.
  const minutesUntilClose = info?.lockAt ? Math.floor((new Date(info.lockAt).getTime() - info.serverNow) / 60_000) : null
  const shell = 'flex min-h-screen items-center justify-center bg-slate-50 p-4 text-slate-900 sm:p-6 dark:bg-slate-950 dark:text-slate-100'
  const panel = 'w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8 dark:border-slate-800 dark:bg-slate-900'

  if (framed) {
    return (
      <div className={shell}>
        <main className={panel}>
          <h1 className="text-xl font-semibold">{heading}</h1>
          <p className="mt-4 text-sm leading-6 text-slate-700 dark:text-slate-300">
            This assignment needs its own browser tab. Nothing has started yet, and no time is running.
          </p>
          <a className={`${button} mt-5 block text-center`} href={window.location.href} target="_blank" rel="noopener">Open in a new tab</a>
        </main>
      </div>
    )
  }

  return (
    <div className={shell}>
      {missing && (
        <main className={panel}>
          <h1 className="text-lg font-semibold">This link does not open an assignment</h1>
          <p className="mt-2 text-sm leading-6 text-slate-600 dark:text-slate-400">It may be an old link that your instructor has replaced, or it may be incomplete. Ask your instructor for the current link.</p>
        </main>
      )}
      {!missing && !info && loadError && (
        <main className={panel}>
          <h1 className="text-lg font-semibold">The assignment could not be loaded</h1>
          <p className="mt-2 text-sm leading-6 text-slate-600 dark:text-slate-400" role="alert">{loadError}</p>
          <button type="button" onClick={() => { setLoadError(''); void load() }} className={`${button} mt-4`}>Try again</button>
        </main>
      )}
      {!missing && !info && !loadError && <p className="text-sm text-slate-600 dark:text-slate-400" role="status">Loading the assignment…</p>}
      {info && (
        <main className={panel}>
          <p className="text-sm text-slate-500 dark:text-slate-400">{info.title === null ? '' : 'Coding assignment · '}{LANGUAGE_NAME[info.language] ?? info.language}</p>
          <h1 className="mt-1 text-xl font-semibold">{heading}</h1>
          {/* Someone's attempt is in progress in this browser: whose, first, before anything else. */}
          {inProgress && (confirmingSwitch ? (
                <section aria-label="Start as someone else?" className="mt-4 rounded-lg border border-slate-300 p-4 text-sm leading-6 text-slate-700 dark:border-slate-600 dark:text-slate-300">
                  <h2 className="font-medium text-slate-900 dark:text-slate-100">Start as someone else?</h2>
                  <p className="mt-1">
                    {known}’s work stays saved for the instructor, but it cannot be continued from this browser afterwards. If you are {known}, go back.
                  </p>
                  <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <button type="button" disabled={busy} onClick={() => void switchPerson()} className={button}>Start as someone else</button>
                    <button type="button" disabled={busy} onClick={() => setConfirmingSwitch(false)} className={second}>Go back</button>
                  </div>
                </section>
              ) : (
                <section aria-label="An attempt in progress in this browser" className="mt-4 rounded-lg border border-slate-300 p-4 text-sm leading-6 text-slate-700 dark:border-slate-600 dark:text-slate-300">
                  <p>
                    This browser has an attempt in progress by <span className="font-semibold text-slate-900 dark:text-slate-100">{known}</span>.
                  </p>
                  <p className="mt-1">
                    Continuing opens {known}’s files, and everything done in them is recorded as {known}’s work. If you are not {known}, do not continue: start as yourself.
                  </p>
                  <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <button type="button" disabled={busy} onClick={() => void start()} className={button}>
                      {busy ? 'Opening…' : `Continue as ${known}`}
                    </button>
                    <button type="button" disabled={busy} onClick={() => setConfirmingSwitch(true)} className={second}>I am not {known}</button>
                  </div>
                </section>
              ))}

          {info.attempt?.submitted && known ? (
            <>
              <p className="mt-4 text-sm leading-6 text-slate-700 dark:text-slate-300">
                Submitted as <span className="font-semibold">{known}</span>. You can look at the same record your instructor sees.
              </p>
              <a className={`${button} mt-5 block text-center`} href={`/c/${encodeURIComponent(token)}/record/${info.attempt.id}`}>View your record</a>
              {(!account || info.identity === 'lms') && (
                <>
                  <p className="mt-4 text-sm leading-6 text-slate-600 dark:text-slate-400">
                    On a shared computer, sign out when you are done, so the next person does not see your name or open your record. Closing the window does not sign you out.
                  </p>
                  <button type="button" disabled={busy} onClick={() => void switchPerson()} className={`${second} mt-3`}>Sign out of this browser</button>
                  <p className="mt-2 text-center text-xs text-slate-500 dark:text-slate-400">Not {known}? Signing out lets you start as yourself.</p>
                </>
              )}
            </>
          ) : info.state === 'locked_until' && !info.attempt ? (
            <p className="mt-4 text-sm leading-6 text-slate-700 dark:text-slate-300">
              {info.unlockAt ? `Opens ${clock(info.unlockAt)}. ` : 'Not open yet. '}Keep this page open and it will let you in.
              {info.instructionsWithheld === 'not-open' && ' The instructions appear here when it opens.'}
              {info.instructionsWithheld === 'timed' && ` The instructions appear when you start${info.timeLimitMin ? `, and your ${minutes(info.timeLimitMin)} start then` : ''}.`}
            </p>
          ) : (info.state === 'closed' || info.state === 'unpublished') && !info.attempt ? (
            <p className="mt-4 text-sm leading-6 text-slate-700 dark:text-slate-300">
              {info.state === 'closed' ? 'This assignment is closed.' : 'This assignment is not open yet. Your instructor has not published it; open this link again later.'}
            </p>
          ) : (
            <>
              {info.instructions && (
                <p className="mt-4 max-h-48 overflow-y-auto whitespace-pre-wrap text-sm leading-6 text-slate-700 dark:text-slate-300">{info.instructions}</p>
              )}
              {info.instructionsWithheld === 'timed' && (
                <p className="mt-4 text-sm leading-6 text-slate-700 dark:text-slate-300">
                  This assignment is timed. Its instructions appear in the workspace when you start, and the timer starts then, so reading them is part of your time.
                </p>
              )}
              <div className="mt-4 space-y-1 text-sm text-slate-600 dark:text-slate-400">
                {info.timeLimitMin && !info.attempt && (
                  <p className="flex items-start gap-1.5"><Clock size={14} className="mt-[3px] shrink-0" aria-hidden />
                    <span>
                      You will have {minutes(info.timeLimitMin)} once you begin
                      {minutesUntilClose !== null && minutesUntilClose < info.timeLimitMin
                        ? `, or less: the assignment closes ${clock(info.lockAt!)}${minutesUntilClose >= 1 ? `, so starting now leaves about ${minutesUntilClose} minute${minutesUntilClose === 1 ? '' : 's'}` : ', less than a minute from when this page loaded'}.`
                        : '.'}
                    </span>
                  </p>
                )}
                {info.lockAt && <p className="flex items-center gap-1.5"><Clock size={14} className="shrink-0" aria-hidden /> Closes {clock(info.lockAt)}.</p>}
              </div>

              {phone && (
                <p className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm leading-6 text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100" role="note">
                  Open this on a laptop or desktop. The coding workspace needs a larger screen than a phone.
                  {info.timeLimitMin && !info.attempt ? ' This assignment is timed, and the time starts when you open the workspace.' : ''}
                </p>
              )}
              <CodeDataNotice className="mt-5" title="Before you start: about your data" deletable={deletable} />
              <p className="mt-2 text-xs leading-5 text-slate-500 dark:text-slate-400">If you paste something, you can add a note saying where it came from.</p>

              {info.lmsBlocked ? (
                <p className="mt-5 rounded-lg border border-slate-300 p-4 text-sm leading-6 text-slate-700 dark:border-slate-600 dark:text-slate-300" role="status">
                  Open this assignment from your course in Canvas. This link does not start an attempt.
                </p>
              ) : known && account ? (
                <>
                  <p className="mt-5 text-sm leading-6 text-slate-700 dark:text-slate-300">
                    {info.identity === 'lms' ? 'You opened this from Canvas as ' : 'You are signed in as '}
                    <span className="font-semibold">{known}</span>. The attempt is recorded under this name.
                  </p>
                  <button type="button" disabled={busy} onClick={() => void start()} className={`${button} mt-3`}>
                    {busy ? 'Opening…' : info.attempt ? 'Continue' : 'Open the workspace'}
                  </button>
                  {/* A course launch signs this browser in for hours: on a shared computer, the next person must be able to leave it. */}
                  {info.identity === 'lms' && (
                    <button type="button" disabled={busy} onClick={() => void switchPerson()} className={quiet}>Not {known}? Sign out of this browser</button>
                  )}
                </>
              ) : inProgress ? null : known ? (
                <>
                  <button type="button" disabled={busy} onClick={() => void start()} className={`${button} mt-5`}>
                    {busy ? 'Opening…' : `Start as ${known}`}
                  </button>
                  <p className="mt-2 text-center text-xs text-slate-500 dark:text-slate-400">The attempt is recorded under the name {known}.</p>
                  <button type="button" disabled={busy} onClick={() => void switchPerson()} className={quiet}>Not {known}? Start as someone else</button>
                </>
              ) : (
                <form onSubmit={(e) => { e.preventDefault(); if (!busy && name.trim()) void start() }}>
                  <label className="mt-5 block text-sm font-medium" htmlFor="code-name">Your full name</label>
                  <input
                    id="code-name"
                    autoFocus
                    value={name}
                    maxLength={120}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="First Last"
                    className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-base outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-200 dark:border-slate-700 dark:bg-slate-950 dark:focus:ring-indigo-900"
                  />
                  <button type="submit" disabled={busy || !name.trim()} className={`${button} mt-4`}>
                    {busy ? 'Opening…' : 'Open the workspace'}
                  </button>
                </form>
              )}
              {!info.lmsBlocked && !info.attempt && (
                <p id="code-notice-ack" className="mt-3 text-xs text-slate-500 dark:text-slate-400">Starting confirms you have read the notice above.</p>
              )}
              <p className="mt-3 text-xs text-slate-500 dark:text-slate-400">Works in an up-to-date {RUN_BROWSERS} on a laptop or desktop.</p>
            </>
          )}
          {error && <p className="mt-3 text-sm text-red-600 dark:text-red-400" role="alert">{error}</p>}
        </main>
      )}
    </div>
  )
}

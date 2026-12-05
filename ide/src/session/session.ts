/**
 * The student workspace for one attempt: /ide/?attempt=<id>.
 *
 * Order matters, and each step exists to keep a student's work:
 *
 *  1. Take the attempt over from any other tab of this browser (tabs.ts), so
 *     two tabs never write the same local store.
 *  2. Load the attempt. Submitted: show that, with the record.
 *  3. Deliver events an earlier page load left unsent, under the writer
 *     token they were made with (drain.ts). Only then claim, so a claim
 *     whose reply is lost cannot strand them.
 *  4. Claim: this page becomes the attempt's one writer and gets the
 *     server's files, which now include everything delivered.
 *  5. Boot the workbench on those files; capture every change through
 *     CaptureAdapter (one logical copy of each file) into the Recorder
 *     (numbered, stored locally until the server acknowledges it).
 *  6. Runs, tests, notes, submit and the deadline act on that same copy.
 *
 * Whenever the attempt cannot take more work (submitted, opened elsewhere,
 * time over, a refused record) the workbench is covered and made inert, so
 * nothing can be typed that would not be recorded.
 */
import { getService, ICommandService, IHostService, ITextFileService, IThemeService } from '@codingame/monaco-vscode-api'
import { startCapture } from '../capture/capture.js'
import { installEditContextProbe } from '../capture/editContextProbe.js'
import type { CaptureEvent } from '../capture/types.js'
import { registerRuntime } from '../workbench/runtime.js'
import { bootWorkbench, createWorkspace } from '../workbench/setup.js'
import type { ThemeKind } from '../workbench/settings.js'
import { CaptureAdapter } from '../../../src/lib/code/fromCapture'
import { LIMITS, WORKSPACE_FACTS, eventProblem, isProgramInputPaste, nonSpaceChars, validPath, workspaceBytes, type Cause, type CodeEvent, type EditEvent, type FileMap, type Unsequenced, type WorkspaceFact } from '../../../src/lib/code/protocol'
import { Recorder } from '../../../src/lib/code/recorder'
import { applyChanges } from '../../../src/lib/code/replay'
import { openAttemptStore, type AttemptStore } from '../../../src/lib/code/recorderStore'
import { createCodeRunner, type CodeRunner } from '../../../runner/src/client'
import { attemptApi, leaveBrowser, type AttemptInfo, type ClaimReply, type Reply } from './api.js'
import { announcement, endsAt as endTime, serverOffset, timeLeft } from './clock.js'
import { drainAll, dropLeftovers } from './drain.js'
import { SubmitHold, deliverAfterSeal, signOutPlan } from './submitHold.js'
import { runSubmit, sentReflection } from './submitFlow.js'
import { unsavedNotice } from './saveState.js'
import { Runs, type RunState } from './runs.js'
import { RELOAD_UNMATCHED, reloadEdits, type FilePlan, type ProgramInput } from './runModel.js'
import { takeAttemptTab } from './tabs.js'
import { leavePage } from './leave.js'
import { Cover, Notices, PasteToast, TopBar, announce, clockText, h, mountFrame, noteForm, openDialog, type NoteKind, type SaveView } from './ui.js'
import '../style.css'
import './session.css'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LANGUAGE_NAME = { python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript' } as const
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Said wherever the work is over: the identity cookie outlasts the window. */
const SHARED_COMPUTER = 'On a shared computer, sign out of this browser when you are done, so the next person does not see your name or open your record. Closing the window does not sign you out.'

type CaptureOut = ReturnType<CaptureAdapter['push']>
/** `chars`: characters not counting spaces and line breaks, as the record page counts them (nonSpaceChars). */
type PasteItem = { seq: number; file: string; chars: number; text: string; ts: number; notes: Array<{ kind: string; text?: string }> }

/** `canRunPrograms`: false when this browser failed entry.ts's check that it can run programs. */
export async function startSession(attemptId: string, opts: { canRunPrograms?: boolean } = {}): Promise<void> {
  const frame = mountFrame()
  const html = document.documentElement
  html.dataset.ideTheme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  const loading = frame.workbench.querySelector('.ide-loading')
  frame.workbench.inert = true

  // ── state ──
  let info: AttemptInfo | null = null
  let writer = ''
  let recorder: Recorder | null = null
  let store: AttemptStore | null = null
  let adapter: CaptureAdapter | null = null
  let runs: Runs | null = null
  let runner: CodeRunner | null = null
  let offset = 0
  let ends: number | null = null
  let takenOver = false
  /** Staff deleted this attempt (a 410 from any request): this page has stopped for good. */
  let deleted = false
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  let submitting = false
  let submitted = false
  let timeUpStarted = false
  let reflectionDraft = ''
  let closeDialog: (() => void) | null = null
  let hiding = false
  let unsentSince = 0
  let lastStable: SaveView = { tone: 'ok', text: 'Saved', title: '' }
  let lastSavedAt = 0
  const pastes = new Map<number, PasteItem>()
  let earlierPastesLoaded = false
  /** The files the server held when this page claimed the attempt (names in it were accepted then). */
  let claimedFiles: FileMap = {}
  /** The attempt had events before this page load (so it may have pastes this page has not seen). */
  let hadEarlierEvents = false
  /** Writes this page is making for a program run, by path: each text the file will hold, in order, and
   *  what the text that write adds is recorded as (runModel.stagesForWritten). */
  const expected = new Map<string, Array<{ text: string; cause: Cause }>>()
  /** The same plans, kept a little longer for a document open in an editor: it takes the program's
   *  writes by reloading from disk, which can come after the writes and fold several into one.
   *  `prior`: the record's text of the file before the run's writes. */
  const reloads = new Map<string, { prior: string; stages: Array<{ text: string; cause: Cause }>; until: number }>()
  /** Outside pastes in the Pastes list by paste id: one paste that reached the files in several
   *  edits (a Replace box paste used by several replaces) is one item, at its first edit's seq. */
  const pasteItemById = new Map<string, number>()
  /** seq of each edit of such a paste → the seq of its item, so a note on any of them finds it. */
  const pasteItemOf = new Map<number, number>()
  /** Outside-pasted text that went into the files with no item of its own in the Pastes list (a
   *  later edit of a listed paste, or text a program wrote from pasted input), by edit seq: copies
   *  of a paste in the files that pasteFact must not take for text that was there already. */
  const unlistedPasteText = new Map<number, string>()
  let fsRef: ReturnType<typeof createWorkspace> | null = null
  let previousLeft = Number.POSITIVE_INFINITY
  let storeFailed = false
  /** This computer was told to forget the attempt (sign-out): nothing more may be kept here. */
  let storeCleared = false
  let reflectionSent = false
  let lastWall = Date.now()
  let lastPerf = performance.now()
  let ticks = 0
  /** Text the student copied from the assignment's instructions or visible tests on this page, newest last. */
  const hostCopies: Array<{ text: string; at: number }> = []
  /** Text copied in the workspace's editors this page load (line breaks as \n), newest last: a paste
   *  into the terminal that the browser gave no paste event for is internal when it is one of these. */
  const editorCopies: string[] = []
  /** The latest paste into the program terminal: capture saw a paste event there (with its text and
   *  origin), or the terminal's paste command ran (palette, context menu, keybinding). */
  let terminalPaste: { origin: ProgramInput['origin']; via: 'paste' | 'command'; at: number } | null = null
  const lf = (t: string) => t.replace(/\r\n?/g, '\n')

  const api = UUID.test(attemptId) ? attemptApi(attemptId) : null
  const now = () => Date.now() + offset
  const canWork = () => !!recorder && !recorder.stopped && !takenOver && !deleted && !submitting && !submitted && !timeUpStarted

  // ── page chrome ──
  const bar = new TopBar(frame.bar, {
    instructions: () => openInstructions(),
    pastes: () => void openPastes(),
    run: () => { if (canWork()) void runs?.run() },
    tests: () => { if (canWork()) void runs?.runTests() },
    stop: () => runs?.stop(),
    submit: () => openSubmit(),
  })
  bar.setHeading('Coding assignment', '')
  bar.setRun({ kind: 'idle', text: '' }, false)
  bar.setWorking(false)
  const notices = new Notices(frame.notices)
  const cover = new Cover(frame.stage, frame.workbench)
  const toast = new PasteToast(frame.stage)

  /** Set once the workbench has started: only then is there a host service to ask (leave.ts). */
  let workbenchStarted = false
  /** Leaves or reloads without the workbench's own "leave site?" question. */
  const leave = (url: string | null) => leavePage(url, workbenchStarted ? () => getService(IHostService) : null, location)
  const recordUrl = () => (info?.assignment.token ? `/c/${encodeURIComponent(info.assignment.token)}/record/${encodeURIComponent(attemptId)}` : null)
  const closeAnyDialog = () => { closeDialog?.(); closeDialog = null }

  // ── screens ──
  /** `byTime`: sealed by the workspace's automatic submit at the time limit (not by the student's own). */
  const showSubmitted = (already: boolean, after = 0, byTime = false) => {
    closeAnyDialog()
    toast.hide()
    bar.setSave({ tone: 'ok', text: 'Submitted', title: '' })
    bar.setTime(null)
    bar.setWorking(false)
    const url = recordUrl()
    const token = info?.assignment.token ?? null
    cover.show(already ? 'This attempt is submitted' : 'Submitted', [
      already ? 'Your files can no longer be changed.' : byTime ? 'Time is up, so your work was submitted. Your files can no longer be changed.' : 'Your work is in. Your files can no longer be changed.',
      ...(reflectionSent ? ['Your reflection was submitted as you had written it so far.'] : []),
      ...(after ? [`${after === 1 ? 'A change' : `${after} changes`} to your files came just after you submitted, so ${after === 1 ? 'it is' : 'they are'} not part of the submission. The record says that work arrived after the submit.`] : []),
      'You can look at the record of how your files were written. Your instructor sees the same record.',
      ...(token ? [SHARED_COMPUTER] : []),
    ], [
      ...(url ? [{ label: 'View your record', primary: true, run: () => void leave(url) }] : []),
      ...(token ? [{ label: 'Sign out of this browser', run: () => void signOut(token) }] : []),
    ])
    announce(already ? 'This attempt is submitted.' : 'Submitted.', true)
  }

  /**
   * Gives this browser a fresh identity after the work is in (see leaveBrowser). Work this
   * computer still holds that the server never took is kept, or cleared only after the student
   * is told, by signOutPlan (submitHold.ts).
   */
  const signOut = async (token: string, confirmed = false) => {
    // A page that opened on an attempt already submitted never opened the store: what an earlier
    // visit left there (events, the spill) is this computer's too, and goes with the rest.
    const local = store ?? await openAttemptStore(attemptId).catch(() => null)
    // Unread (the store failed): assume there is work, so nothing is cleared without the student knowing.
    const unsent = local ? await local.load().then((x) => x.events.length, () => Math.max(1, recorder?.unsent ?? 0)) : recorder?.unsent ?? 0
    const plan = signOutPlan({ unsent, sealed: submitted, linkIdentity: !!info?.linkIdentity })
    const changes = `${unsent} change${unsent === 1 ? '' : 's'}`
    if (plan === 'ask' && !confirmed) {
      cover.show('Some changes were not saved', [
        `${changes} made here never reached the server.`,
        'After you sign out, this browser cannot open this attempt again, so they would be lost. Download a copy of your files first if you need them.',
      ], [
        { label: 'Download a copy of your files', run: downloadFiles },
        { label: 'Sign out anyway', run: () => void signOut(token, true) },
        { label: 'Stay signed in', primary: true, run: () => cover.show('Still signed in', [
          `This browser still carries your name and keeps the ${changes}. If your instructor gives more time, open the assignment again here to send them.`,
          SHARED_COMPUTER,
        ], [
          { label: 'Download a copy of your files', run: downloadFiles },
          { label: 'Sign out of this browser', run: () => void signOut(token) },
        ]) },
      ])
      return
    }
    try {
      const r = await leaveBrowser(token)
      if (r.status !== 200) {
        cover.show('Not signed out', [r.body?.error ? `The server answered: ${r.body.error}` : `The server answered ${r.status}.`, 'This browser still carries your name. Try again in a moment.'], [
          { label: 'Try again', primary: true, run: () => void signOut(token, confirmed) },
        ])
        return
      }
      // What this page kept of the attempt on this computer goes too, unless it holds work the
      // server may still take: then it stays for the student's next visit from their course.
      // (The editor itself keeps no files in the browser's storage.)
      if (plan !== 'keep') {
        // Nothing of the attempt is left on this computer, nor written there as the window closes.
        storeCleared = true
        await local?.clear().catch(() => undefined)
      }
      cover.show('Signed out of this browser', [
        submitted
          ? 'This browser no longer carries your name. Your submitted work and its record are kept; your instructor sees them as before.'
          : 'This browser no longer carries your name. What reached the server is kept and will be submitted automatically; your instructor sees it as before.',
        ...(plan === 'keep' ? [`The ${changes} that never reached the server stay on this computer. If your instructor gives more time, open the assignment from your course on this computer to send them.`] : []),
        'You can close this window.',
      ])
      announce('Signed out of this browser.', true)
    } catch {
      cover.show('Not signed out', ['The server could not be reached, so this browser still carries your name. Try again when the connection is back.'], [
        { label: 'Try again', primary: true, run: () => void signOut(token, confirmed) },
      ])
    }
  }

  const showSignedOut = () => {
    cover.show('You are signed out', [
      'This browser no longer has your sign-in for this assignment (cookies may have been cleared).',
      'If you opened it from your course page, open it there again, then press Try again. Otherwise ask your instructor. Starting again under your name would begin a new, empty attempt.',
    ], [{ label: 'Try again', primary: true, run: () => void leave(null) }])
  }

  /**
   * Staff deleted this attempt (any request answered 410 `deleted`). Everything stops: no request
   * about it is sent again (the recorder is disposed, the heartbeat ends), what this computer kept
   * of it is cleared (it could never be delivered, and it belongs to no other attempt), and the
   * student is told. The files still in this window can be downloaded; nothing else keeps them.
   */
  async function showDeleted(): Promise<void> {
    if (deleted) return
    deleted = true
    if (heartbeatTimer) clearInterval(heartbeatTimer)
    heartbeatTimer = null
    // No countdown, resync or automatic submit for an attempt that no longer exists (tick, timeUp).
    ends = null
    closeAnyDialog()
    toast.hide()
    frame.workbench.inert = true
    const hadFiles = !!adapter
    bar.setSave({ tone: 'stop', text: 'Attempt deleted', title: '' })
    bar.setTime(null)
    bar.setWorking(false)
    cover.show('This attempt was deleted', [
      'Your instructor or the site administrator deleted this attempt and everything recorded in it. Nothing more can be saved to it, and this browser no longer keeps any of it.',
      ...(hadFiles ? ['The files in this window are not saved anywhere now. Download a copy before you close it if you want to keep them.'] : []),
      'While the assignment is open, opening it again from your course page or the link your instructor gave you starts a new, empty attempt.',
    ], hadFiles ? [{ label: 'Download a copy of your files', primary: true, run: downloadFiles }] : [])
    // Nothing a boot or a submit still under way does may replace this screen.
    cover.pin()
    announce('This attempt was deleted. Nothing more is saved.', true)
    void runs?.stopAndWait()
    const r = recorder
    recorder = null
    storeCleared = true
    r?.dispose()
    await r?.whenStored().catch(() => undefined)
    const local = store ?? await openAttemptStore(attemptId).catch(() => null)
    await local?.clear().catch(() => undefined)
    tab?.dispose()
  }

  /** The open workspace's heartbeat (POST /attempts/:id/open): keeps the attempt from being deleted
   *  while it is open, and learns within a minute if it was deleted anyway. Stops with the attempt. */
  const HEARTBEAT_MS = 60_000
  const startHeartbeat = () => {
    if (heartbeatTimer || !api) return
    heartbeatTimer = setInterval(() => {
      if (deleted || submitted || takenOver || !recorder || recorder.stopped) {
        if (heartbeatTimer) clearInterval(heartbeatTimer)
        heartbeatTimer = null
        return
      }
      void api.open(writer).then((r) => { if (r.status === 410 && r.body?.code === 'deleted') void showDeleted() }, () => undefined)
    }, HEARTBEAT_MS)
  }

  const downloadFiles = () => {
    const files = adapter?.files ?? info?.files ?? {}
    const text = Object.entries(files).map(([p, t]) => `===== ${p} =====\n${t}${t.endsWith('\n') ? '' : '\n'}`).join('\n')
    const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/plain' })), download: 'my-files.txt' })
    document.body.append(a)
    a.click()
    a.remove()
  }

  const showFinal = (state: string, reason: string | null) => {
    closeAnyDialog()
    toast.hide()
    void runs?.stopAndWait()
    const unsent = recorder?.unsent ?? 0
    if (state === 'deleted') return void showDeleted()
    if (state === 'sealed') return showSubmitted(true)
    if (state === 'superseded') {
      cover.show('This attempt is open in another window', [
        'Only one window can work on an attempt at a time, so this one has stopped.',
        unsent ? `${unsent} recent change${unsent === 1 ? ' was' : 's were'} made here after that and could not be saved.` : 'Everything you did here is saved.',
      ], [
        ...(unsent ? [{ label: 'Download a copy of your files', run: downloadFiles }] : []),
        { label: 'Use this window instead', primary: true, run: () => void leave(null) },
      ])
      return
    }
    if (state === 'closed') {
      const token = info?.assignment.token ?? null
      cover.show('Time is up', [
        'This attempt can no longer be changed. What reached the server will be submitted automatically.',
        unsent ? `${unsent} change${unsent === 1 ? '' : 's'} made at the very end could not be saved.` : '',
        token ? SHARED_COMPUTER : '',
      ].filter(Boolean), [
        ...(unsent ? [{ label: 'Download a copy of your files', run: downloadFiles }] : []),
        ...(token ? [{ label: 'Sign out of this browser', run: () => void signOut(token) }] : []),
      ])
      return
    }
    // broken
    const cause = refusalCause(reason)
    cover.show('Saving stopped', [
      reason === 'not found'
        ? 'The server no longer recognises this browser as the owner of this attempt. Someone may have started as another person in this browser.'
        : cause === 'size'
          ? `Your files together became larger than the workspace can hold (${(LIMITS.workspaceBytes / 1e6).toLocaleString('en-US')} MB in all), so the server did not accept that change or anything after it.`
          : cause === 'name'
            ? `A file was given a name the workspace cannot keep. Names may use letters, digits, spaces, "_", "." and "-", start with a letter, digit or "_", and sit at most ${LIMITS.pathSegments} folders deep. The server did not accept that change or anything after it.`
            : reason && /\.$/.test(reason) ? `The server did not accept your latest changes: ${reason}` : 'The server did not accept your latest changes.',
      cause
        ? 'Download a copy of your files first, then reload: the workspace opens on your last saved work. Then make the change again in a way that fits, for example a smaller file or a plainer name.'
        : 'Reload to continue from your last saved work. Changes since then may be lost, so download a copy first if you need it.',
    ], [{ label: 'Download a copy of your files', run: downloadFiles }, { label: 'Reload', primary: true, run: () => void leave(null) }])
  }

  /**
   * Why the server refused a batch, when it is one of the two limits a student
   * can run into: all files together too large, or a new file name the code
   * runner would refuse. The server's reply is short ('bad file'), so the
   * cause is read from the files this page holds as well.
   */
  function refusalCause(reason: string | null): 'size' | 'name' | null {
    const files = adapter?.files
    if (reason && /workspace too large|too large in total/.test(reason)) return 'size'
    if (files && workspaceBytes(files) > LIMITS.workspaceBytes) return 'size'
    if (reason && /^bad (file|rename)$/.test(reason)) return 'name'
    if (files && Object.keys(files).some((p) => !validPath(p) && !(p in claimedFiles))) return 'name'
    return null
  }

  // ── save state in the bar ──
  let unsavedShown = ''
  const renderSave = () => {
    const r = recorder
    if (!r || submitted || takenOver) return
    // Work that has not reached the server for a while: said plainly, with what to do.
    const warn = r.stopped ? null : unsavedNotice(r.unsavedSince, r.lastFailure, Date.now(), store?.durable !== false && !storeFailed)
    if (warn && warn !== unsavedShown) notices.show('unsaved', warn, { tone: 'warn', action: { label: 'Download a copy', run: downloadFiles } })
    else if (!warn && unsavedShown) notices.hide('unsaved')
    unsavedShown = warn ?? ''
    const durable = store?.durable !== false && !storeFailed
    let v: SaveView
    if (r.stopped) v = { tone: 'stop', text: 'Not saving', title: 'This window no longer records changes.' }
    else if (r.state === 'offline') v = durable
      ? { tone: 'warn', text: 'Offline · kept on this computer', title: 'Your changes are kept in this browser and will be sent when the connection is back.' }
      : { tone: 'warn', text: 'Offline · keep this tab open', title: 'This browser is not keeping a backup copy. Keep this tab open until it says Saved.' }
    else if (r.state === 'signed-out') v = { tone: 'warn', text: 'Signed out · not saving', title: 'Keep this tab open: it keeps your changes until you are signed in again.' }
    else if (r.unsent === 0 && r.unsentRuns === 0) {
      v = { tone: 'ok', text: 'Saved', title: lastSavedAt ? `Saved at ${clockText(lastSavedAt)}` : 'Saved' }
      lastStable = v
    } else if (Date.now() - unsentSince > 1500) v = { tone: 'busy', text: 'Saving…', title: 'Your latest changes are on the way to the server.' }
    else v = lastStable
    bar.setSave(v)
  }

  /** The server answered that it did not keep some runs' output (this attempt's output budget is spent). */
  let runsNotKeptShown = false
  let runsRefusedShown = false
  const onRunsNotKept = (reasons: string[]) => {
    // 'limit': the attempt's output budget is spent. Anything else: the server could not take that output.
    if (reasons.some((x) => x === 'limit') && !runsNotKeptShown) {
      runsNotKeptShown = true
      notices.show('runs-not-kept', 'Your work is still being saved, but the output of your latest runs is no longer kept: this attempt has reached the storage limit for program output. Your record still shows that each run happened and how it ended.', { tone: 'info', dismissible: true })
    }
    if (reasons.some((x) => x !== 'limit') && !runsRefusedShown) {
      runsRefusedShown = true
      notices.show('runs-refused', 'Your work is still being saved, but the server could not store the output of a run. Your record still shows that the run happened and how it ended.', { tone: 'info', dismissible: true })
    }
  }

  let lastState = 'recording'
  const onStoreError = () => {
    if (storeFailed) return
    storeFailed = true
    notices.show('durable', 'This browser stopped keeping a backup copy of your work (its storage is full or blocked). Work still reaches the server while you are online; if the connection drops, keep this tab open until it says Saved.', { tone: 'warn', dismissible: true })
    renderSave()
  }

  const onRecorder = (r: Recorder) => {
    if (r.unsent === 0 && r.unsentRuns === 0) { unsentSince = 0; lastSavedAt = Date.now() }
    else if (!unsentSince) unsentSince = Date.now()
    renderSave()
    if (r.state === lastState) return
    const was = lastState
    lastState = r.state
    if (r.state === 'offline') {
      notices.show('net', store?.durable === false || storeFailed
        ? 'Can’t reach the server. This browser is not keeping a backup copy, so keep this tab open until it says Saved.'
        : 'Can’t reach the server. Keep working: your changes are kept on this computer and sent when the connection is back.', { tone: 'warn' })
      announce('Offline. Your changes are kept and will be sent when the connection is back.')
    } else if (r.state === 'signed-out') {
      notices.show('net', 'You are signed out, so changes are not reaching the server. Keep this tab open: it keeps your changes. If you came from your course page, open the assignment there again in another tab; otherwise ask your instructor.', { tone: 'warn', action: { label: 'Download a copy', run: downloadFiles } })
      announce('Signed out. Changes are kept in this tab until you sign in again.', true)
    } else if (r.state === 'recording') {
      notices.hide('net')
      if (was === 'offline' || was === 'signed-out') announce('Back online. Saving.')
    } else if (!submitting && !submitted) {
      notices.hide('net')
      showFinal(r.state, r.reason)
    }
  }

  // ── another tab took over ──
  const tab = api ? takeAttemptTab(attemptId, () => void onTakenOver()) : null
  async function onTakenOver(): Promise<void> {
    if (takenOver || submitted) return
    takenOver = true
    closeAnyDialog()
    toast.hide()
    cover.show('This attempt is open in another tab', [
      'Only one tab can work on an attempt at a time. Continue in the other tab, or come back to this one.',
    ], [{ label: 'Use this tab instead', primary: true, run: () => void leave(null) }])
    // A boot still under way in this tab must not replace this screen.
    cover.pin()
    bar.setSave({ tone: 'stop', text: 'Open in another tab', title: '' })
    bar.setTime(null)
    bar.setWorking(false)
    await runs?.stopAndWait()
    bar.setRun({ kind: 'idle', text: '' }, false)
    if (recorder) {
      const r = recorder
      await Promise.race([r.flush(), sleep(6000)])
      r.dispose()
      await Promise.race([r.whenStored(), sleep(2000)])
      // Nothing more from this tab may reach the shared store: the newer tab owns it now.
      recorder = null
    }
    tab?.released()
  }

  // ── boot: load, deliver, claim ──
  async function retrying<T>(what: () => Promise<Reply<T>>, label: string): Promise<Reply<T>> {
    for (let attempt = 0; ; attempt++) {
      try {
        const sentAt = Date.now()
        const r = await what()
        const body = r.body as { serverNow?: number } | null
        if (typeof body?.serverNow === 'number') offset = serverOffset(body.serverNow, sentAt, Date.now())
        if (r.status < 500 && r.status !== 429) {
          if (attempt > 0) cover.hide(false)
          return r
        }
      } catch { /* network: try again */ }
      if (takenOver) throw new Error('taken over')
      const wait = [1, 2, 4, 8, 15][Math.min(attempt, 4)]
      cover.show('Can’t reach the server', [`${label} Trying again in ${wait} s.`, 'Check the Wi-Fi connection. Nothing you did is lost.'],
        [{ label: 'Try now', primary: true, run: () => { skip?.() } }])
      let skip: (() => void) | null = null
      await Promise.race([sleep(wait * 1000), new Promise<void>((r) => { skip = r })])
    }
  }

  // ── the workbench ──
  async function openWorkspace(files: FileMap, lastSeq: number): Promise<void> {
    const a = info as AttemptInfo
    const st = store as AttemptStore
    const sid = Math.random().toString(36).slice(2, 8)
    adapter = new CaptureAdapter(files, sid)
    claimedFiles = { ...files }
    hadEarlierEvents = lastSeq > 0
    recorder = new Recorder({ writer, lastSeq, transport: (api as NonNullable<typeof api>).transport(() => hiding, onRunsNotKept), store: st, onChange: onRecorder, onStoreError })
    // A code editor, a file list and a terminal do not fit a phone: said plainly rather than left to be found out.
    if (matchMedia('(max-width: 640px)').matches) {
      const small = 'This workspace needs a laptop or desktop screen. On a phone, parts of it do not fit. What you do here is still saved and recorded.'
      notices.show('small-screen', small, { tone: 'warn', dismissible: true })
      announce(small)
    }
    if (!st.durable) {
      notices.show('durable', 'This browser is not keeping a backup copy of your work (a private window, or storage is turned off). Work is saved to the server while you are online; if the connection drops, keep this tab open until it says Saved.', { tone: 'warn', dismissible: true })
    }

    // Nothing the student does may reach a file before capture is listening.
    const insideWorkbench = (e: Event) => e.target instanceof Node && frame.workbench.contains(e.target)
    const refuse = (e: Event) => { if (insideWorkbench(e)) { e.preventDefault(); e.stopImmediatePropagation() } }
    const BLOCKED = ['keydown', 'beforeinput', 'paste', 'drop', 'dragover', 'pointerdown', 'mousedown'] as const
    for (const t of BLOCKED) window.addEventListener(t, refuse, true)
    installEditContextProbe()

    const fs = createWorkspace(files, '/workspace')
    fsRef = fs
    const theme: ThemeKind = html.dataset.ideTheme === 'dark' ? 'dark' : 'light'
    const workbench = await bootWorkbench(fs, { container: frame.workbench, theme })
    workbenchStarted = true
    await startCapture({ fs, onEvent: onCapture })

    const terminalReady = await registerRuntime(fs.root, () => { if (canWork()) void runs?.run() })
    // The bar's actions in the command palette (F1), for students who work from the keyboard:
    // focus rarely leaves the workbench, and Tab in the editor indents.
    await terminalReady.setAssignmentActions({
      runTests: () => { if (canWork()) void runs?.runTests() },
      stop: () => runs?.stop(),
      submit: () => openSubmit(),
      instructions: () => openInstructions(),
      pastes: () => void openPastes(),
    })
    runner = createCodeRunner({ baseUrl: '/code-runner/' })
    const textFiles = await getService(ITextFileService)
    runs = new Runs({
      runner,
      terminal: terminalReady.terminal(),
      language: a.config.language,
      entry: a.config.entry,
      runSeconds: a.config.settings.runSeconds ?? 10,
      tests: a.config.tests,
      files: () => (adapter as CaptureAdapter).files,
      record: (e) => (canWork() || submitting || timeUpStarted || takenOver ? recordRun(e) : 0),
      attachRun: (r) => recorder?.attachRun(r),
      applyFiles: (plan) => applyProgramFiles(plan),
      unsaved: (p) => textFiles.isDirty(fs.uri(p)),
      onState: (s: RunState) => bar.setRun(s, canWork()),
      canRunPrograms: opts.canRunPrograms,
      onRunnerProblem: (text) => {
        if (!text) return notices.hide('runner')
        // Shown, and said: a screen reader otherwise hears only "Did not run" from the status.
        notices.show('runner', text, { tone: 'warn', dismissible: true })
        announce(text, true)
      },
      inputOrigin: (text) => {
        // A paste the terminal just took, else text that arrived whole with no paste seen.
        // The terminal may ask before pasting several lines, so the text can arrive well after the paste.
        const sig = terminalPaste && Date.now() - terminalPaste.at < 120_000 ? terminalPaste : null
        terminalPaste = null
        const t = lf(text).trim()
        const copied = editorCopies.some((c) => c.trim() === t)
        // What the workspace itself saw of where it came from, as it notes for a paste into a file:
        // copied from its own instructions or tests, or printed by the program in the terminal.
        const fact = t && hostCopies.some((c) => Date.now() - c.at < 30 * 60_000 && lf(c.text).trim() === t) ? 'instructions' as const
          : t.replace(/\s/g, '').length >= 6 && runs?.printed.includes(t) ? 'in-output' as const : undefined
        const how = sig?.via === 'paste' ? { origin: sig.origin, via: 'paste' as const } : { origin: copied ? 'internal' as const : 'external' as const, via: sig ? 'command' as const : 'at-once' as const }
        return { ...how, ...(fact ? { fact } : {}) }
      },
    })
    bar.setRunEntry(a.config.entry, a.config.tests.length > 0, a.config.tests.length)

    const open = Object.prototype.hasOwnProperty.call(files, a.config.entry) ? a.config.entry : Object.keys(files).sort()[0]
    if (open) await workbench.open(open)
    await followTheme()

    for (const t of BLOCKED) window.removeEventListener(t, refuse, true)
    loading?.remove()
    if (takenOver || deleted) return
    cover.hide()
    frame.workbench.inert = false
    bar.setWorking(true)
    bar.setRun({ kind: 'idle', text: '' }, true)
    renderSave()
    html.dataset.ideReady = 'true'
    setInterval(tick, 1000)
    tick()
    setTimeout(() => runner?.preload(a.config.language), 1500)
    if (lastSeq === 0) openInstructions(true)
    // Pastes from earlier visits, so they can get a note and the Submit dialog counts them.
    else void loadEarlierPastes()
  }

  async function followTheme(): Promise<void> {
    try {
      const themes = await getService(IThemeService)
      const apply = () => {
        const t = String(themes.getColorTheme().type)
        html.dataset.ideTheme = t === 'dark' || t === 'hcDark' ? 'dark' : 'light'
      }
      apply()
      themes.onDidColorThemeChange(apply)
    } catch { /* keep the initial theme */ }
  }

  function takeExpected(path: string, text: string): Cause | undefined {
    const exp = expected.get(path)
    const i = exp ? exp.findIndex((x) => x.text === text) : -1
    if (!exp || i === -1) return undefined
    const [hit] = exp.splice(0, i + 1).slice(-1)
    if (!exp.length) expected.delete(path)
    return hit.cause
  }

  /**
   * The events an open document's reload from disk stands for, when it takes a program run's
   * writes (see applyProgramFiles): one edit per write it took, each with that write's label, in
   * place of the one edit the adapter made (runModel.reloadEdits). They take the record's text
   * from `before` to `after` exactly as that one edit does, so the adapter's copy and the server's
   * stay the same. A reload the record cannot match to the writes is labelled unknown.
   */
  function reloadOut(path: string, before: string | undefined, after: string | undefined, out: CaptureOut): CaptureOut {
    const plan = reloads.get(path)
    if (!plan || Date.now() > plan.until) { reloads.delete(path); return out }
    const edits = out.filter((o): o is Unsequenced<EditEvent> => o.type === 'edit' && o.file === path)
    if (!edits.length) return out
    const one = edits[0]
    const steps = edits.length === 1 && before !== undefined && after !== undefined && applyChanges(before, one.changes) === after
      ? reloadEdits(plan.prior, plan.stages, before, after)
      : null
    const { raw, ...rest } = one
    const split = steps?.map((s, i): Unsequenced<EditEvent> => ({ ...rest, ...(i === 0 && raw !== undefined ? { raw } : {}), changes: s.changes, cause: s.cause }))
    if (split && split.every((x) => eventProblem({ ...x, seq: 1 } as CodeEvent) === null)) {
      if (after === plan.stages[plan.stages.length - 1].text) reloads.delete(path)
      return out.flatMap((o) => (o === one ? split : [o]))
    }
    return out.map((o) => (o.type === 'edit' && o.file === path ? { ...o, cause: RELOAD_UNMATCHED } : o))
  }

  function onCapture(e: CaptureEvent): void {
    const ad = adapter
    const r = recorder
    if (!ad || !r) return
    // What a paste into the program terminal was (runs.ts asks when the text reaches the program).
    if (e.type === 'clipboard.copy' && e.path && e.trusted) {
      editorCopies.push(lf(e.text))
      if (editorCopies.length > 50) editorCopies.shift()
    } else if (e.type === 'clipboard.paste' && e.target === 'terminal') {
      terminalPaste = { origin: e.origin === 'internal' || e.origin === 'internal-by-text' ? 'internal' : 'external', via: 'paste', at: Date.now() }
    } else if (e.type === 'command' && /^workbench\.action\.terminal\.paste/.test(e.id)) {
      terminalPaste = { origin: 'external', via: 'command', at: Date.now() }
    }
    const reloading = e.type === 'edit' && e.reason.source === 'reloadFromDisk' && reloads.has(e.path)
    const before = reloading ? (Object.prototype.hasOwnProperty.call(ad.files, e.path) ? ad.files[e.path] : undefined) : undefined
    let out = ad.push(e)
    if (e.type === 'fs.write') {
      // A file written for a program run is the run's doing, not the student's (see applyProgramFiles).
      const cause = takeExpected(e.path, e.text)
      if (cause) out = out.map((o) => ((o.type === 'edit' || o.type === 'file.create') && o.file === e.path ? { ...o, cause } : o))
    } else if (reloading && e.type === 'edit') {
      // An open editor took the program's writes by reloading the file.
      out = reloadOut(e.path, before, Object.prototype.hasOwnProperty.call(ad.files, e.path) ? ad.files[e.path] : undefined, out)
    }
    // While a submit is under way, events that are not work wait (see SubmitHold).
    for (const ev of out) for (const now of hold.pass(ev)) take(r, now)
  }

  /** An event from a program run (runs.ts): recorded as onCapture records, and its seq returned (0 if not recorded). */
  function recordRun(e: Unsequenced): number {
    const r = recorder
    if (!r) return 0
    let seq = 0
    for (const now of hold.pass(e)) {
      if (now === e) seq = r.append(now)
      else take(r, now)
    }
    return seq
  }

  function take(r: Recorder, ev: Unsequenced): void {
    const seq = r.append(ev)
    // Text a program wrote from its pasted input is the program's write: the paste into its input
    // is recorded with the run, and is not one the student is asked about here.
    if (seq && ev.type === 'edit' && ev.cause.kind === 'paste.external') {
      if (isProgramInputPaste(ev.cause)) unlistedPasteText.set(seq, ev.changes.map((c) => c.t).join(''))
      else onPaste(seq, ev)
    }
  }

  /**
   * From the moment a submit has sent everything until the server answers, events that are not
   * work (the window losing focus as the screen changes, say) wait: the submit names the last
   * event, and they would reach the server after the seal as work refused after it. They are
   * recorded if the student goes back to work, and dropped once the attempt is sealed. A file
   * change is never held (see SubmitHold): it is sent, and after a seal the server records it as
   * arriving after the seal (deliverAfterSeal).
   */
  const hold = new SubmitHold<Unsequenced>()
  const holdForSubmit = () => hold.start()
  const releaseHeld = () => {
    const list = hold.release()
    const r = recorder
    if (r) for (const ev of list) take(r, ev)
  }

  async function applyProgramFiles(plan: FilePlan): Promise<void> {
    const fs = fsRef
    if (!fs) return
    const enc = new TextEncoder()
    const opts = (create: boolean) => ({ create, overwrite: true, unlock: false, atomic: false }) as unknown as Parameters<typeof fs.writeFile>[2]
    for (const w of plan.write) {
      try {
        const parts = w.path.split('/').slice(0, -1)
        for (let i = 1; i <= parts.length; i++) {
          const dir = fs.uri(parts.slice(0, i).join('/'))
          try { await fs.stat(dir) } catch { await fs.mkdir(dir) }
        }
        // The program's own writing first, then each stretch of pasted input it wrote out, one write
        // each, so each write's difference carries one label (runModel.stagesForWritten).
        const stages = w.stages ?? [{ text: w.text, cause: { kind: 'system', detail: 'run' } as Cause }]
        expected.set(w.path, [...(w.exists ? [] : [{ text: '', cause: stages[0].cause }]), ...stages])
        reloads.set(w.path, { prior: w.exists ? adapter?.files[w.path] ?? '' : '', stages, until: Date.now() + 10_000 })
        // The workspace creates files empty and fills them through a write, as the explorer does.
        if (!w.exists) await fs.writeFile(fs.uri(w.path), new Uint8Array(), opts(true))
        for (const st of stages) await fs.writeFile(fs.uri(w.path), enc.encode(st.text), opts(false))
      } catch (err) {
        console.warn('program file not written', w.path, err)
      } finally {
        expected.delete(w.path)
      }
    }
  }

  // ── pastes and notes ──
  function pasteCounts() {
    const all = [...pastes.values()]
    bar.setPastes(all.length, all.filter((p) => p.notes.length === 0).length)
  }

  /**
   * What this page itself saw of where pasted text came from, if anything. Capture labels a paste
   * internal only when the copy was made in the editor during this page load; text copied from the
   * instructions, from program output, or from the student's own files before a reload arrives as
   * a paste from outside. The label stays; the record gets the fact, stated as such.
   */
  function pasteFact(text: string, seq: number): WorkspaceFact | null {
    const t = text.trim()
    if (!t) return null
    const recent = hostCopies.filter((c) => Date.now() - c.at < 30 * 60_000)
    if (recent.some((c) => c.text.trim() === t)) {
      return 'instructions'
    }
    // Short text (a name, a number) is found everywhere; saying so would mean nothing.
    if (t.replace(/\s/g, '').length < 6) return null
    // The files already hold this paste. The text is "already in the files" only
    // if it is there more often than this paste and earlier outside pastes can
    // account for: pasting the same outside text twice is two outside pastes.
    // Until the pastes of earlier visits are known, nothing is claimed.
    if (earlierPastesLoaded || !hadEarlierEvents) {
      const count = (hay: string, cap: number) => {
        let n = 0
        for (let i = hay.indexOf(t); i !== -1 && n < cap; i = hay.indexOf(t, i + 1)) n++
        return n
      }
      let fromPastes = 1
      for (const p of pastes.values()) if (p.seq !== seq) fromPastes += count(p.text, 1_000)
      for (const [s, text] of unlistedPasteText) if (s !== seq) fromPastes += count(text, 1_000)
      let occurrences = 0
      for (const content of Object.values(adapter?.files ?? {})) occurrences += count(content, fromPastes + 1 - occurrences)
      if (occurrences > fromPastes) return 'in-files'
    }
    if (runs?.printed.includes(t)) return 'in-output'
    return null
  }

  function onPaste(seq: number, ev: Unsequenced<EditEvent>): void {
    // A later edit of a paste already listed (one Replace box paste used by several replaces) is
    // that paste, as the record's summary counts it: no second item, toast or note.
    const first = ev.pasteId !== undefined ? pasteItemById.get(ev.pasteId) : undefined
    const text = ev.changes.map((c) => c.t).join('')
    if (first !== undefined) {
      pasteItemOf.set(seq, first)
      unlistedPasteText.set(seq, text)
      return
    }
    if (ev.pasteId !== undefined) pasteItemById.set(ev.pasteId, seq)
    const item: PasteItem = { seq, file: ev.file, chars: nonSpaceChars(text), text, ts: ev.ts, notes: [] }
    pastes.set(seq, item)
    const code = pasteFact(text, seq)
    const fact = code ? WORKSPACE_FACTS[code] : null
    if (code && fact && recorder?.append({ type: 'note', ts: Date.now(), by: 'workspace', fact: code, ref: seq, kind: fact.kind, text: fact.text })) {
      item.notes.push({ kind: fact.kind, text: fact.text })
      pasteCounts()
      return
    }
    pasteCounts()
    toast.show(`You pasted ${pastedChars(item.chars)} from outside the workspace into ${item.file}.`,
      (kind, words) => addNote(seq, kind, words), () => {})
    announce('Pasted from outside the workspace. You can add a note about where it came from, here or from the Pastes button.')
  }

  function addNote(seq: number, kind: NoteKind, text: string): void {
    if (!recorder || !canWork()) return
    const ok = recorder.append({ type: 'note', ts: Date.now(), by: 'student', ref: seq, kind, ...(text ? { text: text.slice(0, 2000) } : {}) })
    if (!ok) return
    pastes.get(seq)?.notes.push({ kind, ...(text ? { text } : {}) })
    pasteCounts()
    announce('Note saved.')
  }

  async function loadEarlierPastes(): Promise<void> {
    if (earlierPastesLoaded || !api) return
    try {
      const r = await api.record()
      if (r.status !== 200 || !r.body) return
      const events = r.body.events as unknown as CodeEvent[]
      for (const e of events) {
        // Outside pastes into the files, one item per paste; text a program wrote from its input
        // is the program's write (see onCapture).
        if (e.type === 'edit' && e.cause.kind === 'paste.external' && !pastes.has(e.seq) && !unlistedPasteText.has(e.seq)) {
          const text = e.changes.map((c) => c.t).join('')
          const first = e.pasteId !== undefined ? pasteItemById.get(e.pasteId) : undefined
          if (isProgramInputPaste(e.cause) || first !== undefined) {
            if (first !== undefined) pasteItemOf.set(e.seq, first)
            unlistedPasteText.set(e.seq, text)
            continue
          }
          if (e.pasteId !== undefined) pasteItemById.set(e.pasteId, e.seq)
          pastes.set(e.seq, { seq: e.seq, file: e.file, chars: nonSpaceChars(text), text, ts: e.ts, notes: [] })
        }
      }
      for (const e of events) {
        if (e.type === 'note' && e.ref !== undefined) {
          const p = pastes.get(pasteItemOf.get(e.ref) ?? e.ref)
          if (p && !p.notes.some((n) => n.kind === e.kind && n.text === e.text)) p.notes.push({ kind: e.kind, ...(e.text ? { text: e.text } : {}) })
        }
      }
      earlierPastesLoaded = true
      pasteCounts()
    } catch { /* the list shows what this visit knows */ }
  }

  async function openPastes(): Promise<void> {
    if (!canWork()) return
    closeAnyDialog()
    toast.hide()
    const list = h('ol', { class: 'dt-paste-list' })
    const body = h('div', {}, h('p', { class: 'dt-muted' }, 'Text you pasted from outside the workspace. A note tells your instructor where it came from; you can add one at any time, and an earlier note stays in the record.'), list)
    const render = () => {
      list.replaceChildren()
      const items = [...pastes.values()].sort((x, y) => y.seq - x.seq)
      if (!items.length) list.append(h('li', { class: 'dt-muted' }, 'No pastes from outside yet.'))
      for (const p of items) {
        const notes = h('div', { class: 'dt-paste-notes' },
          ...(p.notes.length
            ? p.notes.map((n) => h('p', {}, h('strong', {}, labelOf(n.kind)), n.text ? ` · ${n.text}` : ''))
            : [h('p', { class: 'dt-muted' }, 'No note yet.')]))
        const add = h('button', { type: 'button', class: 'dt-btn' }, p.notes.length ? 'Add another note' : 'Add a note')
        const li = h('li', { class: 'dt-paste' },
          h('p', { class: 'dt-paste-meta' }, `${p.file} · ${clockText(p.ts)} · ${pastedChars(p.chars)}`),
          h('pre', { class: 'dt-paste-text' }, p.text.length > 400 ? `${p.text.slice(0, 400)}…` : p.text),
          notes, add)
        add.addEventListener('click', () => {
          const form = noteForm({ idPrefix: `dt-p${p.seq}`, onSave: (k, t) => { addNote(p.seq, k, t); render() }, onLater: () => render(), laterLabel: 'Cancel' })
          add.replaceWith(form)
          form.querySelector<HTMLElement>('[role=radio]')?.focus()
        })
        list.append(li)
      }
    }
    render()
    closeDialog = openDialog(frame.stage, { title: 'Pastes from outside', body: [body], wide: true, onClose: () => { closeDialog = null } })
    await loadEarlierPastes()
    render()
  }

  // ── instructions ──
  function openInstructions(first = false): void {
    const a = info
    if (!a) return
    closeAnyDialog()
    const tests = a.config.tests
    const body: Node[] = [
      a.assignment.instructions
        ? h('div', { class: 'dt-instructions' }, a.assignment.instructions)
        : h('p', { class: 'dt-muted' }, 'Your instructor did not add instructions.'),
      h('h3', {}, 'Running your code'),
      h('p', {}, `Run starts ${a.config.entry}. A run can take up to ${a.config.settings.runSeconds ?? 10} seconds, not counting time spent waiting for you to type input. Your program runs in this browser, separate from this page.`),
    ]
    if (tests.length) {
      body.push(h('h3', {}, 'Tests you can run'),
        h('p', {}, `Run tests runs ${a.config.entry} once for each test below, gives it the input, and compares what it prints with the expected output. Spaces at the ends of lines are ignored.`),
        h('ul', { class: 'dt-tests' }, ...tests.map((t) => h('li', {},
          h('p', { class: 'dt-test-name' }, t.name),
          h('div', { class: 'dt-test-io' },
            h('div', {}, h('span', { class: 'dt-label' }, 'Input'), h('pre', {}, t.stdin || '(none)')),
            h('div', {}, h('span', { class: 'dt-label' }, 'Expected output'), h('pre', {}, t.expected || '(nothing)')))))))
    }
    body.push(h('h3', {}, 'Using the keyboard'),
      h('p', {}, 'F5 runs your program. Every button in the bar above is also in the command palette: press F1 and type, for example, Submit. In the editor, Tab indents; press Ctrl+M (Ctrl+Shift+M on a Mac) to make Tab move between parts of the page instead, and again to go back.'))
    body.push(h('h3', {}, 'What is recorded'),
      h('p', {}, 'Every change to your files and how it got there: typed, pasted, or added by the editor. When you run your code: what you type or paste into your program and what it prints. Also when this window is in front, changes to editor settings, and the name and version of this browser. You can see the same record: a link to it appears when you submit.'))
    const start = h('button', { type: 'button', class: 'dt-btn dt-primary' }, first ? 'Start' : 'Close')
    closeDialog = openDialog(frame.stage, {
      title: a.assignment.title, body, wide: true, footer: [start], initial: start,
      onClose: () => {
        closeDialog = null
        if (first) void getService(ICommandService).then((c) => c.executeCommand('workbench.action.focusActiveEditorGroup')).catch(() => {})
      },
    })
    start.addEventListener('click', () => closeAnyDialog())
  }

  // ── submit ──
  function openSubmit(): void {
    if (!canWork() || !info) return
    closeAnyDialog()
    toast.hide()
    const needsReflection = info.config.settings.reflection === true
    const unnoted = [...pastes.values()].filter((p) => p.notes.length === 0).length
    const error = h('p', { class: 'dt-error', role: 'alert' })
    const submit = h('button', { type: 'button', class: 'dt-btn dt-primary' }, 'Submit')
    const body: Node[] = [h('p', {}, 'After you submit, your files can no longer be changed.')]
    if (unnoted) {
      body.push(h('p', { class: 'dt-callout' },
        `${unnoted === 1 ? 'One paste' : `${unnoted} pastes`} from outside the workspace ${unnoted === 1 ? 'has' : 'have'} no note yet. Notes are optional. `,
        h('button', { type: 'button', class: 'dt-link', onclick: () => void openPastes() }, 'Add notes')))
    }
    let area: HTMLTextAreaElement | null = null
    if (needsReflection) {
      area = h('textarea', { id: 'dt-reflection', class: 'dt-input dt-textarea', rows: '5', maxlength: '4000' })
      area.value = reflectionDraft
      area.addEventListener('input', () => {
        reflectionDraft = area!.value
        submit.disabled = !reflectionDraft.trim()
      })
      submit.disabled = !reflectionDraft.trim()
      body.push(
        h('label', { class: 'dt-label', for: 'dt-reflection' }, 'Reflection'),
        h('p', { class: 'dt-muted', id: 'dt-reflection-help' }, 'Your instructor asks for a few sentences: how you worked on this, what was hard, and anything they should know.'),
        area)
      area.setAttribute('aria-describedby', 'dt-reflection-help')
    }
    body.push(error)
    const cancel = h('button', { type: 'button', class: 'dt-btn' }, 'Keep working')
    closeDialog = openDialog(frame.stage, { title: 'Submit your work?', body, footer: [cancel, submit], initial: area ?? submit, onClose: () => { closeDialog = null } })
    cancel.addEventListener('click', () => closeAnyDialog())
    submit.addEventListener('click', () => {
      closeAnyDialog()
      void doSubmit(false)
    })
  }

  /**
   * Sends everything, then seals the attempt (submitFlow.ts). With `auto` (time is up) it keeps
   * trying until it can. One at a time: when time runs out during the student's own submit, that
   * submit's answer decides (timeUp does not start another).
   */
  async function doSubmit(auto: boolean): Promise<void> {
    const r = recorder
    if (!r || !api || submitting || submitted) return
    submitting = true
    toast.hide()
    bar.setWorking(false)
    cover.show(auto ? 'Time is up' : 'Submitting', [auto ? 'Saving and submitting your work.' : 'Sending your last changes.'], [], { busy: true })
    await runs?.stopAndWait()
    holdForSubmit()
    const end = await runSubmit(auto, {
      flush: () => r.flush(),
      stopped: () => r.stopped,
      send: (asAuto) => api.submit(writer, r.lastSeq, reflectionDraft.trim(), asAuto).catch(() => null),
      timeIsUp: () => timeUpStarted,
      becameAuto: () => {
        cover.show('Time is up', ['Saving and submitting your work.'], [], { busy: true })
        announce('Time is up. Your work is being submitted.', true)
      },
      retryLater: async (why, attempt) => {
        cover.show('Time is up', [why, 'Your work is kept on this computer and will be submitted as soon as the connection is back. Keep this tab open.'], [], { busy: true })
        await sleep(Math.min(15_000, 2_000 * (attempt + 1)))
      },
    })
    switch (end.kind) {
      case 'stopped':
        submitting = false
        return showFinal(r.state, r.reason)
      case 'not-due': {
        // The server's clock says time is not up: this computer's clock was ahead. Back to work.
        if (typeof end.serverNow === 'number') offset = end.serverNow - Date.now()
        if (end.endsAt !== undefined) ends = end.endsAt ? new Date(end.endsAt).getTime() : null
        submitting = false
        timeUpStarted = false
        releaseHeld()
        cover.hide()
        bar.setWorking(true)
        bar.setRun(runs?.state ?? { kind: 'idle', text: '' }, true)
        announce('Time is not up yet. Keep working.', true)
        return
      }
      case 'sealed': {
        if (sentReflection(end, !!info?.config.settings.reflection, reflectionDraft)) reflectionSent = true
        submitted = true
        submitting = false
        hold.drop()
        // A file change made after the submit was sent (an open editor reloading a program's
        // write) is not in it: it goes to the server now, which records it as arriving after the
        // seal. Kept on this computer if the server cannot be reached; a later visit sends it.
        const after = r.unsentFileChanges
        const answered = await deliverAfterSeal(r)
        // Deleted by staff in the moments after the seal: said so, rather than the Submitted screen.
        if (r.state === 'deleted') return void showDeleted()
        r.dispose()
        await r.whenStored()
        recorder = null
        if (answered) await store?.clear().catch(() => undefined)
        tab?.dispose()
        // Worded by the seal that stands: an earlier submit of the student's own, or an automatic
        // one (this request's, or one whose answer was lost and whose retry was answered `already`).
        return showSubmitted(false, after, end.sealedAuto)
      }
      case 'sealed-before':
        submitted = true
        hold.drop()
        await deliverAfterSeal(r)
        if (r.state === 'deleted') return void showDeleted()
        r.dispose()
        return showSubmitted(true)
      case 'superseded':
        submitting = false
        return showFinal('superseded', null)
      case 'signed-out':
        submitting = false
        return showSignedOut()
      case 'deleted':
        submitting = false
        return void showDeleted()
      case 'closed': {
        submitting = false
        r.dispose()
        recorder = null
        const token = info?.assignment.token ?? null
        cover.show('Time is up', ['Your work is saved. It will be submitted automatically.', token ? SHARED_COMPUTER : 'You can close this tab.'],
          token ? [{ label: 'Sign out of this browser', run: () => void signOut(token) }] : [])
        bar.setSave({ tone: 'ok', text: 'Saved', title: '' })
        return
      }
      case 'not-submitted':
        // Before the time limit. What waits in the hold stays there until the student goes back
        // to work: recorded now, it would leave the copy that may still wait at the server
        // behind the record (`unsent`), when it could still seal on time.
        submitting = false
        cover.show('Not submitted yet', [end.why, 'Your work is kept on this computer. Try again when the connection is back.'], [
          { label: 'Keep working', run: () => { releaseHeld(); cover.hide(); bar.setWorking(true); bar.setRun(runs?.state ?? { kind: 'idle', text: '' }, true) } },
          { label: 'Try again', primary: true, run: () => void doSubmit(false) },
        ])
    }
  }

  // ── time ──
  /** Asks the server for its time and the attempt's end again (the laptop clock may have jumped,
   *  the lid may have been closed, or the instructor may have moved the closing time). */
  async function resync(): Promise<boolean> {
    if (!api || deleted) return false
    try {
      const sentAt = Date.now()
      const r = await api.info()
      if (r.status === 410 && r.body?.code === 'deleted') { void showDeleted(); return false }
      if (r.status !== 200 || !r.body) return false
      offset = serverOffset(r.body.serverNow, sentAt, Date.now())
      ends = endTime(r.body.attempt.deadlineAt, r.body.assignment.lockAt)
      return true
    } catch {
      return false
    }
  }

  function tick(): void {
    if (deleted) return
    // The wall clock moved differently from the page's own clock: it was changed, or the computer slept.
    const wall = Date.now()
    const perf = performance.now()
    const drift = Math.abs((wall - lastWall) - (perf - lastPerf))
    lastWall = wall
    lastPerf = perf
    if ((drift > 2_000 || ++ticks % 180 === 0) && !submitted && !takenOver) void resync()
    if (ends === null || submitted || takenOver) { bar.setTime(null); renderSave(); return }
    const left = ends - now()
    bar.setTime(timeLeft(left))
    const say = announcement(previousLeft, left)
    if (say) announce(say, left <= 60_000)
    previousLeft = left
    renderSave()
    // In the last seconds, send what there is every second, so the work done up to the limit is
    // already at the server when the limit comes (the recorder otherwise waits for a pause in typing).
    if (left <= 10_000 && left > 0 && canWork()) void recorder?.flush()
    if (left <= 0 && !timeUpStarted && !takenOver) void timeUp()
  }

  async function timeUp(): Promise<void> {
    if (timeUpStarted || submitted || deleted) return
    timeUpStarted = true
    // The student's own submit is still waiting for its answer: no second submit beside it. Its
    // answer decides (doSubmit, submitFlow.ts): sealed, done; refused or not answered, it goes on
    // as the automatic submit. timeUpStarted stays set, so this is not started again meanwhile.
    if (submitting) {
      frame.workbench.inert = true
      bar.setWorking(false)
      closeAnyDialog()
      return
    }
    // Stop taking work at the limit itself, then send what was done before it, and only then ask
    // the server: typing while that question is on its way would reach the server after the limit.
    const wasInert = frame.workbench.inert
    frame.workbench.inert = true
    bar.setWorking(false)
    const flushed = recorder?.flush().catch(() => false)
    // Check with the server before ending anything: only its clock counts. (Offline, go ahead: the
    // server refuses an automatic submit that is early, and it is retried until it can reach it.)
    if ((await resync()) && (ends === null || now() < ends - 1_000)) {
      timeUpStarted = false
      frame.workbench.inert = wasInert
      if (!wasInert) bar.setWorking(true)
      return
    }
    await flushed
    closeAnyDialog()
    // The student pressed Submit while the server was being asked: that submit decides (see above).
    if (submitting || submitted) return
    announce('Time is up. Your work is being submitted.', true)
    await doSubmit(true)
  }

  // Copies made on this page from the assignment's own text: its instructions and the visible
  // tests in the instructions dialog (.dt-instructions, .dt-tests). A copy from anywhere else on
  // the page (the workspace's help text, the list of the student's own pastes, another dialog) is
  // not one: the record's note would say "copied from the assignment instructions" of it.
  document.addEventListener('copy', (e) => {
    const sel = getSelection()
    const regionOf = (node: Node | null | undefined) => (node instanceof Element ? node : node?.parentElement)?.closest('.dt-instructions, .dt-tests') ?? null
    const from = regionOf(sel?.anchorNode ?? (e.target as Node | null))
    if (!from) return
    const text = sel?.toString() ?? ''
    if (!text.trim()) return
    // Both ends in the same one: a selection that runs on into other text is not all from there.
    // A triple-click on its last line ends at the start of what follows (the next heading), so a
    // selection whose text is all in it counts too.
    if (sel?.focusNode && regionOf(sel.focusNode) !== from && !(from.textContent ?? '').includes(text.trim())) return
    hostCopies.push({ text, at: Date.now() })
    if (hostCopies.length > 20) hostCopies.shift()
  })

  // ── leaving ──
  addEventListener('beforeunload', (e) => {
    if (recorder && !submitted && (recorder.unsent > 0 || recorder.unsentRuns > 0 || submitting)) {
      e.preventDefault()
      e.returnValue = ''
    }
  })
  // Changes whose writes to this computer's store have not finished may be lost with the page
  // (a reload or close drops them): they are kept synchronously as well (recorderStore spill).
  // Not from a window another one took over from (its writer is no longer the attempt's).
  let spillFailed = false
  const spill = () => {
    if (!recorder || !store || !writer || storeCleared || recorder.state === 'superseded') return
    if (store.spill(writer, recorder.notStored) || spillFailed) return
    // Could not be kept (storage full or blocked): said now, for when the student comes back to this
    // tab, and noted for the next visit if even the note fits (recorderStore unkept).
    spillFailed = true
    notices.show('spill', 'This browser could not keep a copy of your latest changes when this page was hidden (its storage is full or blocked). They are kept only while this tab stays open: keep it open until it says Saved.', { tone: 'warn', dismissible: true })
  }
  addEventListener('pagehide', () => {
    hiding = true
    spill()
    void recorder?.flush()
  })
  addEventListener('pageshow', () => { hiding = false })
  document.addEventListener('visibilitychange', () => {
    hiding = document.visibilityState === 'hidden'
    if (hiding) {
      spill()
      void recorder?.flush()
    }
  })

  async function boot(): Promise<void> {
    if (!api) {
      cover.show('This link is incomplete', ['Open the assignment again from your course page or the link your instructor gave you.'])
      return
    }

    try {
      const got = await retrying(() => api.info(), 'Your assignment could not be loaded.')
      if (got.status === 410 && got.body?.code === 'deleted') return void showDeleted()
      if (got.status === 401) return showSignedOut()
      if (got.status !== 200 || !got.body) {
        cover.show('This workspace is not available', [
          got.status === 404
            ? 'This link does not match an attempt of yours. If someone else used this computer, open the assignment link again and enter your own name.'
            : (got.body?.error ?? `The server answered ${got.status}.`),
        ])
        return
      }
      info = got.body
      ends = endTime(info.attempt.deadlineAt, info.assignment.lockAt)
      bar.setHeading(info.assignment.title, `${LANGUAGE_NAME[info.config.language] ?? info.config.language} · ${info.studentName}`)
      if (info.attempt.submittedAt) {
        submitted = true
        tab?.dispose()
        return showSubmitted(true)
      }

      // Another tab of this browser gets the chance to hand over first.
      cover.show('Opening your files', [], [], { busy: true })
      await tab?.ready
      if (takenOver) return
      store = await openAttemptStore(attemptId)
      const first = await store.load()
      if (first.events.length) cover.show('Sending work saved on this computer', ['Your last visit left changes that had not reached the server yet.'], [], { busy: true })
      // Writes the last page load finished only after the load above are looked for and sent too, before the claim (drainAll).
      const drainedAll = await drainAll({
        first,
        serverLastSeq: info.attempt.lastSeq,
        transport: api.transport(() => hiding),
        store,
        onWaiting: (state) => {
          if (state === 'offline') cover.show('Can’t reach the server', ['Changes from your last visit are safe on this computer and will be sent when the connection is back. Keep this tab open.'], [], { busy: true })
          else if (state === 'signed-out') showSignedOut()
        },
        stop: () => takenOver,
      })
      if (drainedAll.stopped) return
      const final = drainedAll.last
      if (final.outcome === 'deleted') return void showDeleted()
      if (final.outcome === 'sealed') { submitted = true; return showSubmitted(true) }
      if (final.outcome === 'closed') {
        cover.show('Time is up', [
          `${final.count} change${final.count === 1 ? '' : 's'} from your last visit reached the server after the time for this attempt was over, so ${final.count === 1 ? 'it was' : 'they were'} not added.`,
          'What reached the server in time will be submitted automatically.',
        ])
        return
      }
      const { lost, lostIn } = drainedAll
      if (lost && lostIn) {
        const drained = lostIn
        const why = drained.outcome === 'discarded' && drained.why === 'elsewhere'
          ? 'this attempt was continued in another window since then'
          : drained.outcome === 'discarded' && drained.why === 'refused'
            ? refusalCause(drained.reason) === 'size'
              ? `they would have made your files larger than the workspace can hold (${(LIMITS.workspaceBytes / 1e6).toLocaleString('en-US')} MB in all)`
              : /^bad (file|rename)$/.test(drained.reason ?? '')
                ? 'they gave a file a name the workspace cannot keep'
                : 'the server did not accept them'
            : 'some of the changes saved on this computer were missing, so the ones after them could not be applied'
        notices.show('discarded', `${lost} change${lost === 1 ? '' : 's'} from an earlier visit could not be added, because ${why}. The files below are your latest saved work.`, { tone: 'warn', dismissible: true })
      }

      const claimed = await retrying(() => api.claim(first.writer), 'Your assignment could not be opened.')
      if (takenOver) return
      if (claimed.status === 410 && claimed.body?.code === 'deleted') return void showDeleted()
      if (claimed.status === 401) return showSignedOut()
      if (claimed.status === 409 && claimed.body?.code === 'sealed') { submitted = true; return showSubmitted(true) }
      if (claimed.status !== 200 || !claimed.body) {
        cover.show('This workspace is not available', [claimed.body?.error ?? `The server answered ${claimed.status}.`])
        return
      }
      const claim: ClaimReply = claimed.body
      writer = claim.writer
      // Everything the store held that could continue the record was delivered above (or
      // dropped, and the student told). A row still there now is a write the last page load
      // finished only after the last look: it belongs to the old writer and must not be sent
      // later as if it followed this claim. So all of them go, and the student is told of any
      // the server does not have.
      const late = await dropLeftovers(store, claim.lastSeq)
      if (late) {
        notices.show('late-stored', `${late} change${late === 1 ? '' : 's'} made just before this page was last closed ${late === 1 ? 'was' : 'were'} saved on this computer too late to be sent, so ${late === 1 ? 'it is' : 'they are'} not in your files below. The files below are your latest saved work.`, { tone: 'warn', dismissible: true })
      }
      // The last page could not keep some changes as it closed (recorderStore unkept): said when the server does not have them.
      if (first.unkept !== null) {
        const missing = first.unkept - claim.lastSeq
        if (missing > 0) {
          notices.show('unkept', `Up to ${missing} change${missing === 1 ? '' : 's'} made just before this page was last closed may not have been kept: this browser could not save ${missing === 1 ? 'it' : 'them'} (its storage was full or blocked), and ${missing === 1 ? 'it' : 'they'} had not reached the server. The files below are your latest saved work.`, { tone: 'warn', dismissible: true })
        }
        store.forgetUnkept()
      }
      await store.setWriter(writer).catch(() => undefined)
      startHeartbeat()

      if (ends !== null && now() >= ends) {
        // Opened after the time ran out: nothing more to write, only to hand in.
        recorder = new Recorder({ writer, lastSeq: claim.lastSeq, transport: api.transport(() => hiding), store, onChange: onRecorder })
        adapter = new CaptureAdapter(claim.files, 'x')
        void timeUp()
        return
      }

      await openWorkspace(claim.files, claim.lastSeq)
    } catch (e) {
      if (takenOver) return
      cover.show('The workspace could not start', ['Reload the page to try again. Your saved work is safe. If this keeps happening, try an up-to-date Chrome, Microsoft Edge or Firefox, or tell your instructor.'],
        [{ label: 'Reload', primary: true, run: () => void leave(null) }])
      console.error(e)
    }
  }

  await boot()
  // Every way out of boot() that did not open the workspace shows a screen of its own: the
  // "Opening your files…" placeholder under it would still be read out.
  if (!workbenchStarted) loading?.remove()
}

/** A paste's size as the record page gives it: characters not counting spaces and line breaks. */
function pastedChars(n: number): string {
  if (n === 0) return 'only spaces or line breaks'
  return `${n.toLocaleString('en-US')} character${n === 1 ? '' : 's'} (not counting spaces)`
}

function labelOf(kind: string): string {
  const map: Record<string, string> = {
    'own-earlier': 'My own earlier work', 'course-material': 'Course material', documentation: 'Documentation',
    'ai-tool': 'An AI tool', classmate: 'A classmate', other: 'Other', skipped: 'Chose not to say',
  }
  return map[kind] ?? kind
}

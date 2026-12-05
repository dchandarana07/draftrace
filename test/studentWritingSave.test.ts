/**
 * The writing editor's save line, Submit reasons, gate messages and submit
 * refusals (src/pages/Student.tsx, src/editor/StatusBar.tsx,
 * src/hooks/useAutosave.ts). Before: the save line said "Saved · just now"
 * whenever IndexedDB took the text, offline or with the server down; a
 * disabled Submit always blamed the length; a refused submit was reported as
 * a connection problem and left the editor locked.
 */
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { transformSync } from 'esbuild'
import { describe, expect, it, vi } from 'vitest'
import { quizSaveChip, readServerSync, SENDING_AFTER_MS, STALLED_AFTER_MS, type ServerSync, type SyncTracker } from '../src/hooks/useAutosave'
import { describeSave, StatusBar } from '../src/editor/StatusBar'
import { assignmentGateMessage, submitBlockedReason, submitRefusal } from '../src/pages/Student'
import { drainSubmission } from '../src/lib/submissionDrain'
import { when } from '../src/lib/dateFormat'

const base = { online: true, dead: false, bound: true, hydrated: true }
/** Feed readings one per second; returns the state after each. */
function run(pendings: number[], o: Partial<typeof base> = {}) {
  let tracker: SyncTracker = { lastPending: 0, progressAt: 0 }
  return pendings.map((pending, i) => {
    const r = readServerSync(tracker, { ...base, ...o, now: i * 1000, pending })
    tracker = r.tracker
    return r
  })
}

describe('server sync (what has reached the server)', () => {
  it('steady typing over a healthy connection reads as saving, never as stuck', () => {
    // The backlog refills between 2 s flushes but keeps being acknowledged.
    const pend = Array.from({ length: 60 }, (_, i) => [6, 12, 3, 9][i % 4])
    expect(new Set(run(pend).map((r) => r.sync))).toEqual(new Set(['saving']))
  })
  it('is synced only when nothing is waiting for the server', () => {
    // Item 5 of the final walkthrough: a backlog the server had not yet
    // acknowledged read as 'synced' for up to 5 s, so the line said
    // "Saved · just now" before the last keystrokes reached the server.
    expect(run([0, 1, 1, 0]).map((r) => r.sync)).toEqual(['synced', 'saving', 'saving', 'synced'])
    for (const pending of [1, 3, 50]) expect(run([0, pending]).at(-1)!.sync).not.toBe('synced')
  })
  it('a backlog that only grows shows sending after a few seconds, then stalled after minutes', () => {
    const grow = Array.from({ length: STALLED_AFTER_MS / 1000 + 2 }, (_, i) => i + 1)
    const states = run(grow)
    expect(states[SENDING_AFTER_MS / 1000 - 1].sync).toBe('saving')
    expect(states[SENDING_AFTER_MS / 1000 + 1].sync).toBe('sending')
    const last = states[states.length - 1]
    expect(last.sync).toBe('stalled')
    expect(last.unsentSince).toBe(0)
  })
  it('a backlog that stays the same size is not progress', () => {
    expect(run(Array(10).fill(4)).at(-1)!.sync).toBe('sending')
  })
  it('time spent offline does not count as a stall once the connection is back', () => {
    let tracker: SyncTracker = { lastPending: 0, progressAt: 0 }
    for (let i = 0; i < 300; i++) tracker = readServerSync(tracker, { ...base, online: false, now: i * 1000, pending: i + 1 }).tracker
    const back = readServerSync(tracker, { ...base, now: 300_000, pending: 301 })
    expect(back.sync).toBe('saving')
  })
  it('offline, stopped, unbound and not-yet-hydrated are said as such', () => {
    expect(run([0], { online: false })[0].sync).toBe('offline')
    expect(run([3], { dead: true })[0].sync).toBe('stopped')
    expect(run([0], { bound: false })[0].sync).toBe('local')
    expect(run([0], { hydrated: false })[0].sync).toBe('checking')
  })
})

describe('the quiz save chip', () => {
  it('says Saved only when the server has everything', () => {
    const chip = (sync: ServerSync) => quizSaveChip(sync)
    expect(chip('synced')).toBe('saved')
    for (const sync of ['saving', 'sending', 'stalled', 'checking'] as const) expect(chip(sync), sync).toBe('saving')
    expect(chip('offline')).toBe('offline')
    expect(chip('stopped')).toBe('dead')
    // The chip comes from the same reading: a backlog the server has not
    // acknowledged is never 'saved', however recent.
    expect(chip(run([0, 2]).at(-1)!.sync)).toBe('saving')
  })
  it('reads the recorder through useServerSync, again after each edit', () => {
    const src = readFileSync(new URL('../src/pages/Quiz.tsx', import.meta.url), 'utf8')
    expect(src).toMatch(/quizSaveChip\(useServerSync\(\{ pendingCount, ready, dead \}, true, editor\)\.sync\)/)
    expect(src).not.toMatch(/backlogSince/)
  })
})

describe('the save line', { timeout: 30_000 }, () => {
  const now = 1_000_000
  const say = (o: Partial<Parameters<typeof describeSave>[0]>) =>
    describeSave({ saveState: 'saved', lastSavedAt: now - 5_000, now, ...o })
  it('is green only when this browser and the server both have the writing', () => {
    expect(say({ sync: 'synced' })).toMatchObject({ tone: 'ok', label: 'Saved · 5s ago' })
    for (const sync of ['saving', 'sending', 'stalled', 'offline', 'stopped', 'local', 'checking'] as const) {
      const s = say({ sync })
      expect(s.tone, sync).not.toBe('ok')
      expect(s.label, sync).not.toMatch(/^Saved ·/)
    }
    expect(say({ saveState: 'error', sync: 'offline' }).tone).toBe('error')
    // On its way to the server: "Saving…", and never "saved on the server".
    expect(say({ sync: 'saving' })).toMatchObject({ tone: 'busy', label: 'Saving…' })
    expect(say({ sync: 'saving' }).detail).not.toMatch(/saved on the server/)
    expect(say({ saveState: 'error', sync: 'saving' })).toMatchObject({ tone: 'error', label: 'Not saved yet · keep this tab open' })
    // Loading, or no recorder running: no claim about the server either way.
    expect(say({ sync: 'checking' })).toMatchObject({ tone: 'neutral', label: 'Saved in this browser' })
  })
  it('says offline plainly, and how long nothing has reached the server', () => {
    expect(say({ sync: 'offline' }).label).toBe('Offline · saved in this browser, will send when you reconnect')
    const stalled = say({ sync: 'stalled', unsentSince: now - 3 * 60_000 })
    expect(stalled.label).toMatch(/Not sent to the server for 3 min/)
    expect(stalled.detail).toMatch(/do not switch devices/)
    expect(say({ sync: 'stopped', stoppedLabel: 'Assignment closed' }).label).toBe('Assignment closed')
  })
  it('renders the offline line without a green check in the live region', () => {
    const editor = { state: { doc: { forEach: () => undefined, textContent: '', descendants: () => undefined } }, isDestroyed: true, on: () => undefined, off: () => undefined }
    const html = renderToStaticMarkup(createElement(StatusBar, { editor: editor as never, saveState: 'saved', lastSavedAt: Date.now(), sync: 'offline' }))
    const live = html.slice(html.indexOf('role="status"'), html.indexOf('data-testid="doc-stats"'))
    expect(live).toContain('Offline')
    expect(live).not.toContain('emerald')
    expect(live).not.toContain('Saved ·')
  })
})

describe('why Submit is unavailable', () => {
  const ok = { hasSession: true, ready: true, loadIssue: false, sealed: false, closed: false, stoppedChip: null, characters: 80 }
  it('names the real cause, most important first', () => {
    expect(submitBlockedReason(ok)).toBeNull()
    expect(submitBlockedReason({ ...ok, sealed: true, characters: 0 })).toBe('Already submitted')
    expect(submitBlockedReason({ ...ok, stoppedChip: 'Not saving — signed out' })).toBe('Not saving — signed out')
    expect(submitBlockedReason({ ...ok, ready: false })).toBe('Loading your saved work…')
    expect(submitBlockedReason({ ...ok, closed: true })).toBe('This assignment is closed')
    expect(submitBlockedReason({ ...ok, characters: 12 })).toBe('Write at least 50 characters to submit (12 so far)')
    expect(submitBlockedReason({ ...ok, hasSession: false })).toBe('Setting up your document…')
  })
  it('the Submit button stays pressable when blocked, so a touch press can say why', () => {
    const src = readFileSync(new URL('../src/pages/Student.tsx', import.meta.url), 'utf8')
    const button = src.slice(src.indexOf('onClick={() => { if (submitBlocked)'), src.indexOf('Submitting…'))
    expect(button).toMatch(/showGate\(submitBlocked\)/)
    expect(button).toMatch(/disabled=\{submitState\.status === 'submitting'\}/)
    expect(button).toMatch(/aria-disabled/)
  })
})

describe('gate messages', () => {
  it('formats the window from the assignment list in the student’s own time zone', () => {
    const unlockAt = '2026-12-01T17:00:00Z'
    const msg = assignmentGateMessage(Object.assign(new Error('403 this assignment opens 12/1/2026, 5:00:00 PM.'), { status: 403, code: 'assignment_locked' }), { unlockAt, lockAt: null })
    // The product's one date form (src/lib/dateFormat.ts), in the student's zone.
    expect(msg).toBe(`This assignment opens ${when(unlockAt)}.`)
    expect(msg).toMatch(/^This assignment opens \w{3}, Dec 1, (2026, )?\d{1,2}:\d\d [AP]M\.$/)
    expect(assignmentGateMessage({ code: 'assignment_locked', message: '403 x' }, null)).toBe('This assignment is not open yet.')
    expect(assignmentGateMessage({ code: 'assignment_closed', message: '403 x' }, null)).toBe('This assignment is closed.')
  })
  it('starts other reasons with a capital and drops the status code', () => {
    expect(assignmentGateMessage(new Error('403 this assignment is not published.'))).toBe('This assignment is not published.')
    expect(assignmentGateMessage(new Error(''))).toMatch(/^Could not open this assignment/)
  })
  it('the toast is a live region that stays mounted, fits a phone, and can be dismissed', () => {
    const src = readFileSync(new URL('../src/pages/Student.tsx', import.meta.url), 'utf8')
    const toast = src.slice(src.indexOf('const gateToast = ('), src.indexOf("if (view === 'home')"))
    expect(toast).toMatch(/role="status" aria-live="polite"/)
    expect(toast).toMatch(/max-w-\[calc\(100vw-2rem\)\]/)
    expect(toast).toMatch(/aria-label="Dismiss message"/)
    // The region itself is not conditional; only its content is.
    expect(toast.indexOf('role="status"')).toBeLessThan(toast.indexOf('{gateMsg &&'))
  })
})

describe('submit refusals', { timeout: 30_000 }, () => {
  it('only a server refusal is definitive; timeouts, rate limits and network errors are not', () => {
    expect(submitRefusal(new Error('connection lost'))).toBeNull()
    expect(submitRefusal(Object.assign(new Error('503 down'), { status: 503 }))).toBeNull()
    expect(submitRefusal(Object.assign(new Error('408 timeout'), { status: 408 }))).toBeNull()
    expect(submitRefusal(Object.assign(new Error('429 slow down'), { status: 429 }))).toBeNull()
    expect(submitRefusal(Object.assign(new Error('403 closed'), { status: 403, code: 'assignment_closed' }))).toMatchObject({ closed: true })
    expect(submitRefusal(Object.assign(new Error('403 time is up'), { status: 403, code: 'deadline_passed' }))).toMatchObject({ closed: true })
    const bad = submitRefusal(Object.assign(new Error('400 content is required.'), { status: 400 }))!
    expect(bad.closed).toBe(false)
    expect(bad.message).toBe('The server did not accept this submission (content is required). Your writing is kept, and you can keep editing and submit again.')
    expect(bad.message).not.toMatch(/connect/i)
  })

  // The actual finalizeSubmit closure, as studentSubmission.test.ts runs it.
  const source = readFileSync(new URL('../src/pages/Student.tsx', import.meta.url), 'utf8')
  const from = source.indexOf('async (disclosure: SubmissionDisclosure) => {')
  const to = source.indexOf('\n    },\n    [current?.id, current?.sessionId', from)
  const code = transformSync('const finalizeSubmit = ' + source.slice(from, to) + '\n}', { loader: 'ts' }).code
  function setup(err: Error) {
    const editor = { setEditable: vi.fn(), getJSON: () => ({ text: 'A' }), getText: () => 'A' }
    let holds = new Set<string>()
    let closed = new Map<string, string>()
    const env = {
      current: { id: 'A', sessionId: 'sessionA' }, editor, workspace: { ready: true, locked: false }, sessionLocked: false,
      recording: { dead: false, freezeNow: vi.fn(), resumeNow: vi.fn(), ready: vi.fn(async () => 'ready' as const), flushNow: vi.fn(async () => {}), pendingCount: vi.fn(() => 0) },
      submissionCompletions: { current: new Map<string, { promise: Promise<void>; uncertain: boolean }>() }, submittingSessions: { current: new Set<string>() }, mounted: { current: true },
      activeSubmissionDoc: { current: { id: 'A', sid: 'sessionA', editor } },
      setSubmissionHolds: (update: (s: Set<string>) => Set<string>) => { holds = update(holds) },
      setClosedSessions: (update: (m: Map<string, string>) => Map<string, string>) => { closed = update(closed) },
      setSealedSessions: vi.fn(), setDisclosureOpen: vi.fn(), setSubmitState: vi.fn(), setSessionLocked: vi.fn(), setHomeRefresh: vi.fn(),
      api: { submit: vi.fn(async () => { throw err }), getSession: vi.fn(async () => ({ session: { submittedAt: null as string | null } })) },
      drainSubmission, bounded: (promise: Promise<unknown>) => promise, submitRefusal,
    }
    return {
      env, held: () => holds.has('sessionA'), closed: () => closed.get('sessionA'),
      run: () => new Function(...Object.keys(env), code + ';return finalizeSubmit({})')(...Object.values(env)) as Promise<void>,
    }
  }
  it('a closed-assignment refusal releases the hold, says why, and keeps the editor read-only', async () => {
    const t = setup(Object.assign(new Error('403 this assignment closed and no longer accepts submissions.'), { status: 403, code: 'assignment_closed' }))
    await t.run()
    expect(t.held()).toBe(false)
    expect(t.closed()).toMatch(/closed before your submission arrived/)
    expect(t.env.setSubmitState).toHaveBeenCalledWith({ status: 'error', error: expect.stringMatching(/closed before your submission arrived/) })
    expect(t.env.recording.resumeNow).not.toHaveBeenCalled()
    expect(t.env.editor.setEditable).not.toHaveBeenCalledWith(true)
    // The cross-tab release barrier is not left waiting.
    expect(t.env.submissionCompletions.current.has('sessionA')).toBe(false)
  })
  it('another refusal releases the hold and lets the student keep writing', async () => {
    const t = setup(Object.assign(new Error('400 content is required.'), { status: 400 }))
    await t.run()
    expect(t.held()).toBe(false)
    expect(t.closed()).toBeUndefined()
    expect(t.env.recording.resumeNow).toHaveBeenCalled()
    expect(t.env.editor.setEditable).toHaveBeenLastCalledWith(true)
  })
  it('a refusal the server cannot confirm (status check fails) stays held', async () => {
    const t = setup(Object.assign(new Error('403 closed'), { status: 403, code: 'assignment_closed' }))
    t.env.api.getSession.mockRejectedValue(new Error('offline'))
    await t.run()
    expect(t.held()).toBe(true)
    expect(t.closed()).toBeUndefined()
  })
})

describe('writing editor recording setup', () => {
  const src = readFileSync(new URL('../src/pages/Student.tsx', import.meta.url), 'utf8')
  it('turns paste rules off, so pasted markdown is recorded as it was pasted', () => {
    const call = src.slice(src.indexOf('const candidateEditor = useEditor('), src.indexOf('[current?.id, current?.sessionId],\n  )'))
    expect(call).toMatch(/enablePasteRules: false/)
  })
  it('loads saved Ask AI answers through the retrying hook, unconditionally', () => {
    expect(src).toMatch(/\n {2}useAiAnswerRegistry\(current\?\.sessionId\)\n/)
    expect(src).not.toMatch(/hydrateAiRegistry/)
  })
})

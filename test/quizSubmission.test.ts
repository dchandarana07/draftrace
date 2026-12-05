import { readFileSync } from 'node:fs'
import { transformSync } from 'esbuild'
import { describe, expect, it, vi } from 'vitest'
import { quizCopyAfterSeal, serverAskedToWait, serverWaitCopy } from '../src/lib/studentUx'

// Exercise the page's actual asynchronous submission closure with controlled
// network/storage, without reproducing its algorithm in a test helper.
const source = readFileSync(new URL('../src/pages/Quiz.tsx', import.meta.url), 'utf8')
const begin = source.indexOf("async (reason: 'manual' | 'time') => {")
const end = source.indexOf('\n    },\n    [editor, session.id', begin)
const code = transformSync('const finish = ' + source.slice(begin, end) + '\n}', { loader: 'ts' }).code

function harness() {
  const env = {
    finished: { current: false }, confirmed: { current: false }, handingOver: { current: false },
    movedAwayRef: { current: false }, liveWriterRef: { current: true },
    requested: { current: null as string | null }, nextSubmitAttempt: { current: 0 },
    editor: { setEditable: vi.fn(), getJSON: () => ({ text: 'answer' }), getText: () => 'answer' },
    setSubmitting: vi.fn(), setPendingSubmission: vi.fn(), setSubmitError: vi.fn(),
    pendingCount: vi.fn(() => 0), ready: vi.fn(async () => 'ready'), flushNow: vi.fn(async () => {}),
    api: { submit: vi.fn(async () => ({})), getSession: vi.fn(async () => ({ session: { submittedAt: null as string | null } })) },
    session: { id: 's' }, backupKey: 'backup', localStorage: { removeItem: vi.fn() }, onDone: vi.fn(),
    setTimeout: (fn: () => void) => { fn(); return 0 }, dead: false,
    freezeNow: vi.fn(), resumeNow: vi.fn(),
    bounded: (promise: Promise<unknown>) => promise,
    // The sealed answer as GET /doc returns it (jsonb: keys may come back
    // reordered); undefined = could not be read.
    readSealed: vi.fn(async () => undefined as unknown), quizCopyAfterSeal,
  }
  const run = (reason: 'manual' | 'time') => new Function(...Object.keys(env), code + '; return finish')( ...Object.values(env))(reason)
  return { env, run }
}

describe('Quiz submission closure', () => {
  it('stops attention events before the drain and keeps them stopped once sealed (a late one would 409 and strand its row)', async () => {
    const { env, run } = harness()
    await run('manual')
    expect(env.freezeNow).toHaveBeenCalledOnce()
    expect(env.freezeNow.mock.invocationCallOrder[0]).toBeLessThan(env.ready.mock.invocationCallOrder[0])
    expect(env.api.submit).toHaveBeenCalledOnce()
    expect(env.resumeNow).not.toHaveBeenCalled()
  })

  it('resumes recording on every path that leaves the attempt open', async () => {
    const pending = harness(); pending.env.pendingCount.mockReturnValue(3)
    const hydration = harness(); hydration.env.ready.mockResolvedValue('failed')
    const offline = harness(); offline.env.api.submit.mockRejectedValueOnce(new Error('offline'))
    const unconfirmed = harness(); unconfirmed.env.api.submit.mockRejectedValueOnce(new Error('409 sealed'))
    const deadUnconfirmed = harness(); deadUnconfirmed.env.dead = true
    for (const h of [pending, hydration, offline, unconfirmed, deadUnconfirmed]) {
      await h.run('manual')
      expect(h.env.onDone).not.toHaveBeenCalled()
      expect(h.env.freezeNow).toHaveBeenCalledOnce()
      expect(h.env.resumeNow).toHaveBeenCalledOnce()
    }
  })

  it('keeps the recorder screen and backup when time-up still has offline events', async () => {
    const { env, run } = harness(); env.pendingCount.mockReturnValue(3)
    await run('time')
    expect(env.api.submit).not.toHaveBeenCalled()
    expect(env.localStorage.removeItem).not.toHaveBeenCalled()
    expect(env.onDone).not.toHaveBeenCalled()
    expect(env.requested.current).toBe('time')
    expect(env.finished.current).toBe(false)
    expect(env.editor.setEditable).not.toHaveBeenCalledWith(true)
  })

  it('retries failed submission and only removes the backup after acknowledgement', async () => {
    const { env, run } = harness()
    env.api.submit.mockRejectedValueOnce(new Error('offline'))
    await run('manual')
    expect(env.onDone).not.toHaveBeenCalled()
    expect(env.localStorage.removeItem).not.toHaveBeenCalled()
    env.nextSubmitAttempt.current = 0
    await run('manual')
    expect(env.api.submit).toHaveBeenCalledTimes(2)
    expect(env.localStorage.removeItem).toHaveBeenCalledWith('backup')
    expect(env.confirmed.current).toBe(true)
    expect(env.onDone).toHaveBeenCalledOnce()
  })

  it('never seals on failed hydration', async () => {
    const { env, run } = harness(); env.ready.mockResolvedValue('failed')
    await run('time')
    expect(env.api.submit).not.toHaveBeenCalled()
    expect(env.localStorage.removeItem).not.toHaveBeenCalled()
    expect(env.onDone).not.toHaveBeenCalled()
  })

  it('requires positive seal confirmation after a 409 and preserves the backup', async () => {
    const { env, run } = harness(); env.api.submit.mockRejectedValue(new Error('409'))
    await run('manual')
    expect(env.onDone).not.toHaveBeenCalled()
    expect(env.localStorage.removeItem).not.toHaveBeenCalled()
  })

  // Item 2: a first submit whose response was lost (or a seal at time-up)
  // makes the retry 409. The drain had delivered everything, so the student
  // must get the ordinary done screen, not "work may be missing".
  it('a 409 after a full drain, with a sealed answer equal to the page: plain done, backup cleared', async () => {
    const { env, run } = harness(); env.api.submit.mockRejectedValue(new Error('409 session_locked'))
    env.api.getSession.mockResolvedValue({ session: { submittedAt: '2026-09-05' } })
    env.editor.getJSON = () => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'answer' }] }] }) as never
    // Same content, keys in another order (jsonb).
    env.readSealed.mockResolvedValue({ content: [{ content: [{ text: 'answer', type: 'text' }], type: 'paragraph' }], type: 'doc' })
    await run('manual')
    expect(env.onDone).toHaveBeenCalledOnce()
    expect(env.onDone.mock.calls[0][0]).toBeUndefined()
    expect(env.localStorage.removeItem).toHaveBeenCalledWith('backup')
    expect(env.confirmed.current).toBe(true)
  })

  it('a 409 after a full drain whose sealed answer cannot be read: plain done, backup kept', async () => {
    const { env, run } = harness(); env.api.submit.mockRejectedValue(new Error('409'))
    env.api.getSession.mockResolvedValue({ session: { submittedAt: '2026-09-05' } })
    await run('time')
    expect(env.onDone).toHaveBeenCalledOnce()
    expect(env.onDone.mock.calls[0][0]).toBeUndefined()
    expect(env.localStorage.removeItem).not.toHaveBeenCalled()
  })

  it('a 409 whose sealed answer really differs from the page keeps the warning and the copy', async () => {
    const { env, run } = harness(); env.api.submit.mockRejectedValue(new Error('409'))
    env.api.getSession.mockResolvedValue({ session: { submittedAt: '2026-09-05' } })
    env.readSealed.mockResolvedValue({ text: 'older answer' })
    await run('time')
    expect(env.onDone).toHaveBeenCalledWith(JSON.stringify(env.editor.getJSON()))
    expect(env.localStorage.removeItem).not.toHaveBeenCalled()
  })

  it('stops before sealing if the lock was handed over during drain', async () => {
    const { env, run } = harness(); env.pendingCount.mockReturnValueOnce(1).mockReturnValue(0)
    env.flushNow.mockImplementation(async () => { env.movedAwayRef.current = true })
    await run('manual')
    expect(env.api.submit).not.toHaveBeenCalled()
    expect(env.onDone).not.toHaveBeenCalled()
  })

  it('can confirm an external seal while retaining the rejected queue', async () => {
    const { env, run } = harness(); env.dead = true; env.pendingCount.mockReturnValue(3)
    env.api.getSession.mockResolvedValue({ session: { submittedAt: '2026-09-05' } })
    await run('time')
    expect(env.onDone).toHaveBeenCalledOnce()
    expect(env.onDone).toHaveBeenCalledWith(JSON.stringify(env.editor.getJSON()))
    expect(env.api.submit).not.toHaveBeenCalled()
    expect(env.localStorage.removeItem).not.toHaveBeenCalled()
  })

  it('a stopped recorder whose sealed answer equals the page is an ordinary finish', async () => {
    const { env, run } = harness(); env.dead = true; env.pendingCount.mockReturnValue(3)
    env.api.getSession.mockResolvedValue({ session: { submittedAt: '2026-09-05' } })
    env.readSealed.mockResolvedValue({ text: 'answer' })
    await run('time')
    expect(env.onDone).toHaveBeenCalledOnce()
    expect(env.onDone.mock.calls[0][0]).toBeUndefined()
    expect(env.localStorage.removeItem).toHaveBeenCalledWith('backup')
  })
})

describe('recovery failure escape hatch', () => {
  const from = source.indexOf('  useEffect(() => {', source.indexOf('// Every lock grant establishes'))
  const to = source.indexOf('\n  }, [holdsLock, editor', from)
  const recoveryCode = transformSync(source.slice(from, to) + '\n  })', { loader: 'ts' }).code

  function setup(message: string, sealed: boolean, sealedContent: unknown = undefined) {
    const env = {
      useEffect: (fn: () => unknown) => fn(), holdsLock: true, movedAway: false,
      editor: { setEditable: vi.fn() }, setRebaseFailed: vi.fn(), setRecoveryCopy: vi.fn(),
      localStorage: { getItem: vi.fn(() => '{"local":"answer"}'), removeItem: vi.fn() }, backupKey: 'backup',
      recoverQuizBase: vi.fn(async () => { throw new Error(message) }),
      api: { getSession: vi.fn(async () => ({ session: { submittedAt: sealed ? 'now' : null } })) },
      session: { id: 's' }, bounded: (p: Promise<unknown>) => p,
      confirmed: { current: false }, onDone: vi.fn(),
      readSealed: vi.fn(async () => sealedContent), quizCopyAfterSeal,
      // A 429 waits and opens again by itself (not exercised here).
      serverAskedToWait, serverWaitCopy, setRebaseWait: vi.fn(), setRecoveryAttempt: vi.fn(),
    }
    new Function(...Object.keys(env), recoveryCode)(...Object.values(env))
    return env
  }

  it('makes the local copy available even when recovery fails offline', async () => {
    const env = setup('offline', false)
    await vi.waitFor(() => expect(env.setRebaseFailed).toHaveBeenCalledWith(true))
    expect(env.setRecoveryCopy).toHaveBeenCalledWith('{"local":"answer"}')
    expect(env.onDone).not.toHaveBeenCalled()
  })

  it('escapes a seal during recovery without dropping the retained local copy', async () => {
    const env = setup('409 sealed', true)
    await vi.waitFor(() => expect(env.onDone).toHaveBeenCalledWith('{"local":"answer"}'))
    expect(env.confirmed.current).toBe(true)
  })

  it('a seal during recovery whose sealed answer equals the local copy is an ordinary finish', async () => {
    const env = setup('409 sealed', true, { local: 'answer' })
    await vi.waitFor(() => expect(env.onDone).toHaveBeenCalledOnce())
    expect(env.onDone.mock.calls[0][0]).toBeUndefined()
    expect(env.localStorage.removeItem).toHaveBeenCalledWith('backup')
  })
})

describe('Quiz handover closure', () => {
  const from = source.indexOf('ch.onmessage = async (e: MessageEvent) => {')
  const to = source.indexOf('\n    return () => {', from)
  const handoverCode = transformSync(source.slice(from, to), { loader: 'ts' }).code

  it('does not release ownership while a submission outcome is unresolved', async () => {
    const release = vi.fn()
    const env = {
      ch: {} as { onmessage?: (e: unknown) => Promise<void> }, releaseLock: { current: release },
      movedAwayRef: { current: false }, handingOver: { current: false }, requested: { current: 'manual' },
      serverDocLoaded: true, persistNow: vi.fn(), editor: { setEditable: vi.fn() }, saveBackupRef: { current: vi.fn() },
    }
    new Function(...Object.keys(env), handoverCode)(...Object.values(env))
    await env.ch.onmessage!({ data: { type: 'takeover' } })
    expect(release).not.toHaveBeenCalled()
    expect(env.persistNow).not.toHaveBeenCalled()
  })
})

describe('Quiz start response', () => {
  const from = source.indexOf('  const start = async ')
  const to = source.indexOf('\n\n  return (', from)
  const startCode = transformSync(source.slice(from, to), { loader: 'ts' }).code
  function setup(sealed = false, blind = false, backup: string | null = null, sealedContent: unknown = undefined) {
    const oldQuiz = { questions: [{ prompt: 'stale name screen' }] }
    const current = [{ prompt: 'server attempt questions' }]
    const env = {
      name: 'Student', token: 'token', setErrorMsg: vi.fn(), setPhase: vi.fn(), setStarting: vi.fn(),
      setClockOffset: vi.fn(), setSession: vi.fn(), setResumed: vi.fn(), setRecoveryOnly: vi.fn(),
      setQuiz: vi.fn((update: (quiz: typeof oldQuiz) => unknown) => update(oldQuiz)),
      api: { startQuiz: vi.fn(async () => ({ session: { id: 's' }, sealed, resumed: false, serverNow: Date.now(), questions: current })), getQuiz: vi.fn() },
      bounded: (promise: Promise<unknown>) => promise,
      quiz: { blind, state: 'open', aiEnabled: true, aiLevel: 'clarify' }, NOTICE_VERSION: 1, quizStartRefusedPhase: () => 'name',
      noticeVariant: (o: { aiEnabled?: boolean; aiLevel?: string }) => (o.aiEnabled === false ? 'off' : o.aiLevel === 'clarify' ? 'clarify' : 'coach'),
      localStorage: { getItem: vi.fn(() => backup), removeItem: vi.fn() },
      readSealed: vi.fn(async () => sealedContent), quizCopyAfterSeal, setDoneRecovery: vi.fn(),
    }
    return { env, run: () => new Function(...Object.keys(env), startCode + '; return start()')(...Object.values(env)), current }
  }

  it('replaces stale question metadata using the start response without a second GET', async () => {
    const { env, run, current } = setup()
    await run()
    expect(env.setQuiz.mock.results[0].value).toEqual({ questions: current })
    expect(env.api.getQuiz).not.toHaveBeenCalled()
    expect(env.setPhase).toHaveBeenCalledWith('writing')
  })

  it('sends the data-notice version from the name screen of a non-blind quiz only', async () => {
    const shown = setup(false, false)
    await shown.run()
    // ...and the Ask AI wording it showed (test/quizNoticeClient.test.ts covers the variants).
    expect(shown.env.api.startQuiz).toHaveBeenCalledWith('token', 'Student', 1, 'clarify')
    const blind = setup(false, true)
    await blind.run()
    expect(blind.env.api.startQuiz).toHaveBeenCalledWith('token', 'Student', undefined, undefined)
  })

  // Item 2, on reload: a backup left by an unconfirmed submit no longer
  // raises the alarm (or comes back on every reload) once it matches.
  it('reopening a sealed attempt whose backup matches the sealed answer: no warning, backup cleared', async () => {
    const { env, run } = setup(true, false, '{"type":"doc","a":1}', { a: 1, type: 'doc' })
    await run()
    expect(env.setDoneRecovery).toHaveBeenCalledWith(null)
    expect(env.localStorage.removeItem).toHaveBeenCalledWith('quiz-doc-s')
    expect(env.setPhase).toHaveBeenCalledWith('done')
  })
  it('reopening a sealed attempt whose backup differs, or cannot be checked, keeps the copy', async () => {
    for (const sealedContent of [{ type: 'doc', a: 2 }, undefined]) {
      const { env, run } = setup(true, false, '{"type":"doc","a":1}', sealedContent)
      await run()
      expect(env.setDoneRecovery).toHaveBeenCalledWith('{"type":"doc","a":1}')
      expect(env.localStorage.removeItem).not.toHaveBeenCalled()
      expect(env.setPhase).toHaveBeenCalledWith('done')
    }
  })
  it('reopening a sealed attempt with no backup does not ask the server', async () => {
    const { env, run } = setup(true)
    await run()
    expect(env.setDoneRecovery).toHaveBeenCalledWith(null)
    expect(env.readSealed).not.toHaveBeenCalled()
  })

  it('opens a sealed attempt directly for download without fetching withheld questions', async () => {
    const { env, run } = setup(true)
    await run()
    expect(env.setPhase).toHaveBeenCalledWith('done')
    expect(env.setSession).toHaveBeenCalledWith({ id: 's' })
    expect(env.api.getQuiz).not.toHaveBeenCalled()
  })
})

describe('editability at the instant recovery obtains its lock', () => {
  const from = source.indexOf('  useEffect(() => {\n    editor?.setEditable(liveWriter')
  const to = source.indexOf('\n  }, [editor, liveWriter, dead,', from)
  const gateCode = transformSync(source.slice(from, to) + '\n  })', { loader: 'ts' }).code
  const run = (overrides: object) => {
    const editor = { setEditable: vi.fn() }
    const env = {
      editor, useEffect: (fn: () => unknown) => fn(), liveWriter: true,
      requested: { current: null }, handingOver: { current: false }, dead: false,
      recoveryOnly: false, deadlineMs: 2_000, clockOffset: 0, Date: { now: () => 1_000 }, ...overrides,
    }
    new Function(...Object.keys(env), gateCode)(...Object.values(env))
    return editor.setEditable
  }
  it('never enables an already expired attempt, without waiting for a timer tick', () => {
    expect(run({ deadlineMs: 1_000 })).toHaveBeenCalledWith(false)
  })
  it('uses the server-corrected clock when deciding expiration', () => {
    expect(run({ deadlineMs: 1_500, clockOffset: 600 })).toHaveBeenCalledWith(false)
  })
  it('never enables recoveryOnly even if the original deadline is in the future', () => {
    expect(run({ recoveryOnly: true })).toHaveBeenCalledWith(false)
  })
  it('still enables a live unexpired attempt', () => {
    expect(run({})).toHaveBeenCalledWith(true)
  })
})

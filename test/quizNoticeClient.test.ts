/** The quiz page tells the server which Ask AI wording its notice showed
 *  (review finding: no client sent `noticeAi`, so the server's
 *  notice_outdated check and sessions.notice_variant never ran), and a start
 *  refused because that wording is out of date reloads the quiz instead of
 *  leaving a stale notice that every Begin would hit again.
 *
 *  Runs the page's real `start` closure, lifted from src/pages/Quiz.tsx, with
 *  controlled dependencies, the same way quizSubmission.test.ts does. */
import { readFileSync } from 'node:fs'
import { transformSync } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NOTICE_VERSION, noticeSections, noticeVariant } from '../src/lib/dataNotice'
import { askAiSetting, normalizeAiLevel } from '../src/lib/aiLevel'
import { quizCopyAfterSeal, quizLoadPhase } from '../src/lib/studentUx'

const source = readFileSync(new URL('../src/pages/Quiz.tsx', import.meta.url), 'utf8')
const begin = source.indexOf('const start = async (nameArg?: string) => {')
const end = source.indexOf('\n  }\n', begin)
const code = transformSync(source.slice(begin, end) + '\n  }', { loader: 'ts' }).code

type Quiz = { blind: boolean; aiEnabled: boolean; aiLevel?: 'clarify' | 'coach'; state: string; questions: unknown }

function harness(quiz: Quiz, startImpl: () => Promise<unknown>) {
  const env = {
    name: 'Ana Lima', token: 'tok', quiz,
    NOTICE_VERSION, noticeVariant,
    api: {
      startQuiz: vi.fn(startImpl),
      getQuiz: vi.fn(async () => ({ quiz: { ...quiz, aiEnabled: true, aiLevel: 'coach' as const } })),
    },
    bounded: (p: Promise<unknown>) => p,
    setErrorMsg: vi.fn(), setPhase: vi.fn(), setStarting: vi.fn(), setClockOffset: vi.fn(), setName: vi.fn(),
    setQuiz: vi.fn(), setSession: vi.fn(), setResumed: vi.fn(), setRecoveryOnly: vi.fn(), setDoneRecovery: vi.fn(),
    localStorage: { getItem: () => null },
    quizStartRefusedPhase: () => 'name',
    quizLoadPhase, quizCopyAfterSeal,
    readSealed: vi.fn(async () => undefined as unknown),
    setAttemptAccess: vi.fn(),
    attemptAccessOf: (res: { attemptAccess?: unknown }) => res.attemptAccess as never,
    resumeRefusedRef: { current: false },
    noticeRef: { current: { scrollIntoView: vi.fn(), focus: vi.fn() } },
    window: { setTimeout: (fn: () => void) => { fn(); return 0 } },
  }
  const start = new Function(...Object.keys(env), code + '; return start')(...Object.values(env)) as (nameArg?: string) => Promise<void>
  return { env, start }
}

const ok = async () => ({ session: { id: 's1' }, sealed: false, resumed: false, serverNow: 0, questions: [] })
const QUIZ: Quiz = { blind: false, aiEnabled: true, aiLevel: 'clarify', state: 'open', questions: null }

afterEach(() => vi.unstubAllGlobals())

describe('quiz start sends the notice wording it showed', { timeout: 60_000 }, () => {
  it('Begin on a non-blind name screen sends the version and the Ask AI wording', async () => {
    for (const [q, want] of [
      [{ ...QUIZ, aiEnabled: true, aiLevel: 'clarify' }, 'clarify'],
      [{ ...QUIZ, aiEnabled: true, aiLevel: 'coach' }, 'coach'],
      [{ ...QUIZ, aiEnabled: false, aiLevel: 'clarify' }, 'off'],
    ] as const) {
      const { env, start } = harness(q, ok)
      await start()
      expect(env.api.startQuiz).toHaveBeenCalledWith('tok', 'Ana Lima', NOTICE_VERSION, want)
    }
  })

  it('a blind quiz and an auto-resume send neither', async () => {
    const blind = harness({ ...QUIZ, blind: true }, ok)
    await blind.start()
    expect(blind.env.api.startQuiz).toHaveBeenCalledWith('tok', 'Ana Lima', undefined, undefined)
    const resume = harness(QUIZ, ok)
    await resume.start('Ana Lima')
    expect(resume.env.api.startQuiz).toHaveBeenCalledWith('tok', 'Ana Lima', undefined, undefined)
  })

  it('a notice_outdated refusal reloads the quiz, stays on the name screen and says what changed', async () => {
    const refused = Object.assign(new Error('409 The Ask AI setting for this quiz changed'), { status: 409, code: 'notice_outdated' })
    const { env, start } = harness(QUIZ, async () => { throw refused })
    await start()
    expect(env.api.getQuiz).toHaveBeenCalledWith('tok')
    expect(env.setQuiz).toHaveBeenCalledWith(expect.objectContaining({ aiEnabled: true, aiLevel: 'coach' }))
    expect(env.setPhase).toHaveBeenLastCalledWith('name')
    const msg = env.setErrorMsg.mock.calls.at(-1)![0] as string
    expect(msg).toMatch(/notice below now shows the current setting/)
    expect(msg).not.toMatch(/Reload/)
    expect(env.noticeRef.current.focus).toHaveBeenCalled()
    expect(env.setSession).not.toHaveBeenCalled()
  })

  // Recheck finding: the refetch ignored the reloaded state. A quiz that
  // closed or was unpublished meanwhile left the student on a name form with
  // nothing to start, and a quiz that turned blind renders no notice at all.
  const refusedWith = (latest: Partial<Quiz>, extra: Record<string, unknown> = {}) => {
    const refused = Object.assign(new Error('409 changed'), { status: 409, code: 'notice_outdated' })
    const h = harness(QUIZ, async () => { throw refused })
    h.env.api.getQuiz.mockResolvedValueOnce({ quiz: { ...QUIZ, ...latest }, userName: null, resumable: false, ...extra } as never)
    return h
  }
  it('a quiz that closed meanwhile goes to the closed screen, not the name form', async () => {
    const { env, start } = refusedWith({ state: 'closed' })
    await start()
    expect(env.setPhase).toHaveBeenLastCalledWith('closed')
    expect(env.setErrorMsg.mock.calls.at(-1)![0]).toBe('')
  })
  it('a quiz that was unpublished meanwhile goes to the waiting screen, which polls', async () => {
    const { env, start } = refusedWith({ state: 'unpublished' })
    await start()
    expect(env.setPhase).toHaveBeenLastCalledWith('waiting')
    expect(env.setErrorMsg.mock.calls.at(-1)![0]).toBe('')
  })
  it('a quiz that turned blind meanwhile does not point at a notice that is not shown', async () => {
    const { env, start } = refusedWith({ blind: true })
    await start()
    expect(env.setPhase).toHaveBeenLastCalledWith('name')
    const msg = env.setErrorMsg.mock.calls.at(-1)![0] as string
    expect(msg).not.toMatch(/notice/i)
    expect(msg).toMatch(/Begin again/)
    expect(env.noticeRef.current.focus).not.toHaveBeenCalled()
  })

  // Recheck observation: a quiz that closed between the 409 and the reload, for
  // a browser whose cookie holds an attempt, lands on the Continue screen. It
  // must name the attempt's owner (the cookie identity), as a fresh load does,
  // not whatever was typed into the name field.
  it('a quiz that closed meanwhile, with an attempt on this browser, continues as that attempt’s name', async () => {
    const { env, start } = refusedWith({ state: 'closed' }, { userName: 'Ana M. Lima', resumable: true })
    await start()
    expect(env.setPhase).toHaveBeenLastCalledWith('confirm')
    expect(env.setName).toHaveBeenCalledWith('Ana M. Lima')
  })
  // Item 6: a remembered name with no attempt on a closed quiz has nothing to
  // open, so it is the closed screen, not Continue into a Begin that fails.
  it('a quiz that closed meanwhile with a name but no attempt goes to the closed screen', async () => {
    const { env, start } = refusedWith({ state: 'closed' }, { userName: 'Ana M. Lima', resumable: false, attemptAccess: null })
    await start()
    expect(env.setAttemptAccess).toHaveBeenCalledWith(null)
    expect(env.setPhase).toHaveBeenLastCalledWith('closed')
  })
  it('a quiz that closed meanwhile with a submitted attempt still offers Continue (the download)', async () => {
    const { env, start } = refusedWith({ state: 'closed' }, { userName: 'Ana M. Lima', resumable: false, attemptAccess: 'sealed' })
    await start()
    expect(env.setPhase).toHaveBeenLastCalledWith('confirm')
  })
  it('without a name from the server it leaves the typed name alone', async () => {
    const { env, start } = refusedWith({ state: 'closed' })
    await start()
    expect(env.setName).not.toHaveBeenCalled()
  })

  it('when the reload also fails, it tells the student to reload the page', async () => {
    const refused = Object.assign(new Error('409 changed'), { status: 409, code: 'notice_outdated' })
    const { env, start } = harness(QUIZ, async () => { throw refused })
    env.api.getQuiz.mockRejectedValueOnce(new Error('offline'))
    await start()
    expect(env.setQuiz).not.toHaveBeenCalled()
    expect(env.setPhase).toHaveBeenLastCalledWith('name')
    expect(env.setErrorMsg.mock.calls.at(-1)![0]).toMatch(/Reload the page/)
  })
})

describe('client and server agree on the wording', () => {
  it('noticeVariant on what GET /api/quiz returns equals the server stamp for every stored setting', () => {
    // GET /api/quiz/:token sends aiEnabled as stored and aiLevel through normalizeAiLevel.
    for (const aiEnabled of [true, false]) {
      for (const stored of [null, undefined, 'clarify', 'coach', 'legacy-unknown']) {
        const shown = noticeVariant({ aiEnabled, aiLevel: normalizeAiLevel(stored) })
        expect(shown).toBe(askAiSetting(aiEnabled, stored))
        // ...and it names the wording the page actually rendered.
        const ai = noticeSections({ aiEnabled, aiLevel: normalizeAiLevel(stored) }).find((s) => s.id === 'ai')
        if (shown === 'off') expect(ai).toBeUndefined()
        else expect(/draft is not sent/.test(ai!.body)).toBe(shown === 'clarify')
      }
    }
  })

  it('api.startQuiz puts noticeAi in the request body only alongside a version', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ session: {}, resumed: false, sealed: false, serverNow: 0 }), { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    const { api } = await import('../src/lib/api')
    await api.startQuiz('tok', 'Ana Lima', NOTICE_VERSION, 'clarify')
    await api.startQuiz('tok', 'Ana Lima', NOTICE_VERSION)
    await api.startQuiz('tok', 'Ana Lima', undefined, 'coach')
    const bodies = fetch.mock.calls.map((c) => JSON.parse(String((c as unknown as [string, RequestInit])[1].body)))
    expect(bodies).toEqual([
      { name: 'Ana Lima', noticeVersion: NOTICE_VERSION, noticeAi: 'clarify' },
      { name: 'Ana Lima', noticeVersion: NOTICE_VERSION },
      { name: 'Ana Lima' },
    ])
  })

  it('a 409 from start carries the server code to the page', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'changed', code: 'notice_outdated' }), { status: 409 })))
    const { api } = await import('../src/lib/api')
    await expect(api.startQuiz('tok', 'Ana Lima', NOTICE_VERSION, 'coach')).rejects.toMatchObject({ status: 409, code: 'notice_outdated' })
  })
})

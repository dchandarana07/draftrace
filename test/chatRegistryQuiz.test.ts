/** On the quiz page, a paste of an older Ask AI answer after a reload must be
 *  recorded as Ask AI, not as an external paste, whether or not the Ask AI
 *  panel is open. The chat hook (useChat) lives in the panel, and the panel
 *  renders nothing while closed (Sidebar returns null), so before this fix
 *  the quiz page never loaded the saved answers into the paste registry
 *  after a reload: an honest student pasting the assistant's earlier answer
 *  got an uncited external paste on their record. The Student page always
 *  did this (src/pages/Student.tsx, now through the same useAiAnswerRegistry). */
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ effects: [] as Array<{ deps: unknown[]; cleanup?: (() => void) | void }>, ei: 0 }))
vi.mock('react', () => ({
  useEffect: (fn: () => (() => void) | void, deps: unknown[]) => {
    const i = h.ei++, old = h.effects[i]
    if (!old || deps.some((d, j) => d !== old.deps[j])) {
      old?.cleanup?.(); h.effects[i] = { deps, cleanup: fn() }
    }
  },
}))
import { useAiAnswerRegistry } from '../src/hooks/useChatRegistry'
import { clearAiMessages, matchesAiMessage, registerAiMessage } from '../src/lib/aiSourceRegistry'

const OLD_ANSWER = 'Photosynthesis turns light energy into chemical energy stored in glucose.'
const OTHER_ANSWER = 'Mitochondria release energy from glucose through cellular respiration.'
const transcript = (...answers: string[]) => new Response(JSON.stringify({
  messages: answers.flatMap((a, i) => [{ id: `q${i}`, role: 'user', content: 'question' }, { id: `a${i}`, role: 'assistant', content: a }]),
}))
const render = (sessionId: string | null) => { h.ei = 0; useAiAnswerRegistry(sessionId) }

beforeEach(() => { h.effects = []; clearAiMessages() })
afterEach(() => { h.effects.forEach((e) => e.cleanup?.()); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('quiz page loads saved Ask AI answers for paste matching', { timeout: 60_000 }, () => {
  it('the quiz writing view calls the registry hook for its session, unconditionally, before any early return', () => {
    const src = readFileSync(new URL('../src/pages/Quiz.tsx', import.meta.url), 'utf8')
    const start = src.indexOf('function QuizWriting(')
    expect(start).toBeGreaterThan(-1)
    const body = src.slice(start)
    const call = body.indexOf('useAiAnswerRegistry(session.id)')
    expect(call).toBeGreaterThan(-1)
    // A hook call, not gated on the panel: it sits before the component's first
    // early return and its line mentions neither askOpen nor aiEnabled.
    const firstReturn = body.search(/\n {2}if \([^\n]*\) return|\n {2}return /)
    expect(call).toBeLessThan(firstReturn)
    const line = body.slice(body.lastIndexOf('\n', call), body.indexOf('\n', call))
    expect(line).not.toMatch(/askOpen|aiEnabled|&&|\?/)
  })
  it('after a reload with the panel closed, a paste of an older answer matches Ask AI', async () => {
    const fetch = vi.fn(async () => transcript(OLD_ANSWER))
    vi.stubGlobal('fetch', fetch)
    render('s1')
    await vi.waitFor(() => expect(matchesAiMessage(OLD_ANSWER.slice(0, 40))).toBe(true))
    expect(fetch).toHaveBeenCalledWith('/api/chat/s1', expect.objectContaining({ credentials: 'include' }))
    expect(matchesAiMessage('Typed by the student themselves, not from the assistant.')).toBe(false)
  })
  it('a new attempt in the same tab starts clean: one identity’s answers never cover another’s pastes', async () => {
    registerAiMessage(OTHER_ANSWER) // left over from a previous attempt in this tab
    let resolveSlow!: (r: Response) => void
    const slow = { promise: new Promise<Response>((r) => { resolveSlow = r }), resolve: (r: Response) => resolveSlow(r) }
    vi.stubGlobal('fetch', vi.fn((url: string) => url.endsWith('/s1') ? slow.promise : Promise.resolve(transcript(OLD_ANSWER))))
    render('s1')
    expect(matchesAiMessage(OTHER_ANSWER)).toBe(false)
    render('s2') // switched before s1's transcript arrived
    slow.resolve(transcript(OTHER_ANSWER))
    await vi.waitFor(() => expect(matchesAiMessage(OLD_ANSWER)).toBe(true))
    await new Promise((r) => setTimeout(r, 10))
    expect(matchesAiMessage(OTHER_ANSWER)).toBe(false)
  })
  it('retries a failed load, so a network blip at reload does not turn an Ask AI paste external', async () => {
    vi.useFakeTimers()
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++
      if (calls === 1) throw new TypeError('network down')
      if (calls === 2) return new Response('busy', { status: 503 })
      return transcript(OLD_ANSWER)
    }))
    render('s1')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(calls).toBe(3)
    expect(matchesAiMessage(OLD_ANSWER)).toBe(true)
  })
  it('a load that hangs is abandoned after 10 s and retried', async () => {
    vi.useFakeTimers()
    const signals: AbortSignal[] = []
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => {
      signals.push(init.signal!)
      if (signals.length > 1) return Promise.resolve(transcript(OLD_ANSWER))
      return new Promise<Response>((_ok, fail) => init.signal!.addEventListener('abort', () => fail(new DOMException('aborted', 'AbortError'))))
    }))
    render('s1')
    await vi.advanceTimersByTimeAsync(9_000)
    expect(signals).toHaveLength(1)
    expect(matchesAiMessage(OLD_ANSWER)).toBe(false)
    await vi.advanceTimersByTimeAsync(4_000) // 10 s timeout + 2 s first retry wait
    expect(signals[0].aborted).toBe(true)
    expect(signals).toHaveLength(2)
    expect(matchesAiMessage(OLD_ANSWER)).toBe(true)
  })
  it('leaving the session aborts the load in flight', async () => {
    let signal!: AbortSignal
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => { signal = init.signal!; return new Promise<Response>(() => {}) }))
    render('s1')
    h.effects.forEach((e) => e.cleanup?.()); h.effects = []
    expect(signal.aborted).toBe(true)
  })
  it('stops retrying once the page leaves the session, and never on a refusal', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn(async () => { throw new TypeError('network down') })
    vi.stubGlobal('fetch', fetch)
    render('s1')
    await vi.advanceTimersByTimeAsync(1)
    h.effects.forEach((e) => e.cleanup?.()); h.effects = []
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetch).toHaveBeenCalledTimes(1)

    const refused = vi.fn(async () => new Response('forbidden', { status: 403 }))
    vi.stubGlobal('fetch', refused)
    render('s2')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(refused).toHaveBeenCalledTimes(1)
  })
})

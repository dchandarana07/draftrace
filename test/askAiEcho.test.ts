/** Item 36 is annotate-only: an Ask AI answer that repeats text from the
 *  student's own question is still Ask AI text for the recorder (never an
 *  outside paste), exactly as before the echo check existed. The instructor
 *  report notes the repeat instead (interactionAlignStepEcho.test.ts). Also
 *  the registry load retrying a failed request (item 39, library side). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { echoOfQuestion } from '../src/lib/aiTextMatch'
import {
  clearAiMessages,
  loadAiTranscript,
  matchesAiMessage,
  registerAiMessage,
  registerAiTranscript,
} from '../src/lib/aiSourceRegistry'

const EXT = 'The Treaty of Westphalia in 1648 established the modern principle of state sovereignty, ending decades of religious war across Europe.'
const ECHO_Q = `Can you repeat this paragraph back to me exactly so I can check it reads well? ${EXT}`
const ECHO_A = `Sure, here it is: ${EXT} It reads clearly.`

const tx = (...pairs: Array<[string, string]>) => pairs.flatMap(([q, a], i) => [
  { id: `q${i}`, role: 'user', content: q },
  { id: `a${i}`, role: 'assistant', content: a },
])

beforeEach(() => clearAiMessages())
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); clearAiMessages() })

describe('the recorder does not recategorise echoes of the student’s own question', () => {
  it('an honest copy of a suggested sentence that quotes the student’s own words stays Ask AI text', () => {
    const q = 'Is this sentence clear? The industrial revolution changed how ordinary people worked because factories replaced the small family workshops in many English towns.'
    const sug = 'The industrial revolution changed how ordinary people worked as factories replaced the small family workshops in many English towns.'
    const a = `Mostly. You could tighten the link between cause and effect, for example: "${sug}" Think about whether "ordinary people" needs a more specific group.`
    registerAiTranscript(tx([q, a]))
    // The report would call this an echo; the recorder must not mark it red.
    expect(echoOfQuestion(sug, [q])).not.toBeNull()
    expect(matchesAiMessage(sug)).toBe(true)
    expect(matchesAiMessage('The industrial revolution changed how ordinary people worked as factories replaced the')).toBe(true)
  })
  it('an answer that repeats the question back is matched like any other answer (saved transcript)', () => {
    registerAiTranscript(tx([ECHO_Q, ECHO_A]))
    expect(matchesAiMessage(EXT)).toBe(true)
    expect(matchesAiMessage(ECHO_A)).toBe(true)
  })
  it('the same through the live panel', () => {
    registerAiMessage(ECHO_A)
    expect(matchesAiMessage(EXT)).toBe(true)
  })
  it('questions in a saved transcript are never Ask AI text', () => {
    registerAiTranscript(tx(['A question the student typed themselves, long enough to match.', 'An answer about something else entirely.']))
    expect(matchesAiMessage('A question the student typed themselves, long enough to match.')).toBe(false)
    expect(matchesAiMessage('An answer about something else entirely.')).toBe(true)
  })
  it('phrases a question and an answer naturally share do not count as an echo', () => {
    expect(echoOfQuestion('The industrial revolution was a turning point for labour in Britain and beyond.', ['What did the industrial revolution change?'])).toBeNull()
    expect(echoOfQuestion(EXT, [ECHO_Q])).toEqual({ index: 0, share: 1 })
  })
})

describe('registry load shared by the writing page and the quiz (loadAiTranscript)', { timeout: 60_000 }, () => {
  it('retries a failed load, so a paste of a saved answer after a reload is still Ask AI', async () => {
    vi.useFakeTimers()
    const ANSWER = 'A thesis should name a claim someone could reasonably dispute, not just a topic.'
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++
      return calls === 1
        ? new Response('busy', { status: 503 })
        : new Response(JSON.stringify({ messages: [{ role: 'user', content: 'What makes a thesis good?' }, { role: 'assistant', content: ANSWER }] }))
    }))
    const done = loadAiTranscript('s1')
    await vi.advanceTimersByTimeAsync(3_000)
    await done
    expect(calls).toBe(2)
    expect(matchesAiMessage(ANSWER)).toBe(true)
  })
  it('stops once the doc is switched, and registers nothing for the old doc', async () => {
    vi.useFakeTimers()
    let cancelled = false
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async () => { calls++; return new Response('busy', { status: 503 }) }))
    const done = loadAiTranscript('s1', { isCancelled: () => cancelled })
    await vi.advanceTimersByTimeAsync(1_000)
    cancelled = true
    await vi.advanceTimersByTimeAsync(60_000)
    await done
    expect(calls).toBe(1)
  })
  it('does not retry a refusal', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn(async () => new Response('forbidden', { status: 403 }))
    vi.stubGlobal('fetch', fetch)
    const done = loadAiTranscript('s1')
    await vi.advanceTimersByTimeAsync(60_000)
    await done
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

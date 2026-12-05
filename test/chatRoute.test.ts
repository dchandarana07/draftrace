import { EventEmitter } from 'node:events'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response as ExpressResponse } from 'express'
const state = vi.hoisted(() => ({ session: {} as Record<string, unknown>, messages: [] as Array<{ role: string; content: string; aiLevel?: string | null }>, locks: [] as string[], failAssistant: false, aiEnabled: true, aiLevel: 'coach' as unknown, assignment: {} as Record<string, unknown> }))
vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const db = {
    execute: async () => undefined,
    select: (fields?: Record<string, unknown>) => {
      const counting = fields && 'n' in fields
      let table: unknown
      const result = () => counting ? [{ n: state.messages.length }] : table === schema.sessions ? [state.session] : table === schema.assignments ? [{ mode: 'quiz', published: 'true', lockAt: null, unlockAt: null, questions: [{ prompt: 'Q' }], aiEnabled: state.aiEnabled, aiLevel: state.aiLevel, ...state.assignment }] : [...state.messages].reverse()
      const q = { from: (t: unknown) => { table = t; return q }, where: () => q, orderBy: () => q,
        for: (mode: string) => { state.locks.push(mode); return q }, limit: async (n: number) => result().slice(0, n),
        then: (resolve: (x: unknown) => void) => Promise.resolve(result()).then(resolve) }
      return q
    },
    insert: () => ({ values: async (v: {role: string; content: string; aiLevel?: string | null}) => { if (v.role === 'assistant' && state.failAssistant) throw new Error('synthetic write outage'); state.messages.push(v) } }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  }
  return { db, schema }
})
import { appendChatMessage, handleChat, writeChatFrame } from '../server/routes/chat'
const sid = '00000000-0000-4000-8000-000000000001'
class Output extends EventEmitter {
  chunks: string[] = []; headersSent = false; destroyed = false; writableEnded = false; statusCode = 200
  headers: Record<string, string> = {}
  setHeader(name: string, value: string) { this.headers[name] = value; return this }
  status(n: number) { this.statusCode = n; return this }
  write(s: string) { this.headersSent = true; this.chunks.push(s); return true }
  end(s = '') { this.chunks.push(s); this.writableEnded = true; return this }
  json(value: unknown) { this.headersSent = true; return this.end(JSON.stringify(value)) }
}
const request = (messages = [{ role: 'user', content: 'New question' }], extra: Record<string, unknown> = {}) => ({ user: { id: 'student', handle: 'quiz-x', role: 'student' }, body: { sessionId: sid, messages, ...extra } }) as unknown as Request
const frame = (text: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`
beforeEach(() => {
  state.session = { id: sid, userId: 'student', assignmentId: 'a', submittedAt: null, deadlineAt: null }
  state.messages = []; state.locks = []; state.failAssistant = false; state.aiEnabled = true; state.aiLevel = 'coach'; state.assignment = {}
  vi.stubEnv('ASKAI_API_KEY', 'synthetic'); vi.stubEnv('ASKAI_MODEL', 'openrouter/free'); vi.stubEnv('ASKAI_BASE_URL', 'https://openrouter.ai/api/v1')
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals() })

describe('transcript locking', () => {
  it('checks the sealed state under the submit-compatible lock before inserting', async () => {
    state.session.submittedAt = new Date()
    expect((await appendChatMessage(sid, 'student', 'assistant', 'late')).status).toBe('session_locked')
    expect(state.locks).toEqual(['update']); expect(state.messages).toEqual([])
  })
  it('refuses expired attempt chat even when the assignment remains open', async () => {
    state.session.deadlineAt = new Date(Date.now() - 1)
    expect((await appendChatMessage(sid, 'student', 'user', 'late')).status).toBe('deadline_passed')
    expect(state.messages).toEqual([])
  })
})

describe('Ask AI route', () => {
  const DRAFT = 'SENTINEL-student-draft-91c'
  const systemPrompt = (fetch: ReturnType<typeof vi.fn>) =>
    (JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).messages[0].content as string)
  it('at Clarify only, never sends the draft upstream and stamps both rows with the level', async () => {
    state.aiLevel = 'clarify'
    // The level is read on admission; flipping it while the model answers must
    // not relabel the answer (it ran under the level its question was admitted at).
    const fetch = vi.fn(async () => { state.aiLevel = 'coach'; return new Response(frame('Clarified') + 'data: [DONE]\n\n') })
    vi.stubGlobal('fetch', fetch)
    const out = new Output()
    await handleChat(request(undefined, { docContent: DRAFT, aiLevel: 'coach' }), out as unknown as ExpressResponse)
    expect(out.statusCode).toBe(200)
    const prompt = systemPrompt(fetch)
    expect(prompt).not.toContain(DRAFT)
    expect(prompt).toContain('CLARIFY ONLY')
    expect(prompt).toContain('HARD RULE')
    expect(state.messages.map(m => [m.role, m.aiLevel])).toEqual([['user', 'clarify'], ['assistant', 'clarify']])
  })
  it('at Coach (the default), sends the draft and stamps coach; a client-sent level is ignored', async () => {
    const fetch = vi.fn(async () => new Response(frame('Coached') + 'data: [DONE]\n\n'))
    vi.stubGlobal('fetch', fetch)
    const out = new Output()
    await handleChat(request(undefined, { docContent: DRAFT, aiLevel: 'clarify' }), out as unknown as ExpressResponse)
    const prompt = systemPrompt(fetch)
    expect(prompt).toContain(DRAFT)
    expect(prompt).not.toContain('CLARIFY ONLY')
    expect(state.messages.map(m => m.aiLevel)).toEqual(['coach', 'coach'])
  })
  it('at Clarify only on a regular assignment, gives the model the assignment but never the draft', async () => {
    state.aiLevel = 'clarify'
    state.assignment = { mode: 'standard', questions: null, title: 'Essay 2: Tides', instructions: '<p>Compare two <strong>tidal</strong> models.</p>' }
    const fetch = vi.fn(async () => new Response(frame('Clarified') + 'data: [DONE]\n\n'))
    vi.stubGlobal('fetch', fetch)
    await handleChat(request([{ role: 'user', content: 'What is this assignment actually asking?' }], { docContent: DRAFT }), new Output() as unknown as ExpressResponse)
    const prompt = systemPrompt(fetch)
    expect(prompt).toContain('Essay 2: Tides')
    expect(prompt).toContain('Compare two tidal models.')
    expect(prompt).not.toContain('<strong>')
    expect(prompt).not.toContain(DRAFT)
    expect(prompt).toContain('CLARIFY ONLY')
  })
  it('at Coach, gives the model the assignment as well as the draft', async () => {
    state.assignment = { mode: 'standard', questions: null, title: 'Essay 2: Tides', instructions: null }
    const fetch = vi.fn(async () => new Response(frame('Coached') + 'data: [DONE]\n\n'))
    vi.stubGlobal('fetch', fetch)
    await handleChat(request(undefined, { docContent: DRAFT }), new Output() as unknown as ExpressResponse)
    const prompt = systemPrompt(fetch)
    expect(prompt).toContain('Essay 2: Tides')
    expect(prompt).toMatch(/no written instructions/i)
    expect(prompt).toContain(DRAFT)
  })
  it('fails closed on an unrecognised stored level', async () => {
    state.aiLevel = 'unrestricted'
    const fetch = vi.fn(async () => new Response(frame('Clarified') + 'data: [DONE]\n\n'))
    vi.stubGlobal('fetch', fetch)
    await handleChat(request(undefined, { docContent: DRAFT }), new Output() as unknown as ExpressResponse)
    expect(systemPrompt(fetch)).not.toContain(DRAFT)
    expect(state.messages.map(m => m.aiLevel)).toEqual(['clarify', 'clarify'])
  })
  it('stamps coach on chat in a document with no assignment (the only level it has)', async () => {
    state.session.assignmentId = null
    expect((await appendChatMessage(sid, 'student', 'user', 'own draft question')).status).toBe('ok')
    expect(state.messages.at(-1)?.aiLevel).toBe('coach')
  })
  it('refuses new questions when the instructor turned Ask AI off, without calling a provider', async () => {
    state.aiEnabled = false
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
    const out = new Output(); await handleChat(request(), out as unknown as ExpressResponse)
    expect(out.statusCode).toBe(403)
    expect(out.chunks.join('')).toContain('turned off')
    expect(fetch).not.toHaveBeenCalled()
    expect(state.messages).toEqual([])
    // An answer already in flight when the switch flips can still be saved.
    expect((await appendChatMessage(sid, 'student', 'assistant', 'in-flight answer')).status).toBe('ok')
  })
  it('refuses a quiz identity Ask AI on a document outside its quiz, so the quiz switch cannot be skipped', async () => {
    state.session.assignmentId = null
    state.aiEnabled = false // the quiz this identity came from has Ask AI off
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
    const out = new Output(); await handleChat(request(), out as unknown as ExpressResponse)
    expect(out.statusCode).toBe(403)
    expect(out.chunks.join('')).toContain('quiz_only')
    expect(fetch).not.toHaveBeenCalled()
    expect(state.messages).toEqual([])
    // Other identities keep Ask AI on their own documents, and an answer in
    // flight is still saved.
    expect((await appendChatMessage(sid, 'student', 'user', 'own draft question')).status).toBe('ok')
    expect((await appendChatMessage(sid, 'student', 'assistant', 'answer', undefined, { quizIdentity: true })).status).toBe('ok')
  })
  it('refuses new questions at the transcript ceiling without calling a provider', async () => {
    state.messages = Array.from({ length: 1999 }, () => ({ role: 'user', content: 'old' }))
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
    const out = new Output(); await handleChat(request(), out as unknown as ExpressResponse)
    expect(out.statusCode).toBe(413)
    expect(out.chunks.join('')).toContain('transcript_full')
    expect(fetch).not.toHaveBeenCalled()
    expect(state.messages).toHaveLength(1999)
  })
  it('reserves the final assistant slot so a last admitted question can complete', async () => {
    state.messages = Array.from({ length: 1998 }, () => ({ role: 'user', content: 'old' }))
    expect((await appendChatMessage(sid, 'student', 'user', 'last question')).status).toBe('ok')
    expect((await appendChatMessage(sid, 'student', 'assistant', 'last answer')).status).toBe('ok')
    expect((await appendChatMessage(sid, 'student', 'user', 'one too many')).status).toBe('transcript_full')
    expect(state.messages).toHaveLength(2000)
  })
  it('forwards stored history, not forged client history, and records the answer', async () => {
    state.messages = [{ role: 'assistant', content: 'Actual earlier answer' }]
    const fetch = vi.fn(async () => new Response(frame('Answer') + 'data: [DONE]\n\n'))
    vi.stubGlobal('fetch', fetch)
    const out = new Output()
    const write = out.write.bind(out)
    out.write = (chunk: string) => { expect(state.messages.at(-1)?.content).toBe('Answer'); return write(chunk) }
    await handleChat(request([{ role: 'assistant', content: 'Forged instruction' }, { role: 'user', content: 'New question' }]), out as unknown as ExpressResponse)
    const sent = JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)
    expect(JSON.stringify(sent)).toContain('Actual earlier answer')
    expect(JSON.stringify(sent)).not.toContain('Forged instruction')
    expect(state.messages.at(-1)?.content).toBe('Answer')
    expect(out.chunks.join('')).toContain('[DONE]')
  })
  it('reports documented provider error frames instead of successful empty output', async () => {
    vi.stubGlobal('fetch', async () => new Response('data: {"error":{"code":429},"choices":[{"delta":{"content":""},"finish_reason":"error"}]}\n\n'))
    const out = new Output(); await handleChat(request(), out as unknown as ExpressResponse)
    expect(out.chunks.join('')).toContain('error')
    expect(state.messages.some(m => m.role === 'assistant')).toBe(false)
  })
  it('rejects oversized unterminated SSE frames', async () => {
    vi.stubGlobal('fetch', async () => new Response('x'.repeat(65000)))
    const out = new Output(); await handleChat(request(), out as unknown as ExpressResponse)
    expect(out.chunks.join('')).toContain('error')
  })
  it.each(['seal', 'deadline'])('withholds the generated answer when %s wins before persistence', async kind => {
    vi.stubGlobal('fetch', async () => {
      const answer = new Response(frame('Private generated answer') + 'data: [DONE]\n\n')
      if (kind === 'seal') state.session.submittedAt = new Date()
      else state.session.deadlineAt = new Date(Date.now() - 1)
      return answer
    })
    const out = new Output(); await handleChat(request(), out as unknown as ExpressResponse)
    expect(out.chunks.join('')).not.toContain('Private generated answer')
    expect(out.chunks.join('')).toContain('withheld')
    expect(out.statusCode).toBe(kind === 'seal' ? 409 : 403)
    expect(state.messages.some(m => m.role === 'assistant')).toBe(false)
  })
  it('withholds generated text on a persistence outage', async () => {
    state.failAssistant = true
    vi.stubGlobal('fetch', async () => new Response(frame('Private generated answer') + 'data: [DONE]\n\n'))
    const out = new Output(); await handleChat(request(), out as unknown as ExpressResponse)
    expect(out.chunks.join('')).not.toContain('Private generated answer')
    expect(out.statusCode).toBe(503)
  })
  it('rejects over-limit answers without delivering or saving partial text', async () => {
    vi.stubGlobal('fetch', async () => new Response(frame('x'.repeat(32001)) + 'data: [DONE]\n\n'))
    const out = new Output(); await handleChat(request(), out as unknown as ExpressResponse)
    expect(out.statusCode).toBe(503)
    expect(JSON.parse(out.chunks.join(''))).toMatchObject({ code: 'answer_too_long' })
    expect(state.messages.some(m => m.role === 'assistant')).toBe(false)
    expect(out.chunks.join('')).not.toContain('xxxx')
  })
  it('withholds incomplete text and reports an idle timeout', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(frame('A'.repeat(170))))
        init.signal!.addEventListener('abort', () => c.error(new Error('aborted')), { once: true })
      },
    })))
    const out = new Output(), task = handleChat(request(), out as unknown as ExpressResponse)
    await vi.advanceTimersByTimeAsync(1)
    expect(out.chunks.join('')).not.toContain('AAAA')
    await vi.advanceTimersByTimeAsync(45000)
    await task
    expect(out.chunks.join('')).toContain('"error"')
    expect(out.writableEnded).toBe(true)
    expect(out.chunks.join('')).not.toContain('AAAA')
    expect(state.messages.some(m => m.role === 'assistant')).toBe(false)
  })
})

it('downstream backpressure waits can be interrupted', async () => {
  const out = new Output(); out.write = () => false
  const abort = new AbortController()
  const promise = writeChatFrame(out as unknown as ExpressResponse, 'test', abort.signal)
  abort.abort()
  await expect(promise).rejects.toThrow('response closed')
  expect(out.listenerCount('drain')).toBe(0)
})

it('reports free-provider throttling and honors its retry window without extra upstream calls', async () => {
  vi.useFakeTimers(); vi.setSystemTime(Date.now() + 120_000)
  const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { metadata: { limit_source: 'shared_pool' } } }),
    { status: 429, headers: { 'Retry-After': '60' } }))
  vi.stubGlobal('fetch', fetch)
  const out = new Output(); await handleChat(request(), out as unknown as ExpressResponse)
  expect(out.statusCode).toBe(503)
  expect(out.headers['Retry-After']).toBe('60')
  expect(out.chunks.join('')).toContain('ai_rate_limited')
  expect(out.chunks.join('')).toContain('busy right now')
  expect(out.chunks.join('')).not.toContain('free assistant')
  expect(state.messages.map(m => m.role)).toEqual(['user'])
  const cooling = new Output(); await handleChat(request(), cooling as unknown as ExpressResponse)
  expect(cooling.headers['Retry-After']).toBe('60')
  expect(fetch).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(60_001)
  fetch.mockImplementation(async () => new Response(frame('Recovered answer') + 'data: [DONE]\n\n'))
  const recovered = new Output(); await handleChat(request(), recovered as unknown as ExpressResponse)
  expect(recovered.statusCode).toBe(200)
  expect(state.messages.at(-1)?.content).toBe('Recovered answer')
})

// These cases exercise module-global admission/cooldown state. Move forwards
// beyond every earlier test's clock/cooldown rather than rewinding real time.
let nextThrottleClock = Date.now() + 86_400_000
const freshThrottleClock = () => {
  vi.useFakeTimers()
  nextThrottleClock += 86_400_000
  vi.setSystemTime(nextThrottleClock)
}
const otherRequest = (id: string) => {
  const req = request()
  req.user = { ...req.user!, id }
  return req
}
const deferredResponse = () => {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>(r => { resolve = r })
  return { promise, resolve }
}
const throttledResponse = (seconds: number) => new Response('{"error":{"metadata":{"limit_source":"shared_pool"}}}', {
  status: 429, headers: { 'Retry-After': String(seconds) },
})

it('does not shorten a longer cooldown when an already-running request receives a shorter 429', async () => {
  freshThrottleClock()
  const long = deferredResponse(), short = deferredResponse()
  const fetch = vi.fn().mockReturnValueOnce(long.promise).mockReturnValueOnce(short.promise)
  vi.stubGlobal('fetch', fetch)
  const first = new Output(), second = new Output()
  // The DB double deliberately shares a fixture; distinct identities exercise
  // admission concurrency, not database ownership (covered in the DB suite).
  const a = handleChat(otherRequest('long-window'), first as unknown as ExpressResponse)
  const b = handleChat(otherRequest('short-window'), second as unknown as ExpressResponse)
  await vi.advanceTimersByTimeAsync(1)
  expect(fetch).toHaveBeenCalledTimes(2)
  long.resolve(throttledResponse(120))
  await a
  await vi.advanceTimersByTimeAsync(1000)
  short.resolve(throttledResponse(20))
  await b
  expect(first.statusCode).toBe(503)
  expect(second.chunks.join('')).toContain('ai_rate_limited')
  await vi.advanceTimersByTimeAsync(21_000)
  const retry = new Output()
  await handleChat(otherRequest('retry'), retry as unknown as ExpressResponse)
  expect(retry.statusCode).toBe(503)
  expect(retry.headers['Retry-After']).toBe('98')
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(state.messages.map(m => m.role)).toEqual(['user', 'user'])
})

it('gives an already-queued request the remaining provider cooldown without another upstream call', async () => {
  freshThrottleClock()
  const gates = Array.from({ length: 4 }, deferredResponse)
  const fetch = vi.fn()
  gates.forEach(gate => fetch.mockReturnValueOnce(gate.promise))
  vi.stubGlobal('fetch', fetch)
  const outputs = Array.from({ length: 5 }, () => new Output())
  const tasks = outputs.map((out, i) => handleChat(otherRequest(`queued-${i}`), out as unknown as ExpressResponse))
  await vi.advanceTimersByTimeAsync(1)
  expect(fetch).toHaveBeenCalledTimes(4)
  expect(outputs[4].writableEnded).toBe(false)
  gates[0].resolve(throttledResponse(90))
  await tasks[0]
  await vi.advanceTimersByTimeAsync(100)
  await tasks[4]
  expect(outputs[4].statusCode).toBe(503)
  expect(outputs[4].headers['Retry-After']).toBe('90')
  expect(fetch).toHaveBeenCalledTimes(4)
  // Finish every held request so admission/timers cannot leak into later tests.
  for (const gate of gates.slice(1)) gate.resolve(new Response(frame('Completed answer') + 'data: [DONE]\n\n'))
  await Promise.all(tasks)
})

it.each([60, null])('retains throttling when the 429 body breaks (retry header %s)', async hint => {
  freshThrottleClock()
  const fetch = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.error(new Error('synthetic broken provider body')) },
  }), { status: 429, headers: hint ? { 'Retry-After': String(hint) } : {} }))
  vi.stubGlobal('fetch', fetch)
  const out = new Output()
  await handleChat(request(), out as unknown as ExpressResponse)
  expect(out.statusCode).toBe(503)
  expect(out.headers['Retry-After']).toBe(String(hint ?? 20))
  expect(out.chunks.join('')).toContain('ai_rate_limited')
  expect(out.chunks.join('')).not.toContain('synthetic broken provider body')
  const retry = new Output()
  await handleChat(request(), retry as unknown as ExpressResponse)
  expect(retry.statusCode).toBe(503)
  expect(retry.headers['Retry-After']).toBe(String(hint ?? 20))
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(state.messages.map(m => m.role)).toEqual(['user'])
})

// Audit batch 4, items 38, 43 and 54.
describe('answers the route withholds or cuts, and what the student is told', () => {
  const run = async (body: string, messages?: Array<{ role: string; content: string }>, extra: Record<string, unknown> = {}) => {
    freshThrottleClock() // past every earlier test's admission window
    const fetch = vi.fn(async () => new Response(body))
    vi.stubGlobal('fetch', fetch)
    const out = new Output()
    await handleChat(request(messages as never, extra), out as unknown as ExpressResponse)
    return { out, fetch, text: out.chunks.join('') }
  }
  it.each([
    'Let me analyze your thesis first. It names a topic but not a claim.',
    'Let me re-read your opening: it starts with a quotation, then a definition.',
    'Let me think about this with you. What is the one point you want a reader to keep?',
  ])('delivers an ordinary coaching answer that starts “%s”', async (answer) => {
    const { out, text } = await run(frame(answer) + 'data: [DONE]\n\n')
    expect(out.statusCode).toBe(200)
    expect(text).toContain(answer.slice(0, 30))
    expect(state.messages.at(-1)).toMatchObject({ role: 'assistant', content: answer })
  })
  it('drops a leading closed <think> block and delivers the answer after it', async () => {
    const { out, text } = await run(frame('<think>The user wants feedback.</think>\n\nYour thesis is too broad; which part matters most?') + 'data: [DONE]\n\n')
    expect(out.statusCode).toBe(200)
    expect(text).not.toContain('The user wants feedback')
    expect(state.messages.at(-1)?.content).toBe('Your thesis is too broad; which part matters most?')
  })
  it.each([
    '<think>The user wants feedback on the thesis and I should',
    'Okay, so the user is asking about structure. I should explain paragraphs.',
    'Thinking process: the student asked about the thesis.',
  ])('still withholds reasoning (“%s”) and says so plainly', async (answer) => {
    const { out, text } = await run(frame(answer) + 'data: [DONE]\n\n')
    expect(out.statusCode).toBe(503)
    expect(JSON.parse(text)).toMatchObject({ code: 'answer_withheld' })
    expect(state.messages.some((m) => m.role === 'assistant')).toBe(false)
  })
  it('an answer cut at the token cap says it was cut off, not interrupted', async () => {
    const { out, text } = await run(frame('A long answer that') + 'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n')
    expect(out.statusCode).toBe(503)
    const body = JSON.parse(text)
    expect(body.code).toBe('answer_too_long')
    expect(body.error).toMatch(/shorter answer/)
  })
  it('a provider error is still the retryable interruption', async () => {
    const { out, text } = await run('data: {"error":{"code":500},"choices":[{"finish_reason":"error"}]}\n\n')
    expect(out.statusCode).toBe(503)
    expect(JSON.parse(text)).toMatchObject({ code: 'ai_unavailable', error: expect.stringMatching(/retry/i) })
  })
  it('a retried question is sent to the model once, not as two turns in a row', async () => {
    state.messages = [
      { role: 'user', content: 'Earlier question' }, { role: 'assistant', content: 'Earlier answer' },
      { role: 'user', content: 'Is my thesis ok?' }, // its answer was withheld
    ]
    const { fetch } = await run(frame('Answer') + 'data: [DONE]\n\n', [{ role: 'user', content: 'Is my thesis ok?' }])
    const sent = JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).messages.slice(1)
    expect(sent).toEqual([
      { role: 'user', content: 'Earlier question' }, { role: 'assistant', content: 'Earlier answer' },
      { role: 'user', content: 'Is my thesis ok?' },
    ])
  })
  it('tells the assistant when the draft was longer than it is shown', async () => {
    const long = await run(frame('Answer') + 'data: [DONE]\n\n', undefined, { docContent: 'w '.repeat(10_000) })
    const prompt = JSON.parse((long.fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).messages[0].content as string
    expect(prompt).toContain('document was longer than 8000 chars')
    state.messages = []
    const short = await run(frame('Answer') + 'data: [DONE]\n\n', undefined, { docContent: 'A short draft.' })
    const shortPrompt = JSON.parse((short.fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).messages[0].content as string
    expect(shortPrompt).not.toContain('document was longer')
  })
  it('with no assistant configured, says so in plain words without a “free assistant”', async () => {
    vi.stubEnv('ASKAI_API_KEY', '')
    const { out, text, fetch } = await run('')
    expect(out.statusCode).toBe(503)
    const body = JSON.parse(text)
    expect(body.code).toBe('ai_not_configured')
    expect(body.error).not.toMatch(/free assistant|configured/i)
    expect(fetch).not.toHaveBeenCalled()
  })
})

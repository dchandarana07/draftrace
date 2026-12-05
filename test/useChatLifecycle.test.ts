import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const h = vi.hoisted(() => ({
  values: [] as any[], refs: [] as any[], effects: [] as any[], si: 0, ri: 0, ei: 0, registered: vi.fn(), transcript: vi.fn(),
}))
vi.mock('react', () => ({
  useCallback: (fn: unknown) => fn,
  useState: (initial: unknown) => {
    const i = h.si++
    if (!(i in h.values)) h.values[i] = initial
    return [h.values[i], (next: any) => { h.values[i] = typeof next === 'function' ? next(h.values[i]) : next }]
  },
  useRef: (initial: unknown) => { const i = h.ri++; return h.refs[i] ??= { current: initial } },
  useEffect: (fn: () => (() => void) | undefined, deps: unknown[]) => {
    const i = h.ei++, old = h.effects[i]
    if (!old || deps.some((d, j) => d !== old.deps[j])) {
      old?.cleanup?.(); h.effects[i] = { deps, cleanup: fn() }
    }
  },
}))
vi.mock('../src/lib/aiSourceRegistry', () => ({ registerAiMessage: h.registered, registerAiTranscript: h.transcript }))
import { useChat } from '../src/hooks/useChat'
const render = (sessionId = 'a') => {
  h.si = h.ri = h.ei = 0
  return useChat({ sessionId, getDocContent: () => '' })
}
const deferred = () => {
  let resolve!: (r: Response) => void
  const promise = new Promise<Response>(r => { resolve = r })
  return { promise, resolve }
}
const answer = (text: string) => new Response(`data: ${JSON.stringify({ text })}\n\ndata: [DONE]\n\n`)
const history = () => new Response(JSON.stringify({ messages: [] }))
beforeEach(() => { h.values = []; h.refs = []; h.effects = []; h.registered.mockClear(); h.transcript.mockClear() })
afterEach(() => { h.effects.forEach(e => e.cleanup?.()); vi.useRealTimers(); vi.unstubAllGlobals() })

it('waits for late history hydration before adding the new turn', async () => {
  const oldHistory = deferred()
  vi.stubGlobal('fetch', (url: string) => url === '/api/chat' ? Promise.resolve(answer('New answer')) : oldHistory.promise)
  const chat = render()
  const pending = chat.send('New question')
  expect(h.values[0]).toEqual([])
  oldHistory.resolve(new Response(JSON.stringify({ messages: [{ id: 'previous', role: 'assistant', content: 'Previous answer' }] })))
  await pending
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(h.values[0].map((m: any) => m.content)).toEqual(['Previous answer', 'New question', 'New answer'])
  expect(h.registered).toHaveBeenCalledWith('New answer')
})
it('aborts a prior session request and ignores its delayed response and registry write', async () => {
  const oldReply = deferred()
  let signal!: AbortSignal
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url !== '/api/chat') return Promise.resolve(history())
    signal = init.signal!; return oldReply.promise
  })
  const chat = render('a')
  const pending = chat.send('Question A')
  await vi.waitFor(() => expect(signal).toBeDefined())
  render('b')
  expect(signal.aborted).toBe(true)
  oldReply.resolve(answer('Wrong session answer'))
  await pending
  expect(h.registered).not.toHaveBeenCalled()
  expect(h.values[0]).toEqual([])
})
it('a stopped request cannot clear a newer request or register its stale answer', async () => {
  const oldReply = deferred(), newReply = deferred()
  let posts = 0
  vi.stubGlobal('fetch', (url: string) => url !== '/api/chat' ? Promise.resolve(history()) : (++posts === 1 ? oldReply.promise : newReply.promise))
  let chat = render()
  const old = chat.send('Old question')
  await vi.waitFor(() => expect(posts).toBe(1))
  chat.stop()
  chat = render()
  const current = chat.send('New question')
  await vi.waitFor(() => expect(posts).toBe(2))
  oldReply.resolve(answer('Old answer'))
  await old
  expect(h.values[1]).toBe(true)
  expect(h.registered).not.toHaveBeenCalled()
  newReply.resolve(answer('New answer'))
  await current
  expect(h.values[1]).toBe(false)
  expect(h.registered).toHaveBeenCalledExactlyOnceWith('New answer')
})

it('surfaces the current session history timeout', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  }))
  render('a')
  await vi.advanceTimersByTimeAsync(10000)
  expect(h.values[2]).toContain('Chat history timed out')
  expect(h.registered).not.toHaveBeenCalled()
})
it('does not surface a stale history cleanup abort in the new session', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => url.endsWith('/b') ? Promise.resolve(history()) : new Promise((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  }))
  render('a')
  render('b')
  await vi.advanceTimersByTimeAsync(10000)
  expect(h.values[2]).toBeNull()
  expect(h.registered).not.toHaveBeenCalled()
})

it('keeps a history timeout visible and does not send a queued question', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  }))
  vi.stubGlobal('fetch', fetch)
  const chat = render('a')
  const pending = chat.send('Waiting question')
  await vi.advanceTimersByTimeAsync(10000)
  await pending
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(h.values[2]).toContain('Chat history timed out')
  expect(h.values[0]).toEqual([])
})

// Audit batch 4, item 37: a failed history load used to make every later
// question vanish without a word (send returned early, the panel had already
// cleared the input, and the error showed only beside existing messages).
it('after a failed history load, sending loads the history again and then sends', async () => {
  const calls: string[] = []
  let historyCalls = 0
  vi.stubGlobal('fetch', (url: string) => {
    calls.push(url)
    if (url === '/api/chat') return Promise.resolve(answer('An answer'))
    return Promise.resolve(++historyCalls === 1 ? new Response('busy', { status: 503 }) : history())
  })
  render()
  await vi.waitFor(() => expect(h.values[2]).toContain('could not be loaded'))
  const sent = await render().send('My carefully typed question')
  expect(sent).toBe(true)
  expect(calls).toEqual(['/api/chat/a', '/api/chat/a', '/api/chat'])
  expect(h.values[0].map((m: any) => m.content)).toEqual(['My carefully typed question', 'An answer'])
  expect(h.values[2]).toBeNull()
})
it('when the history still cannot load, send reports that nothing was sent', async () => {
  const calls: string[] = []
  vi.stubGlobal('fetch', (url: string) => { calls.push(url); return Promise.resolve(new Response('busy', { status: 503 })) })
  render()
  await vi.waitFor(() => expect(h.values[2]).toContain('could not be loaded'))
  const sent = await render().send('My carefully typed question')
  expect(sent).toBe(false)
  expect(calls).not.toContain('/api/chat')
  expect(h.values[0]).toEqual([])
  expect(h.values[2]).toContain('could not be loaded')
})
it('a stop after a failed history load does not make the retry look stale', async () => {
  let historyCalls = 0
  vi.stubGlobal('fetch', (url: string) => url === '/api/chat'
    ? Promise.resolve(answer('An answer'))
    : Promise.resolve(++historyCalls === 1 ? new Response('busy', { status: 503 }) : history()))
  render()
  await vi.waitFor(() => expect(h.values[2]).toContain('could not be loaded'))
  render().stop()
  expect(await render().send('Question after stop')).toBe(true)
  expect(h.values[0].map((m: any) => m.content)).toEqual(['Question after stop', 'An answer'])
})
it('an oversized question is refused visibly and reported as not sent', async () => {
  vi.stubGlobal('fetch', () => Promise.resolve(history()))
  render()
  await new Promise((r) => setTimeout(r, 0))
  expect(await render().send('x'.repeat(20_001))).toBe(false)
  expect(h.values[2]).toContain('20,000')
})
it('exposes the refusal code from the server', async () => {
  vi.stubGlobal('fetch', (url: string) => url === '/api/chat'
    ? Promise.resolve(new Response(JSON.stringify({ error: 'Ask AI is turned off for this assignment.', code: 'ai_disabled' }), { status: 403 }))
    : Promise.resolve(history()))
  render()
  await render().send('Hello there')
  expect(h.values[3]).toBe('ai_disabled')
  expect(h.values[2]).toContain('turned off')
})
it('takes the server’s Ask AI status from the history load', async () => {
  vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ messages: [], ai: { enabled: true, level: 'clarify', available: true } }))))
  render()
  await vi.waitFor(() => expect(h.values[4]).toEqual({ enabled: true, level: 'clarify', available: true }))
})

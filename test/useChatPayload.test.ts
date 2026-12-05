import { beforeEach, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ error: vi.fn(), messages: vi.fn(), streaming: vi.fn(), stateIndex: 0 }))
vi.mock('react', () => ({
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
  useRef: (initial: unknown) => ({ current: initial }),
  useState: () => {
    const index = state.stateIndex++
    if (index === 0) return [Array.from({ length: 300 }, () => ({ role: 'assistant', content: 'old history' })), state.messages]
    if (index === 1) return [false, state.streaming]
    return [null, state.error]
  },
}))
vi.mock('../src/lib/aiSourceRegistry', () => ({ registerAiMessage: vi.fn(), registerAiTranscript: vi.fn() }))
import { useChat } from '../src/hooks/useChat'
beforeEach(() => { state.stateIndex = 0; vi.clearAllMocks() })
it('sends only the new user turn and 8001 draft characters (one past the cap, so the server can tell it was cut) regardless of history size', async () => {
  const fetch = vi.fn(async () => new Response('data: [DONE]\n\n'))
  vi.stubGlobal('fetch', fetch)
  const chat = useChat({ sessionId: 's', getDocContent: () => 'D'.repeat(100000) })
  await chat.send(' New question ')
  const call = fetch.mock.calls[0] as unknown as [string, RequestInit]
  const body = JSON.parse(call[1].body as string)
  expect(body.messages).toEqual([{ role: 'user', content: 'New question' }])
  expect(body.docContent).toHaveLength(8001)
  expect(JSON.stringify(body)).not.toContain('old history')
  vi.unstubAllGlobals()
})
it('rejects oversized new questions visibly instead of silently truncating them', async () => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
  const chat = useChat({ sessionId: 's', getDocContent: () => '' })
  await chat.send('x'.repeat(20001))
  expect(fetch).not.toHaveBeenCalled()
  expect(state.error).toHaveBeenCalledWith(expect.stringContaining('20,000'))
  vi.unstubAllGlobals()
})

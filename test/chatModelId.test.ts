/** Each Ask AI answer records the model that served it. The default
 *  `openrouter/free` is a router that sends each request to one of several
 *  free models, so the configured name does not say what answered; the
 *  provider's frames do (their `model` attribute). Research data must record
 *  the true condition: the served model, or nothing when it is not reported.
 *
 *  Own file (not chatRoute.test.ts): the route's request budget is module
 *  state, and these provider calls would spend the share later tests use. */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response as ExpressResponse } from 'express'

const state = vi.hoisted(() => ({
  session: {} as Record<string, unknown>,
  messages: [] as Array<{ role: string; content: string; aiLevel?: string | null; aiModel?: string | null }>,
}))
vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const db = {
    execute: async () => undefined,
    select: (fields?: Record<string, unknown>) => {
      const counting = fields && 'n' in fields
      let table: unknown
      const result = () => counting ? [{ n: state.messages.length }] : table === schema.sessions ? [state.session]
        : table === schema.assignments ? [{ mode: 'quiz', published: 'true', lockAt: null, unlockAt: null, questions: [{ prompt: 'Q' }], aiEnabled: true, aiLevel: 'coach' }]
        : [...state.messages].reverse()
      const q = { from: (t: unknown) => { table = t; return q }, where: () => q, orderBy: () => q, for: () => q,
        limit: async (n: number) => result().slice(0, n),
        then: (resolve: (x: unknown) => void) => Promise.resolve(result()).then(resolve) }
      return q
    },
    insert: () => ({ values: async (v: { role: string; content: string }) => { state.messages.push(v) } }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  }
  return { db, schema }
})
import { appendChatMessage, handleChat } from '../server/routes/chat'
import * as schema from '../server/db/schema'

const sid = '00000000-0000-4000-8000-000000000001'
class Output extends EventEmitter {
  chunks: string[] = []; headersSent = false; destroyed = false; writableEnded = false; statusCode = 200
  setHeader() { return this }
  status(n: number) { this.statusCode = n; return this }
  write(s: string) { this.headersSent = true; this.chunks.push(s); return true }
  end(s = '') { this.chunks.push(s); this.writableEnded = true; return this }
  json(value: unknown) { this.headersSent = true; return this.end(JSON.stringify(value)) }
}
const request = (extra: Record<string, unknown> = {}) => ({
  user: { id: 'student', handle: 'quiz-x', role: 'student' },
  body: { sessionId: sid, messages: [{ role: 'user', content: 'New question' }], ...extra },
}) as unknown as Request
const data = (v: unknown) => `data: ${JSON.stringify(v)}\n\n`

beforeEach(() => {
  state.session = { id: sid, userId: 'student', assignmentId: 'a', submittedAt: null, deadlineAt: null }
  state.messages = []
  vi.stubEnv('ASKAI_API_KEY', 'synthetic'); vi.stubEnv('ASKAI_MODEL', 'openrouter/free'); vi.stubEnv('ASKAI_BASE_URL', 'https://openrouter.ai/api/v1')
})
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

describe('Ask AI records the served model', { timeout: 60_000 }, () => {
  it('has a nullable chat_messages column for it', () => {
    expect(schema.chatMessages.aiModel.name).toBe('ai_model')
    expect(schema.chatMessages.aiModel.notNull).toBe(false)
  })
  it('stores the model the provider named on the answer row only; a client-sent model is ignored', async () => {
    const served = 'meta-llama/llama-3.3-70b-instruct:free'
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      data({ model: served, choices: [{ delta: { content: 'Coached' } }] }) +
      data({ model: served, choices: [{ delta: {}, finish_reason: 'stop' }] }))))
    const out = new Output()
    await handleChat(request({ model: 'client/forged:free', aiModel: 'client/forged:free' }), out as unknown as ExpressResponse)
    expect(out.statusCode).toBe(200)
    expect(state.messages.map(m => [m.role, m.aiModel ?? null])).toEqual([['user', null], ['assistant', served]])
    // The answer stream carries the answer text only. (The saved transcript,
    // GET /api/chat/:sessionId, returns whole rows, model id included.)
    expect(out.chunks.join('')).not.toContain(served)
  })
  it('stores no model when the provider names none, never the configured openrouter/free alias', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      data({ choices: [{ delta: { content: 'Coached' } }] }) + 'data: [DONE]\n\n')))
    await handleChat(request(), new Output() as unknown as ExpressResponse)
    expect(state.messages.map(m => m.aiModel ?? null)).toEqual([null, null])
  })
  it('a question row never carries a model, even if a caller passes one', async () => {
    await appendChatMessage(sid, 'student', 'user', 'q', undefined, { aiModel: 'x/y:free' })
    await appendChatMessage(sid, 'student', 'assistant', 'a', undefined, { aiModel: 'x/y:free' })
    expect(state.messages.map(m => m.aiModel ?? null)).toEqual([null, 'x/y:free'])
  })
})

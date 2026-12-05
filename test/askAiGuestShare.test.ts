/** Public-demo guests (guest-*) are minted per click with no roster, so
 *  rotating guest cookies must not multiply the per-identity Ask AI share:
 *  every guest counts as one identity. Quiz identities and accounts keep
 *  their own share. Stub DB, synthetic provider. */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NextFunction, Request, Response as ExpressResponse } from 'express'
import { askAiShareKey, GUEST_ASK_AI_SHARE_KEY } from '../server/lib/askAiLimits'

const state = vi.hoisted(() => ({ messages: [] as Array<{ role: string; content: string }>, owner: '' }))
vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const db = {
    execute: async () => undefined,
    select: (fields?: Record<string, unknown>) => {
      const counting = fields && 'n' in fields
      let table: unknown
      const result = () => counting ? [{ n: 0 }]
        : table === schema.sessions ? [{ id: sid, userId: state.owner, assignmentId: null, submittedAt: null, deadlineAt: null }]
        : table === schema.assignments ? []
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
const sid = '00000000-0000-4000-8000-000000000003'

class Output extends EventEmitter {
  chunks: string[] = []; headersSent = false; destroyed = false; writableEnded = false; statusCode = 200
  setHeader() { return this }
  status(n: number) { this.statusCode = n; return this }
  write(s: string) { this.headersSent = true; this.chunks.push(s); return true }
  end(s = '') { this.chunks.push(s); this.writableEnded = true; return this }
  json(v: unknown) { this.headersSent = true; return this.end(JSON.stringify(v)) }
}
const asUser = (id: string, handle: string) => ({ user: { id, handle, role: 'student' }, body: { sessionId: sid, messages: [{ role: 'user', content: 'Q' }] } }) as unknown as Request
const frame = (text: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`

/** Through the real gate, then the real handler (which records the start). */
async function ask(id: string, handle: string) {
  const { askAiUserGate, handleChat } = await import('../server/routes/chat')
  state.owner = id
  const req = asUser(id, handle)
  const out = new Output()
  let passed = false
  askAiUserGate(req, out as unknown as ExpressResponse, (() => { passed = true }) as NextFunction)
  if (passed) await handleChat(req, out as unknown as ExpressResponse)
  return out.statusCode
}

beforeEach(() => {
  vi.resetModules() // a fresh per-identity window for every test
  state.messages = []
  vi.stubEnv('ASKAI_API_KEY', 'synthetic'); vi.stubEnv('ASKAI_MODEL', 'openrouter/free'); vi.stubEnv('ASKAI_BASE_URL', 'https://openrouter.ai/api/v1')
  vi.stubGlobal('fetch', async () => new Response(frame('Answer') + 'data: [DONE]\n\n'))
})
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

describe('demo guests share one Ask AI share', { timeout: 60_000 }, () => {
  it('keys every guest-* handle to the pool and everyone else to their own id', () => {
    expect(askAiShareKey({ id: 'g1', handle: 'guest-aaaa' })).toBe(GUEST_ASK_AI_SHARE_KEY)
    expect(askAiShareKey({ id: 'g2', handle: 'guest-bbbb' })).toBe(GUEST_ASK_AI_SHARE_KEY)
    expect(askAiShareKey({ id: 'q1', handle: 'quiz-cccc' })).toBe('q1')
    expect(askAiShareKey({ id: 'i1', handle: 'instr_dddd' })).toBe('i1')
  })

  it('a fresh guest cookie gets no new share, while a signed-in student is untouched', async () => {
    // Default global budget 12/min, so one share is 4 provider starts.
    for (let i = 0; i < 4; i++) expect(await ask(`guest-user-${i}`, `guest-${i}`)).toBe(200)
    // Minting a fifth guest identity used to buy a whole new share.
    expect(await ask('guest-user-new', 'guest-new')).toBe(429)
    // A signed-in student keeps their own share (a quiz identity here would
    // hit quiz_only first, since this stub session has no assignment).
    expect(await ask('lti-student', 'lti_abc')).toBe(200)
  })

  it('guests firing at the same moment cannot outrun the pool before any start is recorded', async () => {
    // The gate counts recorded provider starts; a start is recorded only once
    // a slot is free. Eight fresh guest cookies at once all used to pass with
    // zero recorded and then take the whole global minute between them.
    let calls = 0
    vi.stubGlobal('fetch', async () => { calls += 1; return new Response(frame('Answer') + 'data: [DONE]\n\n') })
    const codes = await Promise.all(Array.from({ length: 8 }, (_v, i) => ask(`burst-${i}`, `guest-burst-${i}`)))
    expect(calls).toBeLessThanOrEqual(4)
    expect(codes.filter((c) => c === 200).length).toBe(calls)
    // Refused guests are told to retry, never left hanging.
    for (const c of codes) expect([200, 429, 503]).toContain(c)
    // A signed-in student is not held back by the guests.
    expect(await ask('lti-student', 'lti_abc')).toBe(200)
  }, 60_000)
})

/** GET /api/chat/:sessionId is the student's own transcript (also read by the
 *  quiz page's AI-answer registry). It returns the columns the clients use and
 *  nothing added to the table later by accident: the model that served each
 *  answer (ai_model) is research data for instructors and exports, not part
 *  of the student's view. */
import { describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'

const row = {
  id: 'm1', sessionId: '00000000-0000-4000-8000-000000000001', role: 'assistant', content: 'Answer',
  createdAt: new Date(0), aiLevel: 'coach', aiModel: 'meta-llama/llama-3.3-70b-instruct:free',
}
vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const db = {
    select: (fields?: Record<string, unknown>) => {
      let table: unknown
      const project = (r: Record<string, unknown>) => fields ? Object.fromEntries(Object.keys(fields).map((k) => [k, r[k]])) : r
      const result = () => table === schema.sessions
        ? [{ id: row.sessionId, userId: 'student', assignmentId: null }]
        : [project(row)]
      const q = { from: (t: unknown) => { table = t; return q }, where: () => q, orderBy: () => q,
        limit: async () => result() }
      return q
    },
  }
  return { db, schema }
})
vi.mock('../server/lib/assignmentAccess', () => ({ canReadSession: async () => true }))
import router from '../server/routes/chat'

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Function }> } }
const getHistory = () => {
  const layer = (router as unknown as { stack: Layer[] }).stack.find((l) => l.route?.path === '/:sessionId' && l.route.methods.get)
  const stack = layer!.route!.stack
  return stack[stack.length - 1].handle as (req: Request, res: Response) => Promise<void>
}

describe('chat history response', () => {
  it('carries id, role, content, time and level, but not the serving model', async () => {
    let body: { messages: Array<Record<string, unknown>> } | undefined
    const res = { setHeader: () => res, status: () => res, json: (v: typeof body) => { body = v; return res } }
    await getHistory()({ params: { sessionId: row.sessionId }, user: { id: 'student', role: 'student' } } as unknown as Request, res as unknown as Response)
    expect(body?.messages).toHaveLength(1)
    const m = body!.messages[0]
    expect(m).toMatchObject({ id: 'm1', role: 'assistant', content: 'Answer', aiLevel: 'coach' })
    expect(m).toHaveProperty('createdAt')
    expect(m).not.toHaveProperty('aiModel')
  })
  // Audit batch 4, items 44 and 54: the panel takes its wording from what the
  // server enforces, not from the page's assignment list (which can fail).
  it('says what Ask AI the server will allow: switch, level, and whether an assistant is set up', async () => {
    let body: { ai?: Record<string, unknown> } | undefined
    const res = { setHeader: () => res, status: () => res, json: (v: typeof body) => { body = v; return res } }
    vi.stubEnv('ASKAI_API_KEY', '')
    await getHistory()({ params: { sessionId: row.sessionId }, user: { id: 'student', role: 'student' } } as unknown as Request, res as unknown as Response)
    expect(body?.ai).toEqual({ enabled: true, level: 'coach', available: false })
    vi.stubEnv('ASKAI_API_KEY', 'synthetic')
    await getHistory()({ params: { sessionId: row.sessionId }, user: { id: 'student', role: 'student' } } as unknown as Request, res as unknown as Response)
    expect(body?.ai).toMatchObject({ available: true })
    vi.unstubAllEnvs()
  })
})

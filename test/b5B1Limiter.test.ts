/** Batch 5, item 23 (server side): event uploads, opening an assignment and
 *  Submit shared one 300-a-minute budget per user, so a fast typist on a slow
 *  link could use it up with event batches and get a 429 on Submit or on
 *  opening the assignment. Opening and submitting now have their own budget. */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../server/db/client', async () => ({ schema: await import('../server/db/schema'), pool: {}, db: {} }))

type Handle = (req: unknown, res: unknown, next: (err?: unknown) => void) => unknown
type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handle }> } }

function fakeRes() {
  return {
    statusCode: 200, body: undefined as unknown, headers: {} as Record<string, unknown>, headersSent: false,
    status(n: number) { this.statusCode = n; return this },
    json(b: unknown) { this.body = b; return this },
    send(b: unknown) { this.body = b; return this },
    setHeader(k: string, v: unknown) { this.headers[k] = v },
    getHeader(k: string) { return this.headers[k] },
    append() {}, on() {}, once() {}, end() {},
  }
}

async function hit(mw: Handle, userId: string): Promise<{ passed: boolean; res: ReturnType<typeof fakeRes> }> {
  const req = { user: { id: userId }, ip: '10.0.0.1', method: 'POST', path: '/x', headers: {}, app: { get: () => false } }
  const res = fakeRes()
  let passed = false
  await mw(req, res, () => { passed = true })
  return { passed, res }
}

describe('submit and opening an assignment have their own rate budget', { timeout: 60_000 }, () => {
  it('a user who used up the event budget can still open and submit', async () => {
    const { recorderWriteLimiter, attemptControlLimiter } = await import('../server/lib/ingestQuota')
    const uid = 'typist-1'
    let refused = 0
    for (let i = 0; i < 310; i++) if (!(await hit(recorderWriteLimiter as unknown as Handle, uid)).passed) refused++
    expect(refused).toBe(10) // the event budget is spent
    const open = await hit(attemptControlLimiter as unknown as Handle, uid)
    expect(open.passed).toBe(true)
  })

  it('the new budget still stops a flood, with a calm message', async () => {
    const { attemptControlLimiter } = await import('../server/lib/ingestQuota')
    const uid = 'flood-1'
    let last: Awaited<ReturnType<typeof hit>> | null = null
    for (let i = 0; i < 121; i++) last = await hit(attemptControlLimiter as unknown as Handle, uid)
    expect(last!.passed).toBe(false)
    expect(last!.res.statusCode).toBe(429)
    expect(last!.res.body).toEqual({ error: 'Too many requests right now. Wait a moment, then try again.', code: 'rate_limited' })
  })

  it('the routes use the right budget', async () => {
    const { recorderWriteLimiter, attemptControlLimiter } = await import('../server/lib/ingestQuota')
    const router = (await import('../server/routes/sessions')).default as unknown as { stack: Layer[] }
    const handles = (path: string) => router.stack.find((l) => l.route?.path === path && l.route.methods.post)!.route!.stack.map((s) => s.handle)
    for (const path of ['/', '/assignment/:assignmentId', '/:id/submit']) {
      expect(handles(path)).toContain(attemptControlLimiter)
      expect(handles(path)).not.toContain(recorderWriteLimiter)
    }
    for (const path of ['/:id/events', '/:id/snapshots', '/:id/sources']) {
      expect(handles(path)).toContain(recorderWriteLimiter)
    }
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
const fake = vi.hoisted(() => ({ bytes: 0, calls: 0 }))
vi.mock('../server/db/client', () => ({
  db: { execute: async () => { fake.calls++; return { rows: [{ bytes: String(fake.bytes) }] } } },
}))
import { guestCapacityGuard, maxSessionsFor, resetQuotaCaches } from '../server/lib/ingestQuota'

const req = (handle: string) => ({ user: { id: 'u', handle } }) as unknown as Request
const res = () => ({ setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() })
beforeEach(() => { resetQuotaCaches(); fake.calls = 0 })

describe('ingest quotas', () => {
  it('gives demo guests a handful of documents and real accounts plenty', () => {
    expect(maxSessionsFor(req('guest-abc'))).toBe(5)
    expect(maxSessionsFor(req('quiz-abc'))).toBe(500)
  })
  it('stops guest writes with a RETRYABLE status once the demo database is full, never touching real users', async () => {
    fake.bytes = 3 * 1024 ** 3
    const r = res(), next = vi.fn()
    await guestCapacityGuard(req('guest-abc'), r as unknown as Response, next)
    expect(next).not.toHaveBeenCalled()
    expect(r.status).toHaveBeenCalledWith(503) // the recorder retries 503; 401/403/404/409 would stop it
    const student = vi.fn()
    await guestCapacityGuard(req('quiz-abc'), res() as unknown as Response, student)
    expect(student).toHaveBeenCalledOnce()
  })
  it('caches the size probe', async () => {
    fake.bytes = 10
    for (let i = 0; i < 5; i++) await guestCapacityGuard(req('guest-abc'), res() as unknown as Response, vi.fn())
    expect(fake.calls).toBe(1)
  })
})

import { describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import { refuseCrossSite } from '../server/middleware/sameOrigin'

const run = (method: string, url: string, headers: Record<string, string>) => {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  const req = { method, originalUrl: url, protocol: 'https', get: (h: string) => lower[h.toLowerCase()] ?? (h.toLowerCase() === 'host' ? 'quiz.draftrace.com' : undefined) } as unknown as Request
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() }
  const next = vi.fn()
  refuseCrossSite(req, res as unknown as Response, next)
  return next.mock.calls.length ? 'allowed' : 'refused'
}

describe('cross-site request guard', () => {
  it('allows same-origin browser writes, reads, and header-less scripts', () => {
    expect(run('POST', '/api/sessions/x/events', { 'Sec-Fetch-Site': 'same-origin' })).toBe('allowed')
    expect(run('GET', '/api/instructor/sessions', { 'Sec-Fetch-Site': 'cross-site' })).toBe('allowed')
    expect(run('POST', '/api/sessions', {})).toBe('allowed')
    expect(run('POST', '/api/sessions', { Origin: 'https://quiz.draftrace.com' })).toBe('allowed')
  })
  it('refuses cross-site and same-site-but-other-subdomain writes', () => {
    expect(run('POST', '/api/instructor/accounts', { 'Sec-Fetch-Site': 'cross-site' })).toBe('refused')
    expect(run('POST', '/api/instructor/accounts', { 'Sec-Fetch-Site': 'same-site' })).toBe('refused')
    expect(run('POST', '/api/auth/logout', { Origin: 'https://demo.draftrace.com' })).toBe('refused')
  })
  it('keeps LMS launches open to their cross-site POST', () => {
    expect(run('POST', '/api/lti/launch', { 'Sec-Fetch-Site': 'cross-site' })).toBe('allowed')
    expect(run('POST', '/api/lti13/launch?x=1', { 'Sec-Fetch-Site': 'cross-site' })).toBe('allowed')
  })
})

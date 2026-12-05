/** /api/readiness detail (queue depths, worker state, Ask AI pacing) is for
 *  the admin and for probes from inside the container, never for a client
 *  that merely claims to be local (server/lib/readiness.ts). */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../server/db/client', () => ({ db: {}, schema: {}, pool: {} }))
import { canSeeReadinessDetail, isInContainerProbe } from '../server/lib/readiness'

const req = (remoteAddress: string, headers: Record<string, string> = {}, user?: object) =>
  ({ socket: { remoteAddress }, headers, user }) as unknown as Parameters<typeof canSeeReadinessDetail>[0]

describe('readiness detail', () => {
  it.each(['127.0.0.1', '::1', '::ffff:127.0.0.1'])('a direct loopback probe (%s) sees detail', (ip) => {
    expect(isInContainerProbe(req(ip))).toBe(true)
  })
  it('a forwarded request is remote even when the proxy sits on the same host', () => {
    expect(isInContainerProbe(req('127.0.0.1', { 'x-forwarded-for': '198.51.100.7' }))).toBe(false)
    expect(isInContainerProbe(req('127.0.0.1', { forwarded: 'for=198.51.100.7' }))).toBe(false)
  })
  it('a client cannot claim to be local through X-Forwarded-For', () => {
    expect(canSeeReadinessDetail(req('203.0.113.4', { 'x-forwarded-for': '127.0.0.1' }))).toBe(false)
  })
  it('the admin sees detail from anywhere; other instructors and visitors do not', () => {
    expect(canSeeReadinessDetail(req('203.0.113.4', {}, { handle: 'pilot-instructor', role: 'instructor' }))).toBe(true)
    expect(canSeeReadinessDetail(req('203.0.113.4', {}, { handle: 'instr_x', role: 'instructor' }))).toBe(false)
    expect(canSeeReadinessDetail(req('203.0.113.4'))).toBe(false)
  })
})

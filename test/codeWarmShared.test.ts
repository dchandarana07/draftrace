import { describe, expect, it, vi } from 'vitest'

// The database is never reached: a warm-up of an unknown attempt logs and ends.
vi.mock('../server/db/client', () => ({
  db: { select: () => { throw new Error('no database in this test') } },
  schema: {},
}))

describe('summary warm-ups before a seal', () => {
  it('callers for the same attempt share one warm-up, and a later call starts a new one', async () => {
    const { warmSummary } = await import('../server/lib/codeAttempts')
    const id = '11111111-1111-4111-8111-111111111111'
    const first = warmSummary(id, 10)
    expect(warmSummary(id, 10)).toBe(first)
    expect(warmSummary('22222222-2222-4222-8222-222222222222', 10)).not.toBe(first)
    await first
    const later = warmSummary(id, 10)
    expect(later).not.toBe(first)
    await later
  })

  it('many attempts at once all finish (no warm-up is left waiting for a turn)', async () => {
    const { warmSummary } = await import('../server/lib/codeAttempts')
    const ids = Array.from({ length: 40 }, (_, i) => `33333333-3333-4333-8333-${String(i).padStart(12, '0')}`)
    // Long and short ones mixed: each kind takes its turn, and every one ends.
    await expect(Promise.all(ids.map((id, i) => warmSummary(id, i % 3 ? 10 : 1_000_000)))).resolves.toHaveLength(40)
  })
})

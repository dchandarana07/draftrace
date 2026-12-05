/** syncCourseAssignments records the LTI context Canvas confirmed for the
 *  course on the rows it inserts and on rows that have none, and never
 *  overwrites a row's context. Without a context (the manual sync) it records
 *  none. In-memory db, stubbed Canvas REST. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetStore, store } from './helpers/memoryDb'

vi.hoisted(() => {
  process.env.CANVAS_BASE_URL = 'https://canvas.test'
  process.env.CANVAS_API_TOKEN = 'synthetic-token'
})
vi.mock('../server/db/client', async () => ({
  schema: await import('../server/db/schema'),
  db: (await import('./helpers/memoryDb')).memoryDb,
}))

const listing = [900, 901, 902].map((id) => ({ id, name: `A${id}`, description: null, due_at: null, unlock_at: null, lock_at: null, published: true }))
const row = (id: number) => (store.tables.assignments ?? []).find((a) => a.canvasAssignmentId === id) as Record<string, unknown>

beforeEach(() => {
  resetStore()
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(listing), { status: 200 }))
})

describe('the sync records the confirmed course context', { timeout: 60_000 }, () => {
  it('fills a missing context, keeps an existing one, and records it on new rows', async () => {
    store.tables.assignments = [
      { id: 'kept', title: 'A900', createdBy: 'x', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: 'ctx-KEPT' },
      { id: 'bare', title: 'A901', createdBy: 'x', canvasAssignmentId: 901, canvasCourseId: 101, ltiContextId: null },
    ]
    const { syncCourseAssignments } = await import('../server/lib/canvasSync')
    expect(await syncCourseAssignments(101, 'u', 'ctx-101')).toEqual({ synced: 3, created: 1 })
    expect(row(900).ltiContextId).toBe('ctx-KEPT')
    expect(row(901).ltiContextId).toBe('ctx-101')
    expect(row(902).ltiContextId).toBe('ctx-101')
  })

  it('without a context (the manual sync) records none', async () => {
    const { syncCourseAssignments } = await import('../server/lib/canvasSync')
    await syncCourseAssignments(101, 'u')
    for (const id of [900, 901, 902]) expect(row(id).ltiContextId ?? null).toBeNull()
  })
})

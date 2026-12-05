/** The Canvas sync on a coding assignment: Canvas sends its own title, an
 *  HTML description, availability dates and published state on every sync.
 *  A coding assignment's are set in DraftTrace (plain-text instructions the
 *  workspace shows as text), so the sync keeps them and updates only the
 *  Canvas ids, the due date and a missing context. A writing assignment in the
 *  same listing follows Canvas as before. In-memory db, stubbed Canvas REST. */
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

const due = '2026-12-01T17:00:00Z'
const listing = [900, 901].map((id) => ({
  id, name: `Canvas name ${id}`, description: '<p>Canvas <b>HTML</b></p>', due_at: due,
  unlock_at: '2026-11-20T00:00:00Z', lock_at: '2026-12-02T00:00:00Z', published: true,
}))
const row = (id: string) => (store.tables.assignments ?? []).find((a) => a.id === id) as Record<string, unknown>

beforeEach(() => {
  resetStore()
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(listing), { status: 200 }))
})

describe('the Canvas sync and a coding assignment', { timeout: 60_000 }, () => {
  it('keeps the coding assignment’s own title, instructions, window and publishing; a writing one follows Canvas', async () => {
    const opens = new Date('2026-11-25T09:00:00Z')
    store.tables.assignments = [
      { id: 'code', mode: 'code', title: 'Loops lab', instructions: 'Write a loop.', createdBy: 'x', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null, unlockAt: opens, lockAt: null, published: 'false', dueAt: null },
      { id: 'essay', mode: null, title: 'Old', instructions: null, createdBy: 'x', canvasAssignmentId: 901, canvasCourseId: 101, ltiContextId: null, published: 'false' },
    ]
    const { syncCourseAssignments } = await import('../server/lib/canvasSync')
    expect(await syncCourseAssignments(101, 'u', 'ctx-101')).toEqual({ synced: 2, created: 0 })
    expect(row('code')).toMatchObject({ title: 'Loops lab', instructions: 'Write a loop.', unlockAt: opens, lockAt: null, published: 'false', ltiContextId: 'ctx-101', canvasAssignmentId: 900 })
    expect((row('code').dueAt as Date).toISOString()).toBe(new Date(due).toISOString())
    expect(row('essay')).toMatchObject({ title: 'Canvas name 901', instructions: '<p>Canvas <b>HTML</b></p>', published: 'true', ltiContextId: 'ctx-101' })
  })
})

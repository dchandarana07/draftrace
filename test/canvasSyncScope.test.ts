/**
 * Canvas REST sync must not hand anyone's standalone quiz to a Canvas course
 * (security audit: title-based adoption across owners), and the rows it makes
 * record the user who triggered it as provenance, not "any instructor".
 * In-memory db: see test/helpers/memoryDb.ts.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetStore, store } from './helpers/memoryDb'

vi.hoisted(() => {
  process.env.CANVAS_BASE_URL = 'https://canvas.test'
  process.env.CANVAS_API_TOKEN = 'synthetic-token'
})
vi.mock('../server/db/client', async () => ({
  schema: await import('../server/db/schema'),
  db: (await import('./helpers/memoryDb')).memoryDb,
}))

const canvasList = (rows: Array<{ id: number; name: string }>) =>
  rows.map((r) => ({ description: null, due_at: null, unlock_at: null, lock_at: null, published: true, ...r }))

let fetched: string[] = []
beforeEach(() => {
  resetStore()
  fetched = []
})
afterAll(() => { vi.unstubAllGlobals() })

function stubCanvas(rows: Array<{ id: number; name: string }>) {
  vi.stubGlobal('fetch', async (u: string) => {
    fetched.push(String(u))
    return new Response(JSON.stringify(canvasList(rows)), { status: 200 })
  })
}

describe('syncCourseAssignments', () => {
  it('never adopts a standalone quiz that happens to share a Canvas title', async () => {
    const { syncCourseAssignments } = await import('../server/lib/canvasSync')
    store.tables.assignments = [{ id: 'quiz-1', title: 'Essay 1', createdBy: 'other-instructor', mode: 'quiz', entryToken: 'tok' }]
    stubCanvas([{ id: 900, name: 'Essay 1' }])
    const r = await syncCourseAssignments(101, 'student-who-launched')
    expect(r).toEqual({ synced: 1, created: 1 })
    const quiz = store.tables.assignments.find((a) => a.id === 'quiz-1')!
    expect(quiz.canvasAssignmentId).toBeUndefined()
    expect(quiz.canvasCourseId).toBeUndefined()
    const created = store.tables.assignments.find((a) => a.canvasAssignmentId === 900)!
    expect(created).toMatchObject({ title: 'Essay 1', canvasCourseId: 101, createdBy: 'student-who-launched' })
    expect(fetched).toEqual([expect.stringContaining('/api/v1/courses/101/assignments')])
  })

  it('still adopts a row a launch materialized in the same course before the first sync', async () => {
    const { syncCourseAssignments } = await import('../server/lib/canvasSync')
    store.tables.assignments = [{ id: 'launched', title: 'Essay 2', createdBy: 'student', ltiResourceLinkId: 'rl-2', canvasCourseId: 101 }]
    stubCanvas([{ id: 901, name: 'Essay 2' }])
    expect(await syncCourseAssignments(101, 'teacher')).toEqual({ synced: 1, created: 0 })
    expect(store.tables.assignments).toHaveLength(1)
    expect(store.tables.assignments[0]).toMatchObject({ id: 'launched', canvasAssignmentId: 901 })
  })

  it('a synced assignment starts with Ask AI Off on a server with no AI provider, and keeps an existing row\'s setting', async () => {
    const { syncCourseAssignments } = await import('../server/lib/canvasSync')
    vi.stubEnv('ASKAI_API_KEY', '')
    try {
      store.tables.assignments = [{ id: 'kept', title: 'Essay 3', createdBy: 't', canvasAssignmentId: 903, canvasCourseId: 101, aiEnabled: true }]
      stubCanvas([{ id: 902, name: 'Essay 2' }, { id: 903, name: 'Essay 3' }])
      await syncCourseAssignments(101, 'teacher')
      expect(store.tables.assignments.find((a) => a.canvasAssignmentId === 902)?.aiEnabled).toBe(false)
      expect(store.tables.assignments.find((a) => a.id === 'kept')?.aiEnabled).toBe(true)
    } finally { vi.unstubAllEnvs() }
  })
})

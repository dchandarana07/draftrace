import { beforeEach, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ attempts: false, questions: [{ prompt: 'Original' }], mode: 'quiz', timeLimitMin: 15 as number | null, aiLevel: 'coach', aiEnabled: true, locked: false, selects: 0, changes: [] as unknown[] }))
vi.mock('../server/db/client', async () => ({
  schema: await import('../server/db/schema'),
  db: { transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
    // Each transaction reads the assignment row first, then (maybe) attempts.
    let selects = 0
    state.locked = false
    const tx = {
      select: () => {
        const which = selects++
        state.selects++
        const q = { from: () => q, where: () => q, for: (mode: string) => { expect(mode).toBe('update'); state.locked = true; return q },
          limit: async () => {
            expect(state.locked).toBe(true)
            return which === 0 ? [{ questions: state.questions, mode: state.mode, timeLimitMin: state.timeLimitMin, aiLevel: state.aiLevel, aiEnabled: state.aiEnabled }] : state.attempts ? [{ id: 'any-attempt' }] : []
          } }
        return q
      },
      update: () => ({ set: (out: unknown) => ({ where: () => ({ returning: async () => { expect(state.locked).toBe(true); state.changes.push(out); return [out] } }) }) }),
    }
    return fn(tx)
  } },
}))
import { updateAssignmentConfig } from '../server/lib/assignmentConfig'
beforeEach(() => { state.attempts = false; state.locked = false; state.selects = 0; state.changes = [] })
it('refuses changed questions for ANY attempt, while holding the assignment lock', async () => {
  state.attempts = true
  expect((await updateAssignmentConfig('a', { questions: [{ prompt: 'Replacement' }] })).status).toBe('questions_locked')
  expect(state.changes).toEqual([])
})
it('permits unchanged questions and unrelated availability edits after attempts exist', async () => {
  state.attempts = true
  expect((await updateAssignmentConfig('a', { questions: state.questions, published: 'false' })).status).toBe('ok')
})
it('permits changing questions before the first attempt', async () => {
  expect((await updateAssignmentConfig('a', { questions: [{ prompt: 'New' }] })).status).toBe('ok')
})

it('refuses removing a quiz timer in a sparse PATCH', async () => {
  expect((await updateAssignmentConfig('a', { timeLimitMin: null })).status).toBe('invalid_config')
  expect(state.changes).toEqual([])
})
it('freezes mode as well as prompts once an attempt exists', async () => {
  state.attempts = true
  expect((await updateAssignmentConfig('a', { mode: 'assignment' })).status).toBe('questions_locked')
})

it('freezes a valid changed time limit once an attempt exists', async () => {
  state.attempts = true
  expect((await updateAssignmentConfig('a', { timeLimitMin: 30 })).status).toBe('questions_locked')
  expect(state.changes).toEqual([])
})

it('fixes the Ask AI level once an attempt exists, so every attempt runs under one condition', async () => {
  state.attempts = true
  expect((await updateAssignmentConfig('a', { aiLevel: 'clarify' })).status).toBe('ai_level_locked')
  // Combined with the switch, the whole change is refused (nothing half-applied).
  expect((await updateAssignmentConfig('a', { aiEnabled: true, aiLevel: 'clarify' })).status).toBe('ai_level_locked')
  expect(state.changes).toEqual([])
})
it('keeps the Ask AI off switch live after attempts exist, and accepts the unchanged level', async () => {
  state.attempts = true
  expect((await updateAssignmentConfig('a', { aiEnabled: false })).status).toBe('ok')
  expect((await updateAssignmentConfig('a', { aiEnabled: true, aiLevel: 'coach' })).status).toBe('ok')
  expect(state.changes).toEqual([{ aiEnabled: false }, { aiEnabled: true, aiLevel: 'coach' }])
})
it('permits changing the Ask AI level before the first attempt', async () => {
  expect((await updateAssignmentConfig('a', { aiLevel: 'clarify' })).status).toBe('ok')
})

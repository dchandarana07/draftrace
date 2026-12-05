import { eq } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { storableText } from './requestValidation'

/**
 * The fields the writing routes may still change on a coding assignment
 * (mode 'code'): the ones its own route (routes/code.ts PATCH) also takes from
 * the assignment row, checked the same way there. Everything else (its kind,
 * time limit, questions, Ask AI, word target, blind mode, due date) is that
 * route's or Canvas's, and is refused here.
 */
const CODE_ROW_FIELDS = new Set(['title', 'instructions', 'published', 'unlockAt', 'lockAt'])

/** Attempt creators must take this same assignment row lock before reading
 * questions and inserting a session. No lock is held across external work.
 * The mode is read under that lock, so a row set up as a coding assignment
 * meanwhile (routes/code.ts setup takes the same lock) is never written as a
 * writing one. */
export async function updateAssignmentConfig(id: string, changes: Record<string, unknown>, opts: { instructionsTooLong?: boolean } = {}) {
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(schema.assignments)
      .where(eq(schema.assignments.id, id)).for('update').limit(1)
    if (!current) return { status: 'not_found' as const }
    if (current.mode === 'code') {
      if (Object.keys(changes).some((k) => !CODE_ROW_FIELDS.has(k))) return { status: 'code_assignment' as const }
      // routes/code.ts: instructions are refused past 20,000 characters, not cut.
      if ('instructions' in changes && opts.instructionsTooLong) return { status: 'instructions_too_long' as const }
      const opens = 'unlockAt' in changes ? changes.unlockAt : current.unlockAt
      const closes = 'lockAt' in changes ? changes.lockAt : current.lockAt
      if (opens instanceof Date && closes instanceof Date && closes.getTime() <= opens.getTime()) return { status: 'invalid_window' as const }
      // Stored as routes/code.ts stores them (a NUL cannot be stored in text).
      const stored = { ...changes }
      for (const k of ['title', 'instructions'] as const) if (typeof stored[k] === 'string') stored[k] = storableText(stored[k] as string)
      const [assignment] = await tx.update(schema.assignments).set(stored)
        .where(eq(schema.assignments.id, id)).returning()
      return { status: 'ok' as const, assignment }
    }
    const next = { ...current, ...changes }
    if (next.mode === 'quiz' && (typeof next.timeLimitMin !== 'number' || !Number.isInteger(next.timeLimitMin) || next.timeLimitMin < 1 || next.timeLimitMin > 480)) {
      return { status: 'invalid_config' as const }
    }
    const questionChange = 'questions' in changes && JSON.stringify(changes.questions) !== JSON.stringify(current.questions)
    const modeChange = 'mode' in changes && changes.mode !== current.mode
    const timerChange = 'timeLimitMin' in changes && changes.timeLimitMin !== current.timeLimitMin
    // The Ask AI level is the research condition: fixed once anyone has
    // started, like the questions. The aiEnabled switch is deliberately NOT
    // fixed: an instructor must always be able to turn the assistant off.
    const levelChange = 'aiLevel' in changes && changes.aiLevel !== current.aiLevel
    if (questionChange || modeChange || timerChange || levelChange) {
      const [attempt] = await tx.select({ id: schema.sessions.id }).from(schema.sessions)
        .where(eq(schema.sessions.assignmentId, id)).limit(1)
      if (attempt) return { status: questionChange || modeChange || timerChange ? 'questions_locked' as const : 'ai_level_locked' as const }
    }
    const [assignment] = await tx.update(schema.assignments).set(changes)
      .where(eq(schema.assignments.id, id)).returning()
    return { status: 'ok' as const, assignment }
  })
}

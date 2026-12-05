/**
 * Was this writing attempt (a sessions row) deleted by staff? The writing
 * side's counterpart of codeAttemptDeleted (server/lib/dataDeletion.ts): the
 * deletion audit (data_deletions, scope 'session' or 'assignment') lists the
 * ids it removed. Asked only for an id a request did not find, so a browser
 * that still holds the id of its own deleted attempt is told why it is gone
 * instead of "not found". Ids are random: the answer says nothing a caller
 * did not already hold, and it names no one. Read only.
 */
import { and, inArray, sql } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { isUuid } from './requestValidation'

export const WRITING_ATTEMPT_DELETED = {
  error: 'This attempt was deleted by your instructor or the site administrator, with everything recorded in it.',
  code: 'deleted',
} as const

export async function writingSessionDeleted(sessionId: string): Promise<boolean> {
  if (!isUuid(sessionId)) return false
  const [hit] = await db
    .select({ one: sql<number>`1` })
    .from(schema.dataDeletions)
    .where(and(
      inArray(schema.dataDeletions.scope, ['session', 'assignment']),
      sql`${schema.dataDeletions.sessionIds} @> ${JSON.stringify([sessionId])}::jsonb`,
    ))
    .limit(1)
  return !!hit
}

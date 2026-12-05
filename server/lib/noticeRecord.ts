/**
 * Server side of the data notice: persisting an identity's acknowledgement
 * and stamping a new session with the notice policy that applied to it.
 * The rules themselves are the pure noticeStamp in src/lib/dataNotice.ts.
 */
import { eq } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { NOTICE_VERSION, noticeStamp, type NoticeMode } from '../../src/lib/dataNotice'

type Writer = Pick<typeof db, 'update'>

/** Persist that this identity acknowledged the CURRENT notice version. */
export async function recordNoticeAck(tx: Writer, userId: string) {
  await tx.update(schema.users)
    .set({ noticeVersionAcked: NOTICE_VERSION, noticeAckedAt: new Date() })
    .where(eq(schema.users.id, userId))
}

/**
 * The notice columns for a session INSERT. Call only on the branch that
 * creates a row (never on resume): a stamp describes how the attempt began.
 * Never refuses: a missing acknowledgement is recorded, not enforced, so no
 * student is ever kept from writing by it.
 */
export async function noticeColumnsForNewSession(
  tx: Writer,
  user: { id: string; noticeVersionAcked?: number | null },
  opts: { blind: boolean; requestVersion?: unknown },
): Promise<{ noticeVersion: number; noticeMode: NoticeMode }> {
  const stamp = noticeStamp({ blind: opts.blind, userAckedVersion: user.noticeVersionAcked, requestVersion: opts.requestVersion })
  if (stamp.recordAck) await recordNoticeAck(tx, user.id)
  return { noticeVersion: stamp.noticeVersion, noticeMode: stamp.noticeMode }
}

/**
 * The student data notice (src/lib/dataNotice.ts), per identity.
 *
 *   GET  /api/notice       { version, acknowledgedVersion, acknowledgedAt }
 *   POST /api/notice/ack   { version } — record that THIS identity read it
 *
 * The acknowledgement lives on the users row, not in browser storage, so a
 * shared computer asks every student, and an anonymous quiz identity carries
 * its own record. New sessions are stamped from it (server/lib/noticeRecord);
 * nothing here ever blocks writing.
 */
import { Router } from 'express'
import { requireUser } from '../middleware/currentUser'
import { NOTICE_VERSION } from '../../src/lib/dataNotice'
import { db } from '../db/client'
import { recordNoticeAck } from '../lib/noticeRecord'
import { log } from '../lib/log'

const router = Router()

router.get('/', (req, res) => {
  res.json({
    version: NOTICE_VERSION,
    acknowledgedVersion: req.user?.noticeVersionAcked ?? null,
    acknowledgedAt: req.user?.noticeAckedAt ?? null,
  })
})

router.post('/ack', requireUser, async (req, res) => {
  const version = (req.body ?? {}).version
  if (version !== NOTICE_VERSION) {
    // An outdated page acknowledged a notice that is no longer current: have
    // it show the current text instead of recording agreement to the old one.
    res.status(409).json({ error: 'The data notice has changed. Please reload to read the current version.', code: 'notice_outdated', version: NOTICE_VERSION })
    return
  }
  await recordNoticeAck(db, req.user!.id)
  log.info('notice_ack', { uid: req.user!.id, v: NOTICE_VERSION })
  res.json({ ok: true, version: NOTICE_VERSION })
})

export default router

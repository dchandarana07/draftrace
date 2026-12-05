import { useCallback, useEffect, useState } from 'react'
import { NOTICE_VERSION } from '../lib/dataNotice'
import { dataApi } from '../lib/dataApi'
import { noticeGate } from '../lib/noticeGate'
import { bounded } from '../lib/quizRecovery'

/** A hung request must never leave a student facing a blank workspace. */
const NOTICE_TIMEOUT_MS = 8_000

export type DataNoticeStatus = 'checking' | 'needed' | 'acknowledged' | 'not_applicable'

/**
 * Whether THIS identity still has to see the student data notice. The answer
 * comes from the server (per identity), never from browser storage, so the
 * next student on a shared computer is asked again.
 *
 * Fails open towards showing the notice: if the server cannot be asked, the
 * notice is shown. And never towards locking anyone out: if recording the
 * acknowledgement fails, the student still continues (their new sessions are
 * then stamped "no acknowledgement on record", which is the truth).
 */
export function useDataNotice(user: { id: string; role: string } | null): {
  status: DataNoticeStatus
  acknowledge: () => Promise<void>
} {
  const applies = !!user && user.role === 'student'
  const uid = user?.id ?? null
  const [state, setState] = useState<{ uid: string | null; status: DataNoticeStatus }>({ uid: null, status: 'checking' })

  useEffect(() => {
    if (!applies || !uid) return
    let cancelled = false
    setState({ uid, status: 'checking' })
    bounded(dataApi.notice(), NOTICE_TIMEOUT_MS)
      .then((r) => { if (!cancelled) setState({ uid, status: r.acknowledgedVersion === NOTICE_VERSION ? 'acknowledged' : 'needed' }) })
      .catch(() => { if (!cancelled) setState({ uid, status: 'needed' }) })
    return () => { cancelled = true }
  }, [applies, uid])

  const acknowledge = useCallback(async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await bounded(dataApi.acknowledgeNotice(NOTICE_VERSION), NOTICE_TIMEOUT_MS)
        break
      } catch (err) {
        console.warn('[notice] could not record the acknowledgement', err)
      }
    }
    setState({ uid, status: 'acknowledged' })
  }, [uid])

  // A different identity than the one last checked: still checking.
  const status: DataNoticeStatus = !applies ? 'not_applicable' : state.uid === uid ? state.status : 'checking'
  const settled = status === 'acknowledged' || status === 'not_applicable'
  useEffect(() => {
    if (settled) noticeGate.open()
    else noticeGate.close()
  }, [settled])
  // Leaving the page must not leave the gate shut for the next one.
  useEffect(() => () => noticeGate.open(), [])
  return { status, acknowledge }
}

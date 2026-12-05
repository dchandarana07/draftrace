import { useEffect, useState } from 'react'
import type { Editor, JSONContent } from '@tiptap/react'
import { api } from '../lib/api'
import { db, type DocRecord } from '../db/dexie'
import { archiveLocalCopy, bounded, recoverQuizBase as recoverRecordedDocument } from '../lib/quizRecovery'
import { classifyRecorderStop, closedWithUnsentCopy, CODE_ASSIGNMENT_OPEN_COPY, isAttentionOnly } from '../lib/recorderStopped'
import { serverAskedToWait, serverWaitCopy } from '../lib/studentUx'

/** The assignment closed while this browser still held changes the server
 *  never received: they cannot be sent now (the server refuses writes), so
 *  the open stops here with that said plainly, instead of "check your
 *  internet connection". The rows stay queued under the session: if the
 *  instructor reopens or extends the assignment, the next open sends them. */
/** The server's answer for a writing attempt staff deleted (410 `deleted`,
 *  server/lib/writingDeletion.ts). */
export function isDeletedAttempt(err: unknown): boolean {
  const e = err as { status?: unknown; code?: unknown } | null
  return e?.status === 410 && e?.code === 'deleted'
}
export const DELETED_ATTEMPT_COPY =
  'This attempt was deleted by your instructor or the site administrator, with everything recorded in it. Nothing more can be saved to it.'

class ClosedWithUnsent extends Error {
  constructor(readonly unsent: number, readonly since: number | null) { super('assignment closed with unsent changes') }
}

/** The editor must have one verified session base and one browser writer.
 * Local JSON is retained for recovery, never assumed to be an event checkpoint. */
export function useWorkspaceSession(
  editor: Editor | null,
  doc: DocRecord | undefined,
  releaseBarriers: WeakMap<object, () => Promise<unknown>>,
  onReleaseError: (message: string) => void,
) {
  const [base, setBase] = useState<{ editor: Editor; sid: string; locked: boolean } | null>(null)
  const [issue, setIssue] = useState<string | null>(null)
  const [localCopy, setLocalCopy] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)
  /** Staff deleted this attempt: final, nothing to retry. */
  const [deleted, setDeleted] = useState(false)
  useEffect(() => {
    if (!editor || !doc) return
    // The "local copy" banner is offered only once something is actually wrong
    // (unverifiable, or different from the recorded document) — never while a
    // normal open is still being verified, where it would flash every time.
    setLocalCopy(null)
    setDeleted(false)
    if (!doc.sessionId) {
      editor.setEditable(false)
      setIssue("We couldn't connect this document to the server yet, so writing is paused. Check your internet connection, then retry.")
      return
    }
    const sid = doc.sessionId, key = `workspace-recovery-${doc.id}`
    let cancelled = false, release: (() => void) | undefined
    let waitTimer: number | undefined
    const controller = new AbortController()
    editor.setEditable(false)
    setIssue(null)
    setBase(null)
    const raw = JSON.stringify(doc.content)
    if (!navigator.locks) {
      setLocalCopy(raw)
      setIssue('This browser is too old to keep your writing safe when more than one tab is open. Update it, or use a current version of Chrome, Edge, Firefox or Safari.')
      return
    }
    const timer = window.setTimeout(() => {
      if (cancelled) return
      // Really contended (a normal grant is a microtask): the student is locked
      // out here, so the browser's copy must stay reachable.
      setLocalCopy(raw)
      setIssue('This document is open in another tab or window. Close it there, and writing continues here by itself.')
    }, 1500)
    // Shared with the quiz route: a session is one writer, across both UIs.
    void navigator.locks.request(`quiz-tab-${sid}`, { signal: controller.signal }, async () => {
      window.clearTimeout(timer)
      if (cancelled) return
      setIssue(null)
      try {
        let locked = !!(await bounded(api.getSession(sid), 15_000)).session.submittedAt
        let content: unknown
        if (locked) content = (await bounded(api.getSessionDoc(sid), 20_000)).content
        else {
          try {
            content = await recoverRecordedDocument({
              read: () => db.pending.where('sessionId').equals(sid).sortBy('id'),
              post: events => api.postEvents(sid, events),
              remove: ids => db.pending.bulkDelete(ids),
              doc: () => api.getSessionDoc(sid),
            })
          } catch (err) {
            if (!/^(403|409)/.test((err as Error).message)) throw err
            locked = !!(await bounded(api.getSession(sid), 15_000)).session.submittedAt
            if (!locked) {
              if (classifyRecorderStop(err) !== 'closed') throw err
              // Only edits count as writing that did not reach the server. A
              // tab departure or return recorded after the close (the student
              // left the page open past it) is not writing: with nothing else
              // left, nothing the student wrote is missing, so the server's
              // document opens as usual (the recorder then says the
              // assignment closed). The leftover rows stay queued.
              const rows = (await bounded(db.pending.where('sessionId').equals(sid).sortBy('id')))
                .filter(r => !isAttentionOnly(r.ev))
              if (rows.length > 0) {
                const times = rows.map(r => r.ev?.ts).filter((t): t is number => typeof t === 'number' && Number.isFinite(t))
                throw new ClosedWithUnsent(rows.length, times.length ? times.reduce((a, b) => Math.min(a, b)) : null)
              }
            }
            content = (await bounded(api.getSessionDoc(sid), 20_000)).content
          }
          // The server can seal while its document request is running.
          if ((await bounded(api.getSession(sid), 15_000)).session.submittedAt) {
            locked = true
            content = (await bounded(api.getSessionDoc(sid), 20_000)).content
          }
        }
        if (cancelled) return
        const recorded = editor.schema.nodeFromJSON(content)
        const expected = recorded.toJSON()
        let matchesRecorded = false
        try {
          matchesRecorded = editor.schema.nodeFromJSON(doc.content).eq(recorded)
        } catch { /* Preserve malformed local copies too. */ }
        if (!matchesRecorded) {
          // Preserve the prior local copy before autosave can replace it.
          // Best effort: a full storage must not stop the verified document
          // from opening (the banner below offers the same copy to download).
          archiveLocalCopy(key, raw)
          setLocalCopy(raw)
        } else setLocalCopy(null)
        editor.chain().setMeta('loadRecordedDocument', true).setContent(content as JSONContent, false).run()
        if (JSON.stringify(editor.getJSON()) !== JSON.stringify(expected)) throw new Error('Could not install the recorded document.')
        setBase({ editor, sid, locked })
      } catch (err) {
        const wait = serverAskedToWait(err)
        if (cancelled) { /* switched away */ } else if (isDeletedAttempt(err)) {
          // Said as it is, and final. Nothing is sent anywhere: this
          // browser's queued changes stay keyed to the deleted attempt, so
          // they never reach it or any other, and no copy is offered back.
          setLocalCopy(null)
          setDeleted(true)
          setIssue(DELETED_ATTEMPT_COPY)
        } else if (err instanceof ClosedWithUnsent) {
          setLocalCopy(raw)
          setIssue(closedWithUnsentCopy(err.unsent, err.since))
        } else if (classifyRecorderStop(err) === 'code_assignment') {
          // The assignment became a coding assignment (403 code_assignment): said as it is, with
          // where to go. This browser's copy stays offered, and its queued changes stay queued.
          setLocalCopy(raw)
          setIssue(CODE_ASSIGNMENT_OPEN_COPY)
        } else if (wait) {
          // A rate limit (many reloads in a short time), not a connection
          // problem: say so in the server's words, and open again by itself
          // once the limit has passed. Nothing is wrong with the document.
          setIssue(serverWaitCopy(wait))
          waitTimer = window.setTimeout(() => { if (!cancelled) setRetry(n => n + 1) }, wait.retryMs)
        } else {
          setLocalCopy(raw)
          setIssue("Could not verify your saved work with the server, so writing is paused. Check your internet connection, then retry. A copy kept in this browser is available below.")
        }
      }
      if (!cancelled) await new Promise<void>(resolve => { release = resolve })
    }).catch(() => { /* pending lock aborted when switching documents */ })
    return () => {
      cancelled = true
      editor.setEditable(false)
      window.clearTimeout(timer)
      window.clearTimeout(waitTimer)
      controller.abort()
      const barrier = releaseBarriers.get(editor)
      if (!barrier) release?.()
      else void barrier().then(() => release?.()).catch(() => {
        // Keep the lock on uncertain persistence rather than allowing another
        // tab to build on an incomplete queue. A forced browser termination
        // cannot await this barrier and remains a separate recovery limitation.
        onReleaseError('The previous document could not finish saving its recording. Keep this tab open; its writer lock has been retained.')
      })
    }
    // The captured local copy is a recovery candidate, not a live dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, doc?.id, doc?.sessionId, retry, releaseBarriers, onReleaseError])
  const ready = !!editor && base?.editor === editor && base.sid === doc?.sessionId
  return { ready, locked: ready && base.locked, issue, localCopy, deleted, retry: () => setRetry(n => n + 1) }
}

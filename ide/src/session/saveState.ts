/**
 * What the workspace tells the student when work has not reached the server
 * for a while. The recorder keeps retrying a server that answers with an error
 * that is not about the data (a 5xx, a 429) as "offline", forever; after a
 * minute the student is told plainly, with what to do. DOM-free.
 */
import { clock } from '../../../src/code/format'

/** After this long unsaved, the student is told. */
export const UNSAVED_WARN_MS = 60_000

/** "10:49 PM": the coding pages' one time form (src/code/format.ts). */
const clockText = (ms: number) => clock(ms)

/**
 * The notice for work unsaved since `since`, or null when it is not yet worth one.
 * `failure`: the recorder's last failed send (status null: the server was not reached).
 * `durable`: this browser keeps a copy of unsent work.
 */
export function unsavedNotice(since: number | null, failure: { status: number | null; attempts: number } | null, now: number, durable: boolean): string | null {
  if (since === null || now - since < UNSAVED_WARN_MS) return null
  const why = failure?.status === null || failure === null
    ? 'the server cannot be reached'
    : failure.status === 429
      ? 'the server is busy and asked the workspace to wait'
      : `the server answered with an error (${failure.status})`
  const tries = failure && failure.attempts > 1 ? `, after ${failure.attempts} tries` : ''
  const keep = durable
    ? 'It is kept on this computer and the workspace keeps trying. Keep this tab open, and download a copy of your files if you need to leave.'
    : 'This browser is not keeping a copy, so keep this tab open until it says Saved, and download a copy of your files if you need to leave.'
  return `Your work since ${clockText(since)} has not reached the server: ${why}${tries}. ${keep}`
}

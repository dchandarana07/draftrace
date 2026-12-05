import { bounded } from './quizRecovery'

/** Never seal on a count observed before hydration, or after changing docs. */
export async function drainSubmission(recording: {
  ready: () => Promise<'ready' | 'failed'>
  flushNow: () => Promise<void>
  pendingCount: () => number
}, isCurrent: () => boolean): Promise<void> {
  if (await bounded(recording.ready()) !== 'ready') throw new Error('Could not read your saved recording. Reload before submitting; your local writing has been kept.')
  if (!isCurrent()) throw new Error('The active document changed. Submission was cancelled.')
  for (let attempt = 0; attempt < 4 && recording.pendingCount() > 0; attempt++) {
    await bounded(recording.flushNow(), 20_000)
    if (!isCurrent()) throw new Error('The active document changed. Submission was cancelled.')
    if (recording.pendingCount() > 0) await new Promise(resolve => setTimeout(resolve, 500))
  }
  if (!isCurrent()) throw new Error('The active document changed. Submission was cancelled.')
  if (recording.pendingCount() > 0) throw new Error('Your recording is still waiting to upload. Keep this page open and try Submit again when connected.')
}

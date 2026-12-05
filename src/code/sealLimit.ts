/**
 * Which limit an automatic submission applied: the attempt's own time limit,
 * or the assignment's close, whichever came first among those that had passed
 * when the attempt was sealed. A limit later than the seal never applied (the
 * close may have been moved since), so it is never named. DOM-free.
 */
import { when } from './format'

export type SealLimit = { kind: 'time-limit' | 'close'; at: string } | null

/** How early the server takes the workspace's automatic submit (server/routes/code.ts submit):
 *  the workspace's estimate of the server's clock is not exact. A seal this close before a limit
 *  is that limit's. */
export const AUTO_SUBMIT_SLACK_MS = 5_000

export function sealLimit(deadlineAt: string | null | undefined, lockAt: string | null | undefined, sealedAt: string): SealLimit {
  const seal = new Date(sealedAt).getTime() + AUTO_SUBMIT_SLACK_MS
  const passed = [
    deadlineAt ? { kind: 'time-limit' as const, at: deadlineAt } : null,
    lockAt ? { kind: 'close' as const, at: lockAt } : null,
  ].filter((x): x is NonNullable<typeof x> => x !== null && new Date(x.at).getTime() <= seal)
  if (!passed.length) return null
  return passed.reduce((a, b) => (new Date(b.at).getTime() < new Date(a.at).getTime() ? b : a))
}

/** The chip's words: "Sealed at time limit", "Sealed at close", or "Submitted automatically". */
export function sealChip(l: SealLimit): string {
  return l?.kind === 'time-limit' ? 'Sealed at time limit' : l?.kind === 'close' ? 'Sealed at close' : 'Submitted automatically'
}

/** "time limit ended Fri, Nov 13, 8:30 AM, sealed Fri, Nov 13, 8:48 AM". */
export function sealWords(l: SealLimit, sealedAt: string): string {
  // An automatic submit the server took a few seconds before the limit (AUTO_SUBMIT_SLACK_MS).
  if (l && new Date(sealedAt).getTime() < new Date(l.at).getTime()) {
    return `sealed ${when(sealedAt)}, as the ${l.kind === 'time-limit' ? 'time limit' : 'assignment'} ${l.kind === 'time-limit' ? 'ended' : 'closed'} (${when(l.at)})`
  }
  const limit = l?.kind === 'time-limit' ? `time limit ended ${when(l.at)}, ` : l?.kind === 'close' ? `assignment closed ${when(l.at)}, ` : ''
  return `${limit}sealed ${when(sealedAt)}`
}

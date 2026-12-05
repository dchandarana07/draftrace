/**
 * Roster wording for quiz-link identities that typed the same name
 * (server/lib/sameName.ts). Neutral on purpose: the same name is as likely to
 * be two students who share it, or a dead laptop, as a restarted clock.
 */
import { clock } from './dateFormat'

export type SameName = { others: number; otherStartedAt: string[] }

const time = (iso: string) => clock(iso)

export function sameNameLabel(s: SameName): string {
  return `same name as ${s.others} other${s.others === 1 ? '' : 's'}`
}

export function sameNameExplanation(s: SameName, fmt: (iso: string) => string = time): string {
  const starts = s.otherStartedAt.map(fmt).join(', ')
  const who = s.others === 1 ? 'Another quiz-link entry' : `${s.others} other quiz-link entries`
  return (
    `${who} in this quiz used the same name (started ${starts}). ` +
    'This can be two students who share a name, or one student who started again in another browser ' +
    'or after “Not me”, which starts a new timer. Compare the attempts and their start times before drawing any conclusion.'
  )
}

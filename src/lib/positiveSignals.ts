/**
 * DraftTrace — positive-AI / transparent-process signals.
 *
 * DraftTrace is "more than AI detection": sanctioned, disclosed AI use and cited
 * sources are GOOD, not suspicious. Where the verdict scores the integrity
 * concern (unattributed paste), this surfaces the complementary affirmative
 * picture — the things a student did RIGHT — so a transparent, AI-assisted,
 * well-cited submission reads as honest rather than guilty.
 *
 * Purely derived (client-side) from data already captured: the internal_ai
 * (Ask-AI) and external_attributed (cited paste) composition, the saved Ask-AI
 * chat transcript, the attributed sources, and the truthful pre-submit
 * disclosure. No new persistence.
 */
import type { InstructorReport } from './instructorReport'
import type { SubmissionDisclosure } from './api'

export type PositiveBadge = { key: string; label: string; detail: string }
export type PositiveSignals = { badges: PositiveBadge[] }

export function derivePositiveSignals(
  report: InstructorReport,
  ctx: { chatTurns?: number; sourcesCount?: number; disclosure?: SubmissionDisclosure | null },
): PositiveSignals {
  const pct = (k: string) =>
    Math.round((report.categories.find((c) => c.key === k)?.pct ?? 0) * 100)
  const aiPct = pct('internal_ai')
  const citedPct = pct('external_attributed')
  const chatTurns = ctx.chatTurns ?? 0
  const sourcesCount = ctx.sourcesCount ?? 0
  const badges: PositiveBadge[] = []

  if (aiPct > 0 || chatTurns > 0) {
    badges.push({
      key: 'ai_on_record',
      label: 'AI use is on the record',
      detail:
        aiPct > 0
          ? `${aiPct}% from the in-app assistant${chatTurns > 0 ? ` · ${chatTurns} chat turns saved` : ''}`
          : `${chatTurns} Ask-AI exchange${chatTurns === 1 ? '' : 's'}, full transcript saved`,
    })
  }
  if (citedPct > 0 || sourcesCount > 0) {
    badges.push({
      key: 'sources_cited',
      label: 'Sources cited',
      detail:
        citedPct > 0
          ? `${citedPct}% pasted with an attributed source`
          : `${sourcesCount} source${sourcesCount === 1 ? '' : 's'} attributed`,
    })
  }
  if (ctx.disclosure && !ctx.disclosure.skipped) {
    const parts: string[] = []
    if (ctx.disclosure.usedAI) parts.push('used an AI assistant')
    if (ctx.disclosure.pastedExternal) parts.push('included pasted text')
    if (ctx.disclosure.selfOnly) parts.push('wrote it entirely themselves')
    badges.push({
      key: 'self_disclosed',
      label: 'Self-disclosed before submitting',
      detail: parts.length ? parts.join(' · ') : 'answered the disclosure',
    })
  }
  return { badges }
}

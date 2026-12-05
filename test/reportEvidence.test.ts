/**
 * The instructor report's evidence wording (src/components/reportEvidence.ts):
 * a student moving their own text is not shown as uncited paste, the quiz's
 * own questions are not student paragraphs, an incomplete replay is said so,
 * Ask AI inserts with no saved answer are counted, and the Comparisons tab
 * marks only what the review policy would.
 */
import { describe, expect, it } from 'vitest'
import { EditSim, schema, S1, S2, S3 } from './helpers/editSim'
import { computeProvenance } from '../src/lib/provenance'
import { computeParagraphMetrics } from '../src/lib/paragraphMetrics'
import { templateDoc } from '../src/lib/quizTemplate'
import {
  PROCESS_HELP,
  aiInsertMatches,
  keptAiInsertTs,
  locateInsert,
  paragraphSummary,
  pasteMarkerLabel,
  pasteOutcomes,
  replayNotice,
  studentParagraphs,
  versusConcern,
} from '../src/components/reportEvidence'
import { DEFAULT_POLICY } from '../src/lib/verdict'
import type { Category } from '../src/lib/categories'

const OUTSIDE = 'When the flood finally came in the night the people of the town moved their things to the roof. '

function outcomes(s: EditSim) {
  const prov = computeProvenance(schema, [], s.events)
  return { prov, map: pasteOutcomes(schema, [], s.events, prov) }
}
const pasteIds = (s: EditSim) => s.events.filter((e) => e.source === 'paste' || e.source === 'drop').map((e) => e.id)

describe('paste outcomes', () => {
  it('a cut-and-paste move of the student’s own text is "own", not uncited paste', { timeout: 20_000 }, () => {
    const s = new EditSim()
    s.type(S1 + S2)
    s.type('\nOk. ')
    const p = s.find(S1)
    const moved = s.cut(p, p + S1.length + S2.length)
    s.sel(s.end())
    s.paste(moved)
    const { prov, map } = outcomes(s)
    expect(prov.totals.paste).toBe(0)
    expect(map.get(pasteIds(s)[0])).toBe('own')
    expect(pasteMarkerLabel('own', false, 10)).not.toMatch(/Uncited/)
  })

  it('moving pasted text: the first paste stays "kept", the re-paste is "own" and adds nothing', { timeout: 20_000 }, () => {
    const s = new EditSim()
    s.type(S1)
    s.paste(OUTSIDE)
    const before = computeProvenance(schema, [], s.events).totals.paste
    const p = s.find(OUTSIDE)
    const cut = s.cut(p, p + OUTSIDE.length)
    s.sel(1)
    s.paste(cut)
    const { prov, map } = outcomes(s)
    const [first, second] = pasteIds(s)
    expect(prov.totals.paste).toBe(before)
    expect(map.get(first)).toBe('kept')
    expect(map.get(second)).toBe('own')
  })

  it('an outside paste that stays is "kept"',{ timeout: 20_000 }, () => {
    const s = new EditSim()
    s.type(S1)
    s.paste(OUTSIDE)
    const { map } = outcomes(s)
    expect(map.get(pasteIds(s)[0])).toBe('kept')
  })

  it('an outside paste deleted in full is "deleted", and stays an uncited paste in the label', { timeout: 20_000 }, () => {
    const s = new EditSim()
    s.type(S1)
    s.paste(OUTSIDE)
    s.selectDelete(OUTSIDE.length)
    s.type(S3)
    const { map } = outcomes(s)
    expect(map.get(pasteIds(s)[0])).toBe('deleted')
    expect(pasteMarkerLabel('deleted', false, OUTSIDE.length)).toMatch(/^Uncited paste .*later deleted/)
  })

  it('claims nothing when the replay skipped steps', () => {
    const s = new EditSim()
    s.type(S1)
    s.paste(OUTSIDE)
    const prov = computeProvenance(schema, [], s.events)
    expect(pasteOutcomes(schema, [], s.events, { ...prov, stepsSkipped: 3 }).size).toBe(0)
  })

  it('locates the second of two adjacent uncited pastes by its own characters', { timeout: 20_000 }, () => {
    const s = new EditSim()
    s.type(S1)
    s.paste('First outside passage that is long enough. ')
    s.paste('Second outside passage, also long enough here. ')
    const prov = computeProvenance(schema, [], s.events)
    const second = s.events.filter((e) => e.source === 'paste')[1]
    const at = locateInsert(prov.liveMetas, second.ts)
    expect(at).not.toBeNull()
    expect(prov.finalDoc.textBetween(at!.from, at!.to)).toBe('Second outside passage, also long enough here. ')
  })
})

describe('quiz prompts are not student paragraphs', () => {
  it('drops the two question blocks and keeps the answers', { timeout: 20_000 }, () => {
    const questions = [{ prompt: 'What causes the tides on Earth?' }, { prompt: 'Name two effects of a flood.' }]
    const base = templateDoc(questions)
    const s = new EditSim(base)
    // Answer space for question 1 is the paragraph right after its blockquote.
    const q1 = s.find('What causes the tides on Earth?')
    s.sel(q1 + 'What causes the tides on Earth?'.length + 3)
    s.type('The pull of the moon and the sun.')
    const metrics = computeParagraphMetrics(schema, [{ ts: 0, content: base } as never], s.events)
    const rows = studentParagraphs(metrics, questions)
    expect(rows.map((r) => r.text)).toEqual(['The pull of the moon and the sun.'])
    expect(metrics.some((m) => m.text.startsWith('Question 1.'))).toBe(true)
  })
})

describe('replay notice', () => {
  it('names skipped steps and a manual-submit mismatch, not an auto-seal', () => {
    expect(replayNotice(0, null)).toBeNull()
    expect(replayNotice(104, null)?.skipped).toMatch(/^104 recorded edit steps could not be replayed/)
    expect(replayNotice(0, { replayMismatch: true, autoSubmitted: false })?.mismatch).toMatch(/differs from the text the student submitted/)
    expect(replayNotice(0, { replayMismatch: true, autoSubmitted: true })).toBeNull()
  })
})

describe('Ask AI inserts without a saved answer', () => {
  it('counts unmatched inserts and their characters', () => {
    const events = [
      { id: 1, ts: 100, source: 'input', delta: 1, pastedTextLen: null },
      { id: 2, ts: 200, source: 'ai', delta: 600, pastedTextLen: 594 },
      { id: 3, ts: 300, source: 'ai', delta: 40, pastedTextLen: 40 },
    ]
    const links = new Map<number, { messageId: string | null; echoesQuestion?: number }>([[2, { messageId: null }], [3, { messageId: 'm1' }]])
    expect(aiInsertMatches(events, links)).toEqual({ inserts: 2, insertsKept: 2, unmatched: 1, unmatchedChars: 594, unmatchedKept: 1, echoes: 0, echoChars: 0, echoesKept: 0 })
    links.set(3, { messageId: 'm1', echoesQuestion: 2 })
    expect(aiInsertMatches(events, links)).toEqual({ inserts: 2, insertsKept: 2, unmatched: 1, unmatchedChars: 594, unmatchedKept: 1, echoes: 1, echoChars: 40, echoesKept: 1 })
    // Only the echo insert still has text in the final document.
    expect(aiInsertMatches(events, links, new Set([300]))).toMatchObject({ insertsKept: 1, unmatched: 1, unmatchedKept: 0, echoes: 1, echoesKept: 1 })
    expect(aiInsertMatches(events, links, new Set())).toMatchObject({ unmatchedKept: 0, echoesKept: 0 })
  })
  it('reads survival from the replay only when it is usable', () => {
    const liveMetas = [{ origin: 'typed' as const, ts: 100 }, { origin: 'ai' as const, ts: 300 }, null]
    expect(keptAiInsertTs({ liveMetas, stepsSkipped: 0 })).toEqual(new Set([300]))
    expect(keptAiInsertTs({ liveMetas, stepsSkipped: 2 })).toBeNull()
    expect(keptAiInsertTs(null)).toBeNull()
  })
})

describe('Comparisons tab amber', () => {
  it('never marks typed share, and marks uncited paste only from the first review band up', () => {
    expect(versusConcern('typed', undefined, { you: 0.85, p75: 1 }, DEFAULT_POLICY)).toBe(false)
    expect(versusConcern('internal_ai', undefined, { you: 0.9, p75: 0 }, DEFAULT_POLICY)).toBe(false)
    // 2% uncited in a class whose p75 is 0: the header calls this low.
    expect(versusConcern('external_unattributed', undefined, { you: 0.02, p75: 0 }, DEFAULT_POLICY)).toBe(false)
    expect(versusConcern('external_unattributed', undefined, { you: 0.12, p75: 0.05 }, DEFAULT_POLICY)).toBe(true)
    expect(versusConcern('external_unattributed', undefined, { you: 0.12, p75: 0.05 }, { borderlineAt: 0.2 })).toBe(false)
  })
})

describe('hover card summary and help wording', () => {
  const comp = (p: Partial<Record<Category, number>>): Record<Category, number> =>
    ({ typed: 0, internal_ai: 0, external_attributed: 0, external_unattributed: 0, residual: 0, ...p })
  it('reads the composition, so moved own text and Ask AI paragraphs read honestly', () => {
    expect(paragraphSummary(comp({ typed: 198 }))).toBe('Typed in this recording. No pasted text.')
    expect(paragraphSummary(comp({ internal_ai: 594 }))).not.toMatch(/earlier session/)
    expect(paragraphSummary(comp({ residual: 40 }))).toMatch(/earlier session/)
    expect(paragraphSummary(comp({ typed: 30, external_unattributed: 70 }))).toMatch(/^Most of this paragraph is pasted/)
    for (const s of [comp({ typed: 10 }), comp({ external_unattributed: 10 })]) {
      expect(paragraphSummary(s)).not.toMatch(/fluency/i)
    }
  })
  it('no side-panel help reads a measure as copying or transcription', () => {
    for (const text of Object.values(PROCESS_HELP)) expect(text).not.toMatch(/transcri|copy|copie/i)
  })
})

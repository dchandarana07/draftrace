/** The Ask AI condition is recorded per attempt (sessions.ai_condition), so an
 *  attempt that never used the assistant still says whether it ran with Ask
 *  AI Off, Clarify only or Coach (review finding: only chat rows were
 *  stamped, so unused attempts had no record, and the report described the
 *  switch as it is now). */
import { describe, expect, it, vi } from 'vitest'
import { askAiReport } from '../src/lib/aiLevel'

vi.mock('../server/db/client', async () => ({ schema: await import('../server/db/schema'), db: {} }))

const unused = { chat: [], aiInserts: 0 }

describe('the report reads the attempt’s own stamp', () => {
  it('written while Off, switched On afterwards: does not claim Ask AI was available', () => {
    const r = askAiReport({ aiEnabled: true, aiLevel: 'coach', startCondition: 'off', ...unused })
    expect(r.unusedNote).toMatch(/was off when this attempt started/)
    expect(r.unusedNote).not.toMatch(/Ask AI is on \(Coach\) for this assignment/)
  })
  it('written while On, switched Off afterwards: says it was on at the start', () => {
    const r = askAiReport({ aiEnabled: false, aiLevel: 'clarify', startCondition: 'clarify', ...unused })
    expect(r.offNote).toMatch(/off for this assignment now\. It was on \(Clarify only\) when this attempt started/)
  })
  it('the started level wins over the assignment row when no chat row is stamped', () => {
    expect(askAiReport({ aiEnabled: true, aiLevel: 'coach', startCondition: 'clarify', ...unused }).level).toBe('clarify')
  })
  it('an attempt from before the stamp keeps the present-tense wording', () => {
    const r = askAiReport({ aiEnabled: true, aiLevel: 'coach', startCondition: null, ...unused })
    expect(r.unusedNote).toBe('Ask AI is on (Coach) for this assignment and was not used in this attempt.')
    // An unrecognised stamp is treated as unknown, never as a level.
    expect(askAiReport({ aiEnabled: true, aiLevel: 'coach', startCondition: 'bogus', ...unused }).unusedNote).toBe(r.unusedNote)
  })
})

describe('an attempt that started Off and is On now (recheck finding)', () => {
  const answer = [{ role: 'user', aiLevel: 'coach' }, { role: 'assistant', aiLevel: 'coach' }]
  it('used after the switch: says it began Off', () => {
    const r = askAiReport({ aiEnabled: true, aiLevel: 'coach', startCondition: 'off', chat: answer, aiInserts: 1 })
    expect(r.startedOffNote).toBe('Ask AI was off when this attempt started and was switched on later.')
    expect(r.offNote).toBeNull()
    expect(r.unusedNote).toBeNull()
    expect(r.insertsUnverified).toBe(false)
  })
  it('AI inserts with no saved answer in the attempt are flagged as unverified', () => {
    const r = askAiReport({ aiEnabled: true, aiLevel: 'coach', startCondition: 'off', chat: [], aiInserts: 2 })
    expect(r.startedOffNote).toMatch(/was off when this attempt started/)
    expect(r.insertsUnverified).toBe(true)
  })
  it('unused keeps its single existing note, and other conditions get no started-off note', () => {
    const r = askAiReport({ aiEnabled: true, aiLevel: 'coach', startCondition: 'off', ...unused })
    expect(r.startedOffNote).toBeNull()
    expect(r.unusedNote).toMatch(/was off when this attempt started/)
    for (const start of ['coach', null] as const) {
      expect(askAiReport({ aiEnabled: true, aiLevel: 'coach', startCondition: start, chat: [], aiInserts: 2 }).startedOffNote).toBeNull()
      expect(askAiReport({ aiEnabled: true, aiLevel: 'coach', startCondition: start, chat: [], aiInserts: 2 }).insertsUnverified).toBe(false)
    }
  })
  it('the report renders the started-off note, so the unverified line under it is reachable', async () => {
    const { readFileSync } = await import('node:fs')
    const page = readFileSync(new URL('../src/pages/InstructorDetail.tsx', import.meta.url), 'utf8')
    expect(page).toMatch(/askAi\.offNote \|\| askAi\.unusedNote \|\| askAi\.startedOffNote/)
  })
})

describe('the report page passes the attempt’s stamp', () => {
  // Review finding: the page called askAiReport without startCondition, so
  // the stamped wording above was unreachable in the real report.
  const detail = (aiCondition: string | null | undefined) => ({
    aiEnabled: true, aiLevel: 'coach' as const, chatMessages: [], session: { aiCondition },
  })
  it('a detail written while Off and switched On says it was off at the start', async () => {
    const { askAiReportForDetail } = await import('../src/lib/aiLevel')
    expect(askAiReportForDetail(detail('off'), 0).unusedNote).toMatch(/was off when this attempt started/)
    expect(askAiReportForDetail(detail(undefined), 0).unusedNote).toBe('Ask AI is on (Coach) for this assignment and was not used in this attempt.')
  })
  it('InstructorDetail builds its Ask AI section from the detail helper', async () => {
    const { readFileSync } = await import('node:fs')
    const page = readFileSync(new URL('../src/pages/InstructorDetail.tsx', import.meta.url), 'utf8')
    expect(page).toMatch(/askAiReportForDetail\(detail, aiEvents\.length[,)]/)
    expect(page).not.toMatch(/askAiReport\(\{/)
  })
})

describe('the per-attempt export carries the attempt’s conditions', { timeout: 60_000 }, () => {
  const bundle = (aiCondition: string | null, extra: Record<string, unknown> = {}, cats: unknown[] = []) => ({
    session: { id: 's1', startedAt: new Date('2026-11-01T10:00:00Z'), submittedAt: null, aiCondition, ...extra },
    user: { name: 'Ana', handle: 'quiz-a' },
    submission: null, events: [], cats, chat: [], snapshots: [], sources: [],
  })
  const rows = (csv: string) => csv.trim().split('\r\n').map((l) => l.split(','))
  const cat = (category: string, engineVersion: number) => ({ category, words: 10, chars: 50, pct: 0.5, engineVersion })
  // The condition rows, then the five pause_loc_* rows and page_reloads
  // appended after them.
  const conditions = (r: string[][]) => r.slice(-11, -6)
  it('typeflow.csv appends ai_condition, the notice stamp and the category engine after the earlier rows', async () => {
    const { typeflowCsv } = await import('../server/lib/exportPackage')
    const off = rows(typeflowCsv(bundle('off', { noticeVersion: 1, noticeMode: 'acknowledged', noticeVariant: 'off' }, [cat('typed', 2)]) as never))
    expect(conditions(off)).toEqual([
      ['ai_condition', 'off'], ['notice_version', '1'], ['notice_mode', 'acknowledged'], ['notice_variant', 'off'],
      ['category_engine_version', '2'],
    ])
    // Earlier rows are unchanged in order, so positional readers keep working.
    expect(off[0]).toEqual(['metric', 'value'])
    expect(off.at(-12)![0]).toBe('replay_mismatch')
    expect(off.slice(-6).map((r) => r[0])).toEqual([
      'pause_loc_within_word', 'pause_loc_before_word', 'pause_loc_before_sentence', 'pause_loc_before_paragraph', 'pause_loc_after_deletion',
      'page_reloads',
    ])
    expect(conditions(rows(typeflowCsv(bundle(null) as never)))).toEqual([
      ['ai_condition', ''], ['notice_version', ''], ['notice_mode', ''], ['notice_variant', ''], ['category_engine_version', ''],
    ])
  })
  it('category_engine_version reports the oldest row, so a partly refreshed attempt still reads as older', async () => {
    const { typeflowCsv } = await import('../server/lib/exportPackage')
    const r = rows(typeflowCsv(bundle('coach', {}, [cat('typed', 2), cat('residual', 1)]) as never))
    expect(conditions(r).at(-1)).toEqual(['category_engine_version', '1'])
  })
  it('comparison.csv marks words_* rows computed by an older engine, for the student and the class', async () => {
    const { comparisonCsv } = await import('../server/lib/exportPackage')
    const row = {
      typed_words_per_active_min: 1, active_min: 1, typed_chars: 1, paste_chars: 0, words_typed: 10,
      words_internal_ai: 0, words_external_cited: 0, words_external_uncited: 0, tab_or_focus_losses: 0,
    }
    const out = rows(comparisonCsv({ row, olderEngine: true }, [{ row, olderEngine: true }, { row, olderEngine: false }]))
    expect(out[0].slice(-2)).toEqual(['this_student_older_engine', 'class_n_older_engine'])
    expect(out[0].slice(0, 6)).toEqual(['metric', 'this_student', 'class_mean', 'class_min', 'class_max', 'class_n'])
    const words = out.find((r) => r[0] === 'words_typed')!
    expect(words.slice(-3)).toEqual(['2', 'yes', '1'])
    // Metrics recomputed from the events at export time carry no marker.
    expect(out.find((r) => r[0] === 'typed_chars')!.slice(-2)).toEqual(['', ''])
    for (const r of out) expect(r).toHaveLength(out[0].length)
  })
  it('comparison.csv leaves words_* blank for an attempt with no category rows instead of a zero marked current', async () => {
    const { comparisonCsv } = await import('../server/lib/exportPackage')
    const base = {
      typed_words_per_active_min: 1, active_min: 1, typed_chars: 1, paste_chars: 0,
      words_internal_ai: 0, words_external_cited: 0, words_external_uncited: 0, tab_or_focus_losses: 0,
    }
    const have = { row: { ...base, words_typed: 10 }, olderEngine: false }
    const none = {
      row: { ...base, words_typed: null, words_internal_ai: null, words_external_cited: null, words_external_uncited: null },
      olderEngine: null,
    }
    const out = rows(comparisonCsv(none, [have, none, { row: { ...base, words_typed: 30 }, olderEngine: true }]))
    for (const r of out) expect(r).toHaveLength(out[0].length)
    const words = out.find((r) => r[0] === 'words_typed')!
    // this_student blank, class over the two attempts that have rows only.
    expect(words).toEqual(['words_typed', '', '20', '10', '30', '2', '', '1'])
    // Metrics recomputed from events still count everyone.
    expect(out.find((r) => r[0] === 'typed_chars')![5]).toBe('3')
  })
  it('the comparison row reads a missing category row as unknown, not zero', async () => {
    const { comparisonEntryFor } = await import('../server/lib/exportPackage')
    const e = comparisonEntryFor(bundle('coach') as never)
    expect(e.olderEngine).toBeNull()
    expect(e.row.words_typed).toBeNull()
    const e2 = comparisonEntryFor(bundle('coach', {}, [cat('typed', 1)]) as never)
    expect(e2.olderEngine).toBe(true)
    expect(e2.row.words_typed).toBe(10)
    expect(e2.row.words_internal_ai).toBeNull()
  })
})

describe('the Versus tab says when stored numbers come from an older engine', { timeout: 60_000 }, () => {
  it('the server stamps rows with the version the client compares against (one definition)', async () => {
    const { readFileSync } = await import('node:fs')
    const server = readFileSync(new URL('../server/lib/categoryMetrics.ts', import.meta.url), 'utf8')
    expect(server).not.toMatch(/const CATEGORY_METRICS_VERSION\s*=/)
    expect(server).toMatch(/import \{ CATEGORY_METRICS_VERSION \} from '\.\.\/\.\.\/src\/lib\/categoryEngine'/)
  })
  it('counts the most-affected category, not the sum, and covers this student', async () => {
    const { versusOlderEngineNote, CATEGORY_METRICS_VERSION: v } = await import('../src/lib/categoryEngine')
    const cls = (older: number[]) => older.map((o, i) => ({ category: `c${i}`, n: 12, older_engine: o }))
    expect(versusOlderEngineNote({ mine: [{ engineVersion: v }], class: cls([0, 0]) })).toBeNull()
    expect(versusOlderEngineNote({ mine: [{ engineVersion: v }], class: cls([2, 3]) }))
      .toBe('3 of the 12 class submissions were measured by an older version of the analysis, so their numbers may differ from their reports. Submitted attempts are recomputed in the background.')
    expect(versusOlderEngineNote({ mine: [{ engineVersion: v }], class: cls([1]) })).toMatch(/^1 of the 12 class submissions was measured/)
    expect(versusOlderEngineNote({ mine: [{ engineVersion: v - 1 }, { engineVersion: v }], class: null }))
      .toBe('This submission’s numbers here were measured by an older version of the analysis, so they may differ from the report. Submitted attempts are recomputed in the background.')
    const both = versusOlderEngineNote({ mine: [{ engineVersion: v - 1 }], class: cls([4]) })!
    expect(both).toMatch(/^This submission’s numbers/)
    expect(both).toMatch(/4 of the 12 class submissions were/)
    // Older servers omit both fields: nothing is claimed.
    expect(versusOlderEngineNote({ mine: [{}], class: [{ category: 'typed', n: 3 }] })).toBeNull()
  })
  it('the Comparisons tab renders the note', async () => {
    const { readFileSync } = await import('node:fs')
    const page = readFileSync(new URL('../src/pages/InstructorDetail.tsx', import.meta.url), 'utf8')
    expect(page).toMatch(/versusOlderEngineNote\(versus\.data\)/)
  })
})

describe('the Versus class distribution counts rows from an older engine', { timeout: 60_000 }, () => {
  it('categoryCohort selects older_engine against the current version', async () => {
    const executed: Array<{ sql: string; params: unknown[] }> = []
    const { db } = await import('../server/db/client') as unknown as { db: Record<string, unknown> }
    db.execute = async (q: unknown) => {
      const { PgDialect } = await import('drizzle-orm/pg-core')
      const r = new PgDialect().sqlToQuery(q as never)
      executed.push({ sql: r.sql, params: r.params })
      return { rows: [{ category: 'typed', n: 6, older_engine: 2 }] }
    }
    const { categoryCohort, CATEGORY_METRICS_VERSION } = await import('../server/lib/categoryMetrics')
    const out = await categoryCohort('a1')
    expect(out[0].older_engine).toBe(2)
    expect(executed[0].sql).toMatch(/count\(\*\) filter \(where m\.engine_version < \$\d+\)::int as older_engine/)
    expect(executed[0].params).toContain(CATEGORY_METRICS_VERSION)
  })
})

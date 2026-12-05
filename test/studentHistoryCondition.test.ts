/** Student history reads each attempt's own Ask AI condition
 *  (sessions.ai_condition, stamped at creation), not today's switch on the
 *  assignment, and marks numbers computed by an older category engine. Legacy
 *  attempts (no condition recorded) fall back to the assignment's switch. */
import { describe, expect, it, vi } from 'vitest'
import {
  askAiCell, contextLine, historyOlderEngineNote, olderEngineEntry, type HistoryEntry,
} from '../src/lib/studentHistory'
import { CATEGORY_ORDER } from '../src/lib/categories'
import { CATEGORY_METRICS_VERSION } from '../src/lib/categoryEngine'

vi.mock('../server/db/client', async () => ({ db: {}, schema: await import('../server/db/schema'), pool: {} }))
const { studentHistory } = await import('../server/lib/studentHistory')
type Deps = import('../server/lib/studentHistory').HistoryDeps

const day = (n: number) => new Date(Date.UTC(2026, 8, 1 + n, 12))
const instructor = { id: 'teacher', handle: 'teacher', role: 'instructor' }
const ctx = { mode: null, timeLimitMin: null, wordTarget: null, aiEnabled: true, aiLevel: null }
const cats = (engineVersion: number) =>
  CATEGORY_ORDER.map((category) => ({ category, words: category === 'typed' ? 100 : 0, pct: category === 'typed' ? 1 : 0, engineVersion }))

function deps(over: Partial<Deps> = {}): Deps {
  return {
    loadStudent: vi.fn(async () => ({ handle: 'lti-ada', ltiUserId: 'canvas-1' })),
    loadAssignment: vi.fn(async () => ({ title: 'Essay 3', ...ctx })),
    loadCandidates: vi.fn(async () => []),
    visibleAssignments: vi.fn(async (_v, ids: string[]) => new Set(ids)),
    loadMeasures: vi.fn(async () => ({ metrics: new Map(), categories: new Map(), questions: new Map() })),
    ...over,
  }
}

const viewed = (aiCondition: string | null) =>
  ({ id: 's-now', userId: 'stu', assignmentId: 'a-now', title: 'Ada', startedAt: day(20), submittedAt: day(20), aiCondition })

describe('history uses the attempt’s own Ask AI condition', () => {
  it('Coach attempt, switch turned Off afterwards: shows 0 questions under Coach, not "off"', async () => {
    const d = deps({
      // The assignment is Off today; the attempt ran under Coach.
      loadCandidates: vi.fn(async () => [{ id: 's-old', assignmentId: 'a1', startedAt: day(2), submittedAt: day(2), title: 'Memo', ...ctx, aiEnabled: false, aiCondition: 'coach' }]),
      loadAssignment: vi.fn(async () => ({ title: 'Essay 3', ...ctx, aiEnabled: false })),
    })
    const h = await studentHistory(instructor, viewed('coach'), d)
    for (const e of h.entries) {
      expect(askAiCell(e)).toBe('0')
      expect(contextLine(e.context)).not.toMatch(/Ask AI off/)
    }
  })

  it('Off attempt, switch turned On afterwards: shows "off", not a 0 that reads as a choice', async () => {
    const d = deps({
      loadCandidates: vi.fn(async () => [{ id: 's-old', assignmentId: 'a1', startedAt: day(2), submittedAt: day(2), title: 'Memo', ...ctx, aiEnabled: true, aiCondition: 'off' }]),
    })
    const h = await studentHistory(instructor, viewed('off'), d)
    for (const e of h.entries) {
      expect(askAiCell(e)).toBe('off')
      expect(contextLine(e.context)).toBe('Ask AI off at start')
    }
  })

  it('names Clarify from the attempt’s condition even when the assignment is Coach now', async () => {
    const d = deps({
      loadCandidates: vi.fn(async () => [{ id: 's-old', assignmentId: 'a1', startedAt: day(2), submittedAt: day(2), title: 'Memo', ...ctx, aiLevel: 'coach', aiCondition: 'clarify' }]),
    })
    const h = await studentHistory(instructor, viewed(null), d)
    expect(contextLine(h.entries[0].context)).toBe('Ask AI: clarify only')
  })

  it('falls back to the assignment switch for a legacy attempt with no condition recorded', async () => {
    const d = deps({
      loadCandidates: vi.fn(async () => [{ id: 's-old', assignmentId: 'a1', startedAt: day(2), submittedAt: day(2), title: 'Memo', ...ctx, aiEnabled: false, aiCondition: null }]),
    })
    const h = await studentHistory(instructor, viewed(null), d)
    expect(askAiCell(h.entries[0])).toBe('off')
    expect(askAiCell(h.entries[1])).toBe('0') // own assignment: on, no condition
  })

  it('an attempt that started Off but asked questions after a switch shows the count', () => {
    const e = { context: { ...ctx, aiEnabled: true, aiCondition: 'off' as const }, interaction: { askAiQuestions: 3 } }
    expect(askAiCell(e)).toBe('3')
    expect(contextLine(e.context)).toBe('Ask AI off at start')
    // Legacy fallback keeps the plain wording.
    expect(contextLine({ ...ctx, aiEnabled: false, aiCondition: null })).toBe('Ask AI off')
  })
})

describe('history marks numbers from an older engine', () => {
  it('carries the oldest engine version and says which columns are older', async () => {
    const d = deps({
      loadCandidates: vi.fn(async () => [
        { id: 's-old', assignmentId: 'a1', startedAt: day(2), submittedAt: day(2), title: 'Memo', ...ctx, aiCondition: null },
        { id: 's-mid', assignmentId: 'a2', startedAt: day(5), submittedAt: day(5), title: 'Essay 2', ...ctx, aiCondition: null },
      ]),
      loadMeasures: vi.fn(async () => ({
        metrics: new Map(),
        categories: new Map([['s-old', cats(1)], ['s-mid', cats(CATEGORY_METRICS_VERSION)]]),
        questions: new Map(),
      })),
    })
    const h = await studentHistory(instructor, viewed(null), d)
    const by = (id: string) => h.entries.find((e) => e.sessionId === id)!
    expect(by('s-old').engineVersion).toBe(1)
    expect(olderEngineEntry(by('s-old'))).toBe(true)
    expect(olderEngineEntry(by('s-mid'))).toBe(false)
    // Not analysed: unknown, not older.
    expect(by('s-now').engineVersion).toBeNull()
    expect(olderEngineEntry(by('s-now'))).toBe(false)
    const note = historyOlderEngineNote(h.entries)!
    expect(note).toMatch(/Memo/)
    expect(note).not.toMatch(/Essay 2/)
    expect(note).toMatch(/older version of the analysis/)
  })

  it('says nothing when every entry is current or unknown', () => {
    const e = { engineVersion: CATEGORY_METRICS_VERSION, assignmentTitle: 'x', product: null } as unknown as HistoryEntry
    expect(historyOlderEngineNote([e])).toBeNull()
    expect(historyOlderEngineNote([{ ...e, engineVersion: null }])).toBeNull()
  })
})

describe('the Versus tab shows the older-engine note under the history', () => {
  it('renders it when a column is older, and not otherwise', async () => {
    const { createElement } = await import('react')
    const { renderToStaticMarkup } = await import('react-dom/server')
    const { VersusFine } = await import('../src/components/VersusView')
    const h = await studentHistory(instructor, viewed('coach'), deps({
      loadCandidates: vi.fn(async () => [{ id: 's-old', assignmentId: 'a1', startedAt: day(2), submittedAt: day(2), title: 'Memo', ...ctx, aiCondition: null }]),
      loadMeasures: vi.fn(async () => ({ metrics: new Map(), categories: new Map([['s-old', cats(1)]]), questions: new Map() })),
    }))
    const html = (history: typeof h) => renderToStaticMarkup(createElement(VersusFine, { data: { mine: [], class: null, history } as never, cohort: null }))
    expect(html(h)).toMatch(/Memo were measured by an older version of the analysis/)
    const current = { ...h, entries: h.entries.map((e) => ({ ...e, engineVersion: CATEGORY_METRICS_VERSION })) }
    expect(html(current)).not.toMatch(/older version/)
  }, 60_000)
})

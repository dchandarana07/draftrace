/** The longitudinal view: who gets a history, what it holds, and how it reads.
 *  The DB queries are exercised against real Postgres in serverIntegrity; this
 *  suite drives the assembly with injected data so it runs everywhere. */
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  askAiCell, contextLine, historyMessage, identityKind, latestPerAssignment, pickWindow,
  productFromCategories, revisionsPer100Words, shortDate, sparkPoints,
  type HistoryEntry, type StudentHistory,
} from '../src/lib/studentHistory'
import { CATEGORY_ORDER } from '../src/lib/categories'

vi.mock('../server/db/client', async () => ({ db: {}, schema: await import('../server/db/schema'), pool: {} }))
const { studentHistory } = await import('../server/lib/studentHistory')
const { StudentHistoryView } = await import('../src/components/StudentHistory')
type Deps = import('../server/lib/studentHistory').HistoryDeps

const day = (n: number) => new Date(Date.UTC(2026, 8, 1 + n, 12))
const instructor = { id: 'teacher', handle: 'teacher', role: 'instructor' }
const viewed = { id: 's-now', userId: 'stu', assignmentId: 'a-now', title: 'Ada Lovelace', startedAt: day(20), submittedAt: day(20) }
const ctx = { mode: null, timeLimitMin: null, wordTarget: null, aiEnabled: true }
const cand = (id: string, assignmentId: string, d: number, extra: Partial<typeof ctx> = {}) =>
  ({ id, assignmentId, startedAt: day(d), submittedAt: day(d), title: `Title ${assignmentId}`, ...ctx, ...extra })
const fullCats = (typed = 1) => CATEGORY_ORDER.map((category) => ({ category, words: category === 'typed' ? 100 : 0, pct: category === 'typed' ? typed : 0 }))

function deps(over: Partial<Deps> = {}): Deps {
  return {
    loadStudent: vi.fn(async () => ({ handle: 'lti-ada-1234', ltiUserId: 'canvas-1' })),
    loadAssignment: vi.fn(async () => ({ title: 'Essay 3', ...ctx, mode: 'quiz', timeLimitMin: 15 })),
    loadCandidates: vi.fn(async () => []),
    visibleAssignments: vi.fn(async (_v, ids: string[]) => new Set(ids)),
    loadMeasures: vi.fn(async () => ({ metrics: new Map(), categories: new Map(), questions: new Map() })),
    ...over,
  }
}

describe('who has a history', () => {
  it('follows LMS and signed-in identities, never quiz-link or demo ones', () => {
    expect(identityKind({ handle: 'quiz-a1b2c3', ltiUserId: null })).toBe('anonymous')
    expect(identityKind({ handle: 'guest-a1b2c3', ltiUserId: null })).toBe('anonymous')
    expect(identityKind({ handle: 'ada-9f3e', ltiUserId: 'canvas-1' })).toBe('persistent')
    expect(identityKind({ handle: 'alice', ltiUserId: null })).toBe('persistent')
  })

  it('reads nothing about other sessions for the demo or a quiz-link student', async () => {
    const d = deps()
    expect(await studentHistory(undefined, viewed, d)).toEqual({ identity: 'demo', entries: [], omittedEarlier: 0, omittedLater: 0 })
    expect(await studentHistory({ id: 'g', handle: 'guest-1', role: 'student' }, viewed, d)).toMatchObject({ identity: 'demo' })
    expect(d.loadStudent).not.toHaveBeenCalled()

    const q = deps({ loadStudent: vi.fn(async () => ({ handle: 'quiz-0a1b2c', ltiUserId: null })) })
    expect(await studentHistory(instructor, viewed, q)).toMatchObject({ identity: 'anonymous', entries: [] })
    expect(q.loadCandidates).not.toHaveBeenCalled()
    expect(q.loadMeasures).not.toHaveBeenCalled()
  })
})

describe('what the history holds', () => {
  it('runs oldest to newest around the viewed submission, with assignment titles and dates', async () => {
    const d = deps({ loadCandidates: vi.fn(async () => [cand('s-late', 'a3', 25), cand('s-old', 'a1', 2), cand('s-mid', 'a2', 10)]) })
    const h = await studentHistory(instructor, viewed, d)
    expect(h.identity).toBe('persistent')
    expect(h.entries.map((e) => [e.sessionId, e.relation])).toEqual([
      ['s-old', 'earlier'], ['s-mid', 'earlier'], ['s-now', 'this'], ['s-late', 'later'],
    ])
    // The viewed quiz is labelled by its assignment, never by sessions.title (the typed name).
    expect(h.entries[2].assignmentTitle).toBe('Essay 3')
    expect(h.entries[2].context).toMatchObject({ mode: 'quiz', timeLimitMin: 15 })
    expect(h.entries[0]).toMatchObject({ assignmentTitle: 'Title a1', submittedAt: day(2).toISOString() })
    expect(d.loadCandidates).toHaveBeenCalledWith('stu', 's-now', 'a-now')
  })

  it('treats every other submission as earlier while the viewed one is in progress', async () => {
    const d = deps({ loadCandidates: vi.fn(async () => [cand('s-1', 'a1', 2), cand('s-2', 'a2', 30)]) })
    const h = await studentHistory(instructor, { ...viewed, submittedAt: null }, d)
    expect(h.entries.map((e) => e.relation)).toEqual(['earlier', 'earlier', 'this'])
    expect(h.entries.at(-1)!.submittedAt).toBeNull()
  })

  it('checks access before choosing which columns to show', async () => {
    // Eight newer submissions in another instructor's course must not crowd out
    // this instructor's one older assignment, and must not appear at all.
    const foreign = Array.from({ length: 8 }, (_, i) => cand(`f${i}`, `foreign${i}`, 12 + i))
    const d = deps({
      loadCandidates: vi.fn(async () => [...foreign, cand('mine', 'own', 1)]),
      visibleAssignments: vi.fn(async (_v, ids: string[]) => new Set(ids.filter((a) => !a.startsWith('foreign')))),
    })
    const h = await studentHistory(instructor, viewed, d)
    expect(h.entries.map((e) => e.sessionId)).toEqual(['mine', 's-now'])
    expect(h.omittedEarlier).toBe(0)
    expect(JSON.stringify(h)).not.toContain('foreign')
    expect(d.loadMeasures).toHaveBeenCalledWith(['mine', 's-now'])
    // One batched access check for every distinct candidate assignment, not one query each.
    expect(d.visibleAssignments).toHaveBeenCalledTimes(1)
    expect([...(d.visibleAssignments as ReturnType<typeof vi.fn>).mock.calls[0][1]].sort()).toEqual([...foreign.map((f) => f.assignmentId), 'own'].sort())
  })

  it('shows one column per assignment (its latest attempt) and counts the attempts', async () => {
    const d = deps({ loadCandidates: vi.fn(async () => [cand('a1-first', 'a1', 3), cand('a1-second', 'a1', 5)]) })
    const h = await studentHistory(instructor, viewed, d)
    expect(h.entries[0]).toMatchObject({ sessionId: 'a1-second', attempts: 2 })
  })

  it('keeps a submission whose measures are not computed yet, as not analysed', async () => {
    const d = deps({
      loadCandidates: vi.fn(async () => [cand('s-pending', 'a1', 3), cand('s-done', 'a2', 5, { aiEnabled: false })]),
      loadMeasures: vi.fn(async () => ({
        metrics: new Map([['s-done', { activeMs: 600_000, typedWords: 400, wpm: 38, revisions: 30 }]]),
        categories: new Map([['s-done', fullCats()], ['s-pending', fullCats().slice(0, 2)]]),
        questions: new Map([['s-now', 4]]),
      })),
    })
    const h = await studentHistory(instructor, viewed, d)
    const pending = h.entries.find((e) => e.sessionId === 's-pending')!
    expect(pending.product).toBeNull()
    expect(pending.process).toBeNull()
    const done = h.entries.find((e) => e.sessionId === 's-done')!
    expect(done.product).toEqual({ words: 100, shares: { typed: 1, internal_ai: 0, external_attributed: 0, external_unattributed: 0, residual: 0 } })
    expect(done.process).toEqual({ activeMs: 600_000, typedWords: 400, wpm: 38, revisionsPer100Words: 7.5 })
    expect(done.context.aiEnabled).toBe(false)
    expect(h.entries.find((e) => e.relation === 'this')!.interaction.askAiQuestions).toBe(4)
  })

  it('keeps the closest submissions on each side and says how many are left out', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, assignmentId: `a${i}`, submittedAt: day(i) }))
    const w = pickWindow(rows, day(8).getTime(), 3, 2)
    expect(w.earlier.map((r) => r.id)).toEqual(['s5', 's6', 's7'])
    expect(w.later.map((r) => r.id)).toEqual(['s8', 's9'])
    expect([w.omittedEarlier, w.omittedLater]).toEqual([5, 2])
  })

  it('keeps helpers honest at the edges', () => {
    expect(latestPerAssignment([])).toEqual([])
    expect(productFromCategories(undefined)).toBeNull()
    expect(revisionsPer100Words(5, 0)).toBeNull()
    expect(revisionsPer100Words(3, 200)).toBe(1.5)
  })
})

describe('how the history reads', () => {
  const entry = (over: Partial<HistoryEntry>): HistoryEntry => ({
    sessionId: 'x', assignmentId: 'a', assignmentTitle: 'Reflection on the reading', startedAt: day(1).toISOString(),
    submittedAt: day(1).toISOString(), relation: 'earlier', attempts: 1, context: { ...ctx },
    product: { words: 250, shares: { typed: 0.9, internal_ai: 0.1, external_attributed: 0, external_unattributed: 0, residual: 0 } },
    process: { activeMs: 900_000, typedWords: 300, wpm: 35, revisionsPer100Words: 6.2 },
    interaction: { askAiQuestions: 2 }, ...over,
  })

  it('never reads an assistant that was switched off as zero questions', () => {
    expect(askAiCell(entry({ context: { ...ctx, aiEnabled: false }, interaction: { askAiQuestions: 0 } }))).toBe('off')
    expect(askAiCell(entry({ interaction: { askAiQuestions: 0 } }))).toBe('0')
    expect(contextLine({ mode: 'quiz', timeLimitMin: 15, wordTarget: 300, aiEnabled: false })).toBe('Quiz · 15 min · ~300 words · Ask AI off')
    // The level is fixed once attempts exist, so a stricter level is named; Coach (default) stays unmarked.
    expect(contextLine({ mode: null, timeLimitMin: null, wordTarget: null, aiEnabled: true, aiLevel: 'clarify' })).toBe('Ask AI: clarify only')
    expect(contextLine({ mode: null, timeLimitMin: null, wordTarget: null, aiEnabled: true, aiLevel: 'coach' })).toBe('')
    expect(contextLine({ mode: null, timeLimitMin: null, wordTarget: null, aiEnabled: false, aiLevel: 'clarify' })).toBe('Ask AI off')
  })

  it('explains each empty state plainly', () => {
    expect(historyMessage({ identity: 'anonymous', entries: [] })).toMatch(/quiz link.*cannot be matched to them safely/s)
    expect(historyMessage({ identity: 'demo', entries: [] })).toMatch(/public demo/)
    expect(historyMessage({ identity: 'persistent', entries: [entry({ relation: 'this' })] })).toMatch(/No other submitted assignments/)
    expect(historyMessage({ identity: 'persistent', entries: [entry({}), entry({ relation: 'this', sessionId: 'y' })] })).toBeNull()
  })

  it('draws a trend only from three known points, and flat series mid-height', () => {
    expect(sparkPoints([1, null, 2])).toBeNull()
    expect(sparkPoints([5, 5, 5])!.map((p) => p.y)).toEqual([9, 9, 9])
    const pts = sparkPoints([0, null, 1, 2])!
    expect(pts.map((p) => p.index)).toEqual([0, 2, 3])
    expect(pts[0].y).toBeGreaterThan(pts[2].y)
  })

  it('dates columns briefly and marks an attempt still in progress', () => {
    expect(shortDate('2026-10-03T12:00:00Z', 2026)).toBe('Sat, Oct 3')
    expect(shortDate('2025-10-03T12:00:00Z', 2026)).toBe('Fri, Oct 3, 2025')
    expect(shortDate(null)).toBe('In progress')
  })

  it('renders columns oldest first with the viewed one marked, and no verdict words', () => {
    const h: StudentHistory = {
      identity: 'persistent', omittedEarlier: 2, omittedLater: 0,
      entries: [
        entry({ sessionId: 'old', submittedAt: '2026-09-02T12:00:00Z', assignmentTitle: 'Week 1 memo', context: { ...ctx, aiEnabled: false }, interaction: { askAiQuestions: 0 } }),
        entry({ sessionId: 'pending', submittedAt: '2026-09-09T12:00:00Z', assignmentTitle: 'Week 2 memo', product: null, process: null, attempts: 2 }),
        entry({ sessionId: 'now', relation: 'this', submittedAt: '2026-09-16T12:00:00Z', assignmentTitle: 'Week 3 memo' }),
      ],
    }
    const html = renderToStaticMarkup(createElement(StudentHistoryView, { history: h }))
    expect(html.indexOf('Week 1 memo')).toBeLessThan(html.indexOf('Week 2 memo'))
    expect(html.indexOf('Week 2 memo')).toBeLessThan(html.indexOf('Week 3 memo'))
    expect(html).toContain('This submission')
    expect(html).toContain('not analysed')
    expect(html).toContain('latest of 2 attempts')
    expect(html).toContain('>off<')
    expect(html).toContain('2 earlier assignments are not shown')
    expect(html).toMatch(/<th scope="row"[^>]*>.*Typed/)
    expect(html).not.toMatch(/baseline|consistent|suspicious|verdict/i)
  })

  it('renders the anonymous explanation instead of an empty table, and survives a failed load', () => {
    const anon = renderToStaticMarkup(createElement(StudentHistoryView, { history: { identity: 'anonymous', entries: [], omittedEarlier: 0, omittedLater: 0 } }))
    expect(anon).not.toContain('<table')
    expect(anon).toContain('Canvas')
    expect(renderToStaticMarkup(createElement(StudentHistoryView, { history: null }))).toMatch(/could not be loaded/)
  })
})

/**
 * Submissions list: review band, search, status filter, sort, the queue the
 * report's previous/next walks, export downloads that fail politely, and
 * plain-language server errors.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  applyListView,
  DEFAULT_LIST_VIEW,
  listViewQuery,
  parseListView,
  queuePosition,
  rowVerdict,
  safeListSearch,
  type ListRow,
} from '../src/lib/submissionsList'
import { DEFAULT_POLICY, REVIEW_BAND_LABEL, deriveVerdict } from '../src/lib/verdict'
import { friendlyError } from '../src/lib/instructorUi'
import { downloadErrorMessage, downloadFile, filenameFromDisposition } from '../src/lib/download'
import { MIN_COHORT, tooFewForClassComparison } from '../src/lib/cohortPrivacy'
import type { InstructorReport } from '../src/lib/instructorReport'

function row(id: string, over: Partial<ListRow> & { uncited?: number; words?: number } = {}): ListRow {
  const words = over.words ?? 300
  const uncited = over.uncited ?? 0
  const chars = 1000
  return {
    id,
    title: over.title ?? `Essay ${id}`,
    userName: over.userName ?? `Student ${id}`,
    userHandle: over.userHandle ?? `s${id}`,
    submittedAt: over.submittedAt === undefined ? '2026-11-01T10:00:00Z' : over.submittedAt,
    lastSeenAt: over.lastSeenAt ?? '2026-11-01T10:00:00Z',
    autoSubmitted: over.autoSubmitted ?? false,
    replayMismatch: over.replayMismatch ?? null,
    lateEvents: over.lateEvents ?? 0,
    lateArrivals: over.lateArrivals ?? 0,
    categoryWords: over.categoryWords ?? { typed: words },
    categoryChars: over.categoryChars ?? { typed: chars * (1 - uncited), external_unattributed: chars * uncited },
  }
}

describe('review band in the list matches the report', () => {
  it('uses the same labels and character share as deriveVerdict', () => {
    for (const share of [0, 0.05, 0.08, 0.12, 0.2, 0.35, 0.5, 0.9]) {
      const r = row('a', { uncited: share })
      const v = rowVerdict(r.categoryWords, r.categoryChars, DEFAULT_POLICY)
      const report = {
        totalWords: 300,
        categories: [
          { key: 'typed', pct: 1 - share },
          { key: 'external_unattributed', pct: share },
        ],
      } as unknown as InstructorReport
      expect(v.label).toBe(deriveVerdict(report).label)
    }
  })
  it('never calls a band "copied" or a "verdict", and abstains under the word floor', () => {
    for (const label of Object.values(REVIEW_BAND_LABEL)) expect(label).not.toMatch(/copied|verdict|unattributed/i)
    const short = row('s', { words: 20 })
    expect(rowVerdict(short.categoryWords, short.categoryChars, DEFAULT_POLICY)).toMatchObject({ rank: 0, label: REVIEW_BAND_LABEL.insufficient })
    expect(rowVerdict(null, null, DEFAULT_POLICY).rank).toBe(-1)
  })
})

describe('list view state in the URL', () => {
  it('round-trips and drops defaults', () => {
    expect(listViewQuery(DEFAULT_LIST_VIEW)).toBe('')
    const view = { q: 'josé', status: 'needs_review' as const, sort: 'name' as const }
    const q = listViewQuery(view)
    expect(parseListView(new URLSearchParams(q.slice(1)))).toEqual(view)
  })
  it('ignores unknown values instead of breaking the page', () => {
    expect(parseListView(new URLSearchParams('status=everything&sort=zzz'))).toEqual(DEFAULT_LIST_VIEW)
  })
})

describe('search, filter and sort', () => {
  const rows = [
    row('1', { userName: 'José Álvarez', uncited: 0.6, lastSeenAt: '2026-11-01T09:00:00Z' }),
    row('2', { userName: 'amy chen', uncited: 0.1, lastSeenAt: '2026-11-03T09:00:00Z' }),
    row('3', { userName: 'Bo Diaz', submittedAt: null, lastSeenAt: '2026-11-04T09:00:00Z' }),
    row('4', { userName: 'Quiz Taker', userHandle: 'quiz-9f8e7d', autoSubmitted: true, replayMismatch: true }),
    row('5', { userName: 'Late Lu', lateArrivals: 3, lastSeenAt: '2026-11-02T09:00:00Z' }),
  ]
  const ids = (view: Partial<typeof DEFAULT_LIST_VIEW>) =>
    applyListView(rows, DEFAULT_POLICY, { ...DEFAULT_LIST_VIEW, ...view }).map(({ r }) => r.id)

  it('searches names accent- and case-insensitively, but not machine handles', () => {
    expect(ids({ q: 'jose' })).toEqual(['1'])
    expect(ids({ q: 'AMY' })).toEqual(['2'])
    expect(ids({ q: '9f8e' })).toEqual([])
    expect(ids({ q: 'essay 3' })).toEqual(['3'])
  })
  it('filters by status', () => {
    expect(ids({ status: 'in_progress' })).toEqual(['3'])
    expect(ids({ status: 'auto_sealed' })).toEqual(['4'])
    expect(ids({ status: 'late' })).toEqual(['5'])
    // An incomplete auto-seal needs a look even with no uncited paste.
    expect(ids({ status: 'needs_review' }).sort()).toEqual(['1', '2', '4'])
  })
  it('sorts by review priority by default, and by name, recency or uncited share on request', () => {
    expect(ids({})[0]).toBe('1')
    expect(ids({ sort: 'name' })).toEqual(['2', '3', '1', '5', '4'])
    expect(ids({ sort: 'recent' })[0]).toBe('3')
    expect(ids({ sort: 'uncited' }).slice(0, 2)).toEqual(['1', '2'])
  })
})

describe('previous / next in the report', () => {
  it('walks the list in its order and hides when the attempt is not in it', () => {
    const queue = ['a', 'b', 'c']
    expect(queuePosition(queue, 'a')).toEqual({ index: 0, total: 3, prev: null, next: 'b' })
    expect(queuePosition(queue, 'b')).toEqual({ index: 1, total: 3, prev: 'a', next: 'c' })
    expect(queuePosition(queue, 'c')?.next).toBeNull()
    expect(queuePosition(queue, 'earlier-attempt')).toBeNull()
  })
  it('accepts only a query string from navigation state for the back link', () => {
    expect(safeListSearch({ listSearch: '?q=amy&sort=name' })).toBe('?q=amy&sort=name')
    expect(safeListSearch({ listSearch: '//evil.example/x' })).toBe('')
    expect(safeListSearch({ listSearch: '?a#b' })).toBe('')
    expect(safeListSearch(null)).toBe('')
    expect(safeListSearch({ listSearch: 42 })).toBe('')
  })
})

describe('plain-language errors', () => {
  it('replaces terse server codes and keeps real sentences', () => {
    expect(friendlyError('403 not your assignment')).toMatch(/do not have access to this assignment/)
    expect(friendlyError('401 not logged in')).toMatch(/sign-in has expired/)
    expect(friendlyError('404 session not found')).toMatch(/could not be found/)
    expect(friendlyError("403 Only this course's instructors can change this assignment.")).toBe("Only this course's instructors can change this assignment.")
    expect(friendlyError('502 ')).toMatch(/server had a problem \(error 502\)/)
    expect(friendlyError('Failed to fetch')).toBe('Failed to fetch')
  })
})

describe('export downloads', () => {
  const okResponse = (body: string, disposition: string | null) =>
    new Response(body, { status: 200, headers: disposition ? { 'Content-Disposition': disposition } : {} })
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  it('saves the file under the server-chosen name', async () => {
    const save = vi.fn()
    const result = await downloadFile('/x', 'fallback.csv', {
      fetch: async () => okResponse('a,b\r\n', 'attachment; filename="Quiz_1_summary.csv"'),
      save,
    })
    expect(result).toEqual({ ok: true, filename: 'Quiz_1_summary.csv' })
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][1]).toBe('Quiz_1_summary.csv')
  })
  it('explains a busy server, an expired sign-in and a foreign assignment instead of showing JSON', async () => {
    const save = vi.fn()
    const run = (res: Response) => downloadFile('/x', 'f', { fetch: async () => res, save })
    expect(await run(json(503, { error: 'Another export is running. Please retry shortly.', code: 'export_busy' })))
      .toMatchObject({ ok: false, message: expect.stringMatching(/Try again in about 10 seconds/) })
    expect(await run(json(401, { error: 'not logged in' })))
      .toMatchObject({ ok: false, message: expect.stringMatching(/sign-in has expired/) })
    expect(await run(json(403, { error: 'not your assignment' })))
      .toMatchObject({ ok: false, message: expect.stringMatching(/do not have access/) })
    expect(await run(json(413, { error: 'Export exceeds the size limit.', code: 'export_too_large' })))
      .toMatchObject({ ok: false, message: expect.stringMatching(/Summary download/) })
    expect(save).not.toHaveBeenCalled()
  })
  it('never saves a file cut off mid-stream', async () => {
    const save = vi.fn()
    const broken = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"sessions":['))
        controller.error(new Error('socket hang up'))
      },
    })
    const result = await downloadFile('/x', 'f', { fetch: async () => new Response(broken, { status: 200 }), save })
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/interrupted/) })
    expect(save).not.toHaveBeenCalled()
  })
  it('reports an unreachable server', async () => {
    const result = await downloadFile('/x', 'f', { fetch: async () => { throw new TypeError('Failed to fetch') }, save: vi.fn() })
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/could not reach the server/) })
  })
  it('reads filenames safely', () => {
    expect(filenameFromDisposition(null, 'f.csv')).toBe('f.csv')
    expect(filenameFromDisposition("attachment; filename*=UTF-8''Caf%C3%A9.zip", 'f')).toBe('Café.zip')
    expect(filenameFromDisposition('attachment; filename="../../etc/passwd"', 'f')).toBe('.._.._etc_passwd')
    expect(downloadErrorMessage(500, null)).toMatch(/error 500/)
  })
})

describe('class comparison privacy gate', () => {
  it('needs five students, and says so plainly', () => {
    expect(MIN_COHORT).toBe(5)
    expect(tooFewForClassComparison()).toMatch(/at least 5 students have submitted/)
    expect(tooFewForClassComparison(2)).toMatch(/So far 2 students have submitted/)
    expect(tooFewForClassComparison(1)).toMatch(/So far 1 student has submitted/)
  })
})

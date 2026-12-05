/** Static renders of the student-history table (no browser needed): the Ask AI
 *  copy matches whether each attempt's condition was recorded, and words and
 *  shares computed by an older category engine are marked in their cells. */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { StudentHistoryView } from '../src/components/StudentHistory'
import { CATEGORY_ORDER, type Category } from '../src/lib/categories'
import { CATEGORY_METRICS_VERSION } from '../src/lib/categoryEngine'
import type { HistoryEntry, StudentHistory } from '../src/lib/studentHistory'

const text = (html: string) =>
  html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ')

const shares = Object.fromEntries(CATEGORY_ORDER.map((c) => [c, c === 'typed' ? 1 : 0])) as Record<Category, number>

function entry(id: string, relation: HistoryEntry['relation'], over: Partial<HistoryEntry> = {},
  ctx: Partial<HistoryEntry['context']> = {}): HistoryEntry {
  return {
    sessionId: id, assignmentId: `a-${id}`, assignmentTitle: `Essay ${id}`,
    startedAt: '2026-09-02T12:00:00.000Z', submittedAt: '2026-09-02T12:30:00.000Z',
    relation, attempts: 1,
    context: { mode: null, timeLimitMin: null, wordTarget: null, aiEnabled: true, ...ctx },
    product: { words: 120, shares },
    process: { activeMs: 600_000, typedWords: 130, wpm: 40, revisionsPer100Words: 2 },
    interaction: { askAiQuestions: 0 },
    engineVersion: CATEGORY_METRICS_VERSION,
    ...over,
  }
}

const render = (entries: HistoryEntry[]) => {
  const history: StudentHistory = { identity: 'persistent', entries, omittedEarlier: 0, omittedLater: 0 }
  return renderToStaticMarkup(createElement(StudentHistoryView, { history }))
}

const LEGACY_NOTE = 'current setting, which may differ from when the student wrote'

describe('student history: Ask AI copy follows the recorded condition', () => {
  it('recorded Coach attempt on an assignment that is Off today: no "off" cell, no legacy footnote', () => {
    const html = render([
      entry('1', 'earlier', {}, { aiEnabled: false, aiCondition: 'coach' }),
      entry('2', 'this', {}, { aiEnabled: false, aiCondition: 'coach' }),
    ])
    const t = text(html)
    expect(html).not.toMatch(/>off<\/td>/)
    expect(t).not.toContain('Ask AI off')
    expect(t).not.toContain(LEGACY_NOTE)
  })

  it('recorded Off attempt on an assignment that is On today: "off" cell, no claim it is today\'s switch', () => {
    const html = render([
      entry('1', 'earlier', {}, { aiEnabled: true, aiCondition: 'off' }),
      entry('2', 'this', {}, { aiEnabled: true, aiCondition: 'coach' }),
    ])
    const t = text(html)
    expect(t).toContain('Ask AI off at start')
    expect(html).toMatch(/>off<\/td>/)
    expect(t).not.toContain(LEGACY_NOTE)
    // The hint (row tip and "About these measures") describes the attempt's start.
    expect(t).toContain('"off" means Ask AI was off when that attempt started')
    expect(t).not.toContain('switched off for that assignment (its current setting)')
  })

  it('legacy attempt (no condition recorded) whose assignment is Off: keeps the current-setting footnote', () => {
    const t = text(render([
      entry('1', 'earlier', {}, { aiEnabled: false }),
      entry('2', 'this', {}, { aiEnabled: true, aiCondition: 'coach' }),
    ]))
    expect(t).toContain('Ask AI off')
    expect(t).not.toContain('Ask AI off at start')
    expect(t).toContain(LEGACY_NOTE)
  })

  it('recorded and legacy "off" side by side: both labels, and the footnote tells them apart', () => {
    const t = text(render([
      entry('1', 'earlier', {}, { aiEnabled: false }),
      entry('2', 'earlier', {}, { aiEnabled: true, aiCondition: 'off' }),
      entry('3', 'this', {}, { aiEnabled: true, aiCondition: 'coach' }),
    ]))
    expect(t).toContain('Ask AI off at start')
    expect(t.match(/Ask AI off(?! at start)/g)?.length).toBeGreaterThanOrEqual(2) // header + footnote
    expect(t).toContain('“Ask AI off” without “at start” is from before each attempt’s setting was recorded')
    expect(t).toContain(LEGACY_NOTE)
  })
})

describe('student history: older-engine cells are marked', () => {
  it('marks words and shares of an older-engine column, with an accessible explanation', () => {
    const html = render([
      entry('1', 'earlier', { engineVersion: CATEGORY_METRICS_VERSION - 1 }),
      entry('2', 'this'),
    ])
    // Five product rows (words + four shares) in the one older column, nothing else.
    expect(html.match(/\(older analysis\)/g)?.length).toBe(5)
    expect(text(html)).toContain('* Older analysis: may differ from that submission’s own report.')
    // Process rows do not come from the category engine and stay unmarked.
    expect(html).toMatch(/>10m<\/td>/)
  })

  it('no marker or footnote when every column is current or not analysed', () => {
    const html = render([
      entry('1', 'earlier', { product: null, engineVersion: null }),
      entry('2', 'this'),
    ])
    expect(html).not.toMatch(/older analysis/i)
  })
})

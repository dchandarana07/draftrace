/**
 * The per-student export files say what their numbers are, and read every
 * step of an edit:
 *  - timeflow.csv chars_added counts all of an edit's steps and the text
 *    inside the paragraphs of a multi-paragraph paste;
 *  - typeflow.csv keeps its original pauses_* rows and appends the report's
 *    pause locations (pause_loc_*);
 *  - the README defines wpm (typing-time denominator), active_min,
 *    revisions, non_linear_edits, and says tab_switches is a raw count.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../server/db/client', async () => ({ schema: await import('../server/db/schema'), db: {} }))

const rows = (csv: string) => csv.trim().split('\r\n').map((l) => l.split(','))
const ev = (id: number, ts: number, source: string, delta: number, steps: unknown[], extra: Record<string, unknown> = {}) =>
  ({ id, sessionId: 's1', ts, source, delta, steps, pastedTextLen: null, detectionPayload: null, ...extra })
const text = (from: number, t: string) => ({ stepType: 'replace', from, to: from, slice: { content: [{ type: 'text', text: t }] } })

describe('timeflow.csv chars_added', { timeout: 60_000 }, () => {
  it('sums every step and reads text inside pasted paragraphs', async () => {
    const { timeflowCsv } = await import('../server/lib/exportPackage')
    const twoParas = {
      stepType: 'replace', from: 5, to: 5,
      slice: { content: [{ type: 'paragraph', content: [{ type: 'text', text: 'para1' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'para2' }] }], openStart: 1, openEnd: 1 },
    }
    const out = rows(timeflowCsv({ events: [
      ev(1, 1000, 'input', 2, [text(1, 'ab')]),
      ev(2, 1100, 'input', 4, [text(3, 'ab'), text(5, 'cd')]),
      ev(3, 1200, 'paste', 14, [twoParas], { pastedTextLen: 11 }),
      ev(4, 1300, 'input', -1, [{ stepType: 'replace', from: 3, to: 4 }]),
      ev(5, 1400, 'blur', 0, []),
    ] } as never))
    const col = out[0].indexOf('chars_added')
    expect(out[0]).toEqual(['time_iso', 't_plus_s', 'action', 'chars_added', 'size_delta', 'pasted_len', 'gap_ms', 'attention'])
    expect(out.slice(1).map((r) => r[col])).toEqual(['2', '4', '10', '', ''])
  })
})

describe('typeflow.csv pause rows', { timeout: 60_000 }, () => {
  it('keeps the original pauses_* rows and appends the report\'s locations', async () => {
    const { typeflowCsv } = await import('../server/lib/exportPackage')
    const typed = (start: number, s: string, t0: number) => [...s].map((c, i) => ev(t0 + i, t0 + i * 150, 'input', 1, [text(start + i, c)]))
    // type "abc ", Backspace, pause 3 s, type on
    const events = [...typed(1, 'abc ', 0), ev(50, 700, 'input', -1, [{ stepType: 'replace', from: 4, to: 5 }]), ...typed(4, ' d', 4000)]
    const out = new Map(rows(typeflowCsv({
      session: { id: 's1', startedAt: null, submittedAt: null }, user: { name: 'A' }, submission: null, cats: [], events,
    } as never)).map((r) => [r[0], r[1]]))
    expect(out.get('pauses_within_word')).toBe('1') // original rule, unchanged
    expect(out.get('pause_loc_within_word')).toBe('0')
    expect(out.get('pause_loc_after_deletion')).toBe('1')
    expect(out.get('planning_pauses')).toBe('1')
  })
})

describe('export README definitions', { timeout: 60_000 }, () => {
  it('defines the rate, time and revision columns and the raw tab count', async () => {
    const { PACKAGE_README } = await import('../server/lib/exportPackage')
    const flat = PACKAGE_README.replace(/\s+/g, ' ')
    expect(flat).toContain('wpm: typed words (typed characters / 5) per minute of TYPING')
    expect(flat).toContain('It is not divided by active_min')
    expect(flat).toContain('typed_words_per_active_min is the summary.csv wpm')
    expect(flat).toContain('revisions: edits that shortened the text')
    expect(flat).toContain('raw count of tab-hidden events')
    expect(flat).toContain('pause_loc_after_deletion')
    expect(flat).toContain('non_linear_edits: typed edits that start more than 12 characters')
    expect(flat).toContain('chars_added is the text the edit inserted, over all its steps')
  })
})

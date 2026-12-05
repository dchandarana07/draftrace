/** summary.csv (export.csv and the package's top file) carries each attempt's
 *  research condition, appended after the original 24 columns so positional
 *  readers keep working: the Ask AI condition the attempt started under, the
 *  data notice in force, whether the quiz is blind, and the oldest engine
 *  version among its stored category rows. */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../server/db/client', async () => ({ db: {}, schema: await import('../server/db/schema'), pool: {} }))
const { summaryCsv, SUMMARY_CSV_HEADER, PACKAGE_README } = await import('../server/lib/exportPackage')
const { CATEGORY_METRICS_VERSION } = await import('../src/lib/categoryEngine')
const { rowVerdict } = await import('../src/lib/submissionsList')
const { DEFAULT_POLICY } = await import('../src/lib/verdict')

const ORIGINAL = [
  'student_name', 'attempt', 'started_at', 'submitted_at', 'auto_submitted',
  'words_typed', 'words_internal_ai', 'words_external_cited', 'words_external_uncited',
  'typed_chars', 'paste_chars', 'wpm', 'active_min', 'elapsed_min', 'revisions',
  'sittings', 'paste_events', 'ai_inserts', 'tab_switches', 'late_events',
  'late_arrivals', 'replay_mismatch', 'event_count', 'session_id',
]
const APPENDED = ['ai_condition', 'notice_version', 'notice_mode', 'notice_variant', 'blind', 'category_engine_version']
/** Appended after the conditions (2026-11-18): the window-only attention
 *  channel and which definition tab_switches uses. */
const ATTENTION = ['window_focus_losses', 'attention_definition']
/** Appended last (2026-11-20): how the attempt was handed in (manual | time | sweeper). */
const TRIGGER = ['submit_trigger']
/** Appended last (2026-11-22): the submissions list's uncited share (by
 *  characters) and review priority, so the file has the review flags the
 *  Summary button's help text promises. */
const REVIEW = ['pct_external_uncited', 'review_priority']

type Row = Parameters<typeof summaryCsv>[0][number]
const base: Row = {
  sessionId: 's1', userId: 'u1', name: 'Ada', startedAt: new Date('2026-09-01T12:00:00Z'), submittedAt: new Date('2026-09-01T12:30:00Z'),
  autoSubmitted: false, replayMismatch: false,
  eventCount: 10, pasteCount: 1, aiInserts: 0, focusLosses: 2, lateEvents: 0, lateArrivals: 0,
  typedChars: 500, pasteChars: 40, wpm: 30, activeMs: 600_000, elapsedMs: 1_800_000, revisions: 5, sittings: 1,
  catWords: { typed: 90, internal_ai: 0, external_attributed: 0, external_unattributed: 8 },
  catEngineVersion: CATEGORY_METRICS_VERSION,
  aiCondition: 'off', noticeVersion: 3, noticeMode: 'acknowledged', noticeVariant: 'off',
}

/** Split one CSV line (quoted cells may hold commas). */
function cells(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let q = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++ } else if (ch === '"') q = false
      else cur += ch
    } else if (ch === '"') q = true
    else if (ch === ',') { out.push(cur); cur = '' } else cur += ch
  }
  out.push(cur)
  return out
}

function parse(text: string): Array<Record<string, string>> {
  const [head, ...rows] = text.split('\r\n').filter(Boolean)
  const h = cells(head)
  return rows.map((r) => {
    const c = cells(r)
    expect(c.length).toBe(h.length)
    return Object.fromEntries(h.map((k, i) => [k, c[i]]))
  })
}

describe('summary.csv conditions', () => {
  it('keeps the original columns first and appends the condition columns at the end', () => {
    expect(SUMMARY_CSV_HEADER).toEqual([...ORIGINAL, ...APPENDED, ...ATTENTION, ...TRIGGER, ...REVIEW])
    const text = summaryCsv([base], { blind: false })
    expect(text.split('\r\n')[0]).toBe([...ORIGINAL, ...APPENDED, ...ATTENTION, ...TRIGGER, ...REVIEW].join(','))
  })

  it('tells apart attempts started under different Ask AI conditions, row by row', () => {
    const rows: Row[] = [
      base,
      { ...base, sessionId: 's2', aiCondition: 'coach', noticeVariant: 'coach', noticeMode: 'not_recorded', noticeVersion: 3 },
      // A legacy attempt: nothing recorded, older engine.
      { ...base, sessionId: 's3', aiCondition: null, noticeVersion: null, noticeMode: null, noticeVariant: null, catEngineVersion: 1 },
      // No category rows yet: words_* and the engine version are blank, not 0.
      { ...base, sessionId: 's4', userId: 'u2', name: 'Bo', catWords: null, catEngineVersion: null },
    ]
    const out = parse(summaryCsv(rows, { blind: true }))
    expect(out.map((r) => [r.session_id, r.attempt])).toEqual([['s1', '1'], ['s2', '2'], ['s3', '3'], ['s4', '1']])
    expect(out[0]).toMatchObject({ ai_condition: 'off', notice_version: '3', notice_mode: 'acknowledged', notice_variant: 'off', blind: 'yes', category_engine_version: String(CATEGORY_METRICS_VERSION) })
    expect(out[1]).toMatchObject({ ai_condition: 'coach', notice_mode: 'not_recorded', notice_variant: 'coach' })
    expect(out[2]).toMatchObject({ ai_condition: '', notice_version: '', notice_mode: '', notice_variant: '', category_engine_version: '1' })
    expect(out[3]).toMatchObject({ words_typed: '', category_engine_version: '' })
    // The original columns are where they always were.
    expect(out[0]).toMatchObject({ student_name: 'Ada', words_typed: '90', words_external_uncited: '8', active_min: '10.0', elapsed_min: '30.0', replay_mismatch: 'no', event_count: '10' })
    expect(parse(summaryCsv([base], { blind: false }))[0].blind).toBe('no')
  })

  it('carries the window-only count and the attention definition, blank when not read', () => {
    const rows: Row[] = [
      { ...base, windowFocusLosses: 3, attentionEvents: 10, attentionMarked: 10 },
      { ...base, sessionId: 's2', focusLosses: 4, windowFocusLosses: 0, attentionEvents: 8, attentionMarked: 0 },
      { ...base, sessionId: 's3', windowFocusLosses: 1, attentionEvents: 8, attentionMarked: 2 },
      { ...base, sessionId: 's4', windowFocusLosses: 0, attentionEvents: 0, attentionMarked: 0 },
      base, // a caller that did not read them
    ]
    const out = parse(summaryCsv(rows, { blind: false }))
    expect(out.map((r) => [r.tab_switches, r.window_focus_losses, r.attention_definition])).toEqual([
      ['2', '3', 'visibility'], ['4', '0', 'window_or_visibility'], ['2', '1', 'mixed'], ['2', '0', ''], ['2', '', ''],
    ])
  })

  it('neutralizes a formula lead-in in a student name', () => {
    const [r] = parse(summaryCsv([{ ...base, name: '=HYPERLINK("x")' }], { blind: false }))
    expect(r.student_name).toBe(`'=HYPERLINK("x")`)
  })

  it('documents the new columns in the package README', () => {
    for (const col of APPENDED) expect(PACKAGE_README).toContain(col)
    expect(PACKAGE_README).toMatch(/current setting/i)
    const flat = PACKAGE_README.replace(/\s+/g, ' ')
    for (const col of REVIEW) expect(flat).toContain(`${col}:`)
    expect(flat).toContain('by characters')
    expect(flat).toContain("assignment's current review policy")
  })

  it('carries the review priority and uncited share the submissions list shows for the same attempt', () => {
    // Words 90/8 would be 8.2% uncited; by characters it is 15% (the list's
    // and the report's basis), which is "Some" under the default policy.
    const chars = { typed: 850, internal_ai: 0, external_attributed: 0, external_unattributed: 150 }
    const rows: Row[] = [
      { ...base, catChars: chars },
      // A short attempt, and one with no category rows yet: blank, never a
      // low priority.
      { ...base, sessionId: 's2', catWords: { typed: 20 }, catChars: { typed: 120 } },
      { ...base, sessionId: 's3', catWords: null, catChars: null, catEngineVersion: null },
      base, // a caller that did not read the characters
    ]
    const out = parse(summaryCsv(rows, { blind: false }))
    const list = rowVerdict(base.catWords, chars, DEFAULT_POLICY)
    expect(out[0]).toMatchObject({ pct_external_uncited: '15.0', review_priority: list.label })
    expect(list.label).toBe('Some uncited paste')
    expect(out.slice(1).map((r) => [r.pct_external_uncited, r.review_priority])).toEqual([
      ['0.0', 'Too short to assess'], ['', ''], ['', ''],
    ])
    // The assignment's stored overrides apply, merged onto the defaults.
    const strict = parse(summaryCsv([{ ...base, catChars: chars }], { blind: false, policy: { likelyAt: 0.1 } }))
    expect(strict[0].review_priority).toBe('Elevated uncited paste')
    expect(strict[0].review_priority).toBe(rowVerdict(base.catWords, chars, { ...DEFAULT_POLICY, likelyAt: 0.1 }).label)
  })
})

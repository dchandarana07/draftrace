/**
 * askai.csv: the original four columns stay first; the Ask AI timeline
 * placement (same rule as the report) is appended.
 */
import { describe, expect, it, vi } from 'vitest'
import * as schema from '../server/db/schema'
import type { ServerEvent } from '../src/lib/api'
import { alignInteraction, type AlignableMessage } from '../src/lib/interactionAlign'

const T0 = 1_700_000_000_000
const OFFSET = 125_000 // device clock 2 m 5 s behind the server
const ANSWER = 'Start each paragraph with the claim it supports, then give the evidence.'

function ev(id: number, ts: number, source = 'input', text = 'a'): ServerEvent {
  const flushAt = T0 + (Math.floor((ts - T0) / 2000) + 1) * 2000
  return {
    id, sessionId: 's', ts, source, delta: text.length,
    steps: [{ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text }] } }],
    pastedTextLen: source === 'ai' ? text.length : null,
    receivedAt: new Date(flushAt + OFFSET + 30).toISOString(),
  }
}

/** Typing, a pause where the student asks Ask AI, the insert, more typing. */
function fixture() {
  const events: ServerEvent[] = []
  let id = 1
  for (let i = 0; i < 30; i++) events.push(ev(id++, T0 + i * 250))
  events.push(ev(id++, T0 + 60_000, 'ai', ANSWER)) // inserted after the answer
  events.push(ev(id++, T0 + 65_000, 'ai', 'Some words that no saved answer contains at all.'))
  for (let i = 0; i < 30; i++) events.push(ev(id++, T0 + 70_000 + i * 250))
  const chat: AlignableMessage[] & Array<{ sessionId: string; role: 'user' | 'assistant' }> = [
    { id: 'q1', sessionId: 's', role: 'user', content: 'How should I structure my paragraphs?', createdAt: new Date(T0 + 40_000 + OFFSET).toISOString() },
    { id: 'a1', sessionId: 's', role: 'assistant', content: ANSWER, createdAt: new Date(T0 + 45_000 + OFFSET).toISOString() },
    { id: 'q2', sessionId: 's', role: 'user', content: 'Can you write my conclusion?', createdAt: new Date(T0 + 67_000 + OFFSET).toISOString() },
  ]
  return { events, chat, alignment: alignInteraction(events, chat) }
}

vi.mock('../server/db/client', () => ({ db: {}, schema, pool: {} }))

describe('askai.csv export', { timeout: 60_000 }, () => {
  it('keeps the original columns first and appends the timeline placement', async () => {
    const { askaiCsv } = await import('../server/lib/exportPackage')
    const { events, chat } = fixture()
    const csv = askaiCsv({
      submission: null,
      events: events.map((e) => ({ ...e, receivedAt: new Date(e.receivedAt!), clientSeq: null, detectionScore: null, detectionPayload: null })) as never,
      chat: chat.map((m) => ({ ...m, createdAt: new Date(m.createdAt as string) })) as never,
    })
    const lines = csv.trim().split('\r\n')
    expect(lines[0]).toBe('time_iso,role,used_in_submission,message,question_no,aligned_time_iso,t_plus_s,clock_basis,inserted_count,ai_level,ai_model,clock_uncertain_s,inserts_repeating_question')
    // The timeline columns sit just before ai_level and ai_model (blank here
    // because the fixture rows carry neither), then clock_uncertain_s and
    // inserts_repeating_question.
    const a1Row = lines.find((l) => l.includes(',assistant,'))!.split(',')
    expect(a1Row.slice(-2)).toEqual(['', '0']) // placement certain; the insert is not an echo
    const a1 = a1Row.slice(0, -4)
    expect(a1[a1.length - 5]).toBe('1') // answers question #1
    expect(a1[a1.length - 4]).toMatch(/^\d{4}-\d\d-\d\dT/)
    expect(a1[a1.length - 2]).toBe('device_corrected')
    expect(a1[a1.length - 1]).toBe('1') // one insert matched this answer
    const tPlus = Number(a1[a1.length - 3])
    expect(tPlus).toBeGreaterThan(42)
    expect(tPlus).toBeLessThanOrEqual(45)
    expect(lines[3].split(',').slice(-9)).toEqual(['2', expect.any(String), expect.any(String), 'device_corrected', '', '', '', '', ''])
  })
  it('records the level and the model that served each answer, blank on questions', async () => {
    const { askaiCsv, PACKAGE_README } = await import('../server/lib/exportPackage')
    const { events, chat } = fixture()
    const served = 'meta-llama/llama-3.3-70b-instruct:free'
    const csv = askaiCsv({
      submission: null,
      events: events.map((e) => ({ ...e, receivedAt: new Date(e.receivedAt!), clientSeq: null, detectionScore: null, detectionPayload: null })) as never,
      chat: chat.map((m) => ({ ...m, createdAt: new Date(m.createdAt as string), aiLevel: 'coach', aiModel: m.role === 'assistant' ? served : null })) as never,
    })
    const rows = csv.trim().split('\r\n').slice(1).map((l) => l.split(','))
    expect(rows.map((r) => [r[1], r.at(-4), r.at(-3)])).toEqual([
      ['user', 'coach', ''], ['assistant', 'coach', served], ['user', 'coach', ''],
    ])
    expect(PACKAGE_README).toContain('ai_model')
    expect(PACKAGE_README).toContain('clock_uncertain_s')
    expect(PACKAGE_README).toContain('inserts_repeating_question')
    expect(PACKAGE_README.replace(/\s+/g, ' ')).not.toContain('(to within a few seconds)')
    // Says only where else the text appears, never where it came from.
    expect(PACKAGE_README.replace(/\s+/g, ' ')).not.toMatch(/Ask AI is not where|only repeated it/)
  })
  it('counts an answer\'s inserts whose text also appears in the student\'s own question', async () => {
    const { askaiCsv } = await import('../server/lib/exportPackage')
    const own = 'The industrial revolution changed how people worked and where they lived in the growing cities.'
    const events: ServerEvent[] = []
    let id = 1
    for (let i = 0; i < 30; i++) events.push(ev(id++, T0 + i * 250))
    events.push(ev(id++, T0 + 60_000, 'ai', own))
    for (let i = 0; i < 30; i++) events.push(ev(id++, T0 + 70_000 + i * 250))
    const chat = [
      { id: 'q1', sessionId: 's', role: 'user', content: `Is this sentence clear? ${own}`, createdAt: new Date(T0 + 40_000 + OFFSET) },
      { id: 'a1', sessionId: 's', role: 'assistant', content: `Yes. ${own} It states the claim plainly.`, createdAt: new Date(T0 + 45_000 + OFFSET) },
    ]
    const csv = askaiCsv({
      submission: null,
      events: events.map((e) => ({ ...e, receivedAt: new Date(e.receivedAt!), clientSeq: null, detectionScore: null, detectionPayload: null })) as never,
      chat: chat as never,
    })
    const rows = csv.trim().split('\r\n').slice(1).map((l) => l.split(','))
    const answer = rows.find((r) => r[1] === 'assistant')!
    expect(answer.at(-1)).toBe('1')
    expect(rows.find((r) => r[1] === 'user')!.at(-1)).toBe('')
  })
})

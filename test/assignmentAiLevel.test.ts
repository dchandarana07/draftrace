import { describe, expect, it, vi } from 'vitest'
vi.mock('../server/db/client', async () => ({ schema: await import('../server/db/schema'), db: {} }))
import { assignmentUpdateError, parseAssignmentBody } from '../server/routes/instructor'

describe('assignment Ask AI level, request validation', () => {
  it('accepts the two levels and leaves a create without one to the column default (coach)', () => {
    expect(parseAssignmentBody({ title: 'Q', aiLevel: 'clarify' }, false)).toEqual({ errors: [], out: { title: 'Q', aiLevel: 'clarify' } })
    expect(parseAssignmentBody({ aiLevel: 'coach' }, true)).toEqual({ errors: [], out: { aiLevel: 'coach' } })
    expect(parseAssignmentBody({ title: 'Q' }, false).out).not.toHaveProperty('aiLevel')
  })
  it('rejects anything else instead of silently picking a level', () => {
    for (const bad of ['off', 'COACH', 'full', '', null, 1, true]) {
      const r = parseAssignmentBody({ aiLevel: bad }, true)
      expect(r.errors).toEqual(["aiLevel must be 'clarify' | 'coach'"])
      expect(r.out).not.toHaveProperty('aiLevel')
    }
  })
  it('explains a refused level change in plain words, and that Ask AI can still be turned off', () => {
    const r = assignmentUpdateError('ai_level_locked')
    expect(r.status).toBe(409)
    expect(r.error).toMatch(/fixed once a student has started/)
    expect(r.error).toMatch(/still turn Ask AI off/)
    expect(assignmentUpdateError('questions_locked').status).toBe(409)
    expect(assignmentUpdateError('invalid_config').status).toBe(400)
    expect(assignmentUpdateError('not_found').status).toBe(404)
  })
})

describe('research export records the Ask AI level', { timeout: 60_000 }, () => {
  it('adds ai_level to askai.csv (just before ai_model), blank for rows saved before levels', async () => {
    const { askaiCsv } = await import('../server/lib/exportPackage')
    const at = new Date('2026-11-17T10:00:00Z')
    const out = askaiCsv({
      submission: null,
      events: [],
      chat: [
        { id: '1', sessionId: 's', role: 'user', content: 'What does Q1 ask?', createdAt: at, aiLevel: 'clarify' },
        { id: '2', sessionId: 's', role: 'assistant', content: 'It asks you to define the term.', createdAt: at, aiLevel: 'clarify' },
        { id: '3', sessionId: 's', role: 'user', content: 'older question', createdAt: at, aiLevel: null },
      ],
    } as unknown as Parameters<typeof askaiCsv>[0])
    const lines = out.replace(/^﻿/, '').trim().split(/\r?\n/)
    expect(lines[0]).toBe('time_iso,role,used_in_submission,message,question_no,aligned_time_iso,t_plus_s,clock_basis,inserted_count,ai_level,ai_model,clock_uncertain_s,inserts_repeating_question')
    // ai_model is blank here: these rows carry none. The last two columns
    // (clock_uncertain_s, inserts_repeating_question) follow it.
    expect(lines[1].endsWith(',clarify,,,')).toBe(true)
    expect(lines[2].endsWith(',clarify,,,0')).toBe(true)
    expect(lines[3].endsWith(',,,,')).toBe(true)
  })
})

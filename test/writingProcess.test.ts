import { describe, expect, it } from 'vitest'
import { Schema } from '@tiptap/pm/model'
import type { ServerEvent } from '../src/lib/api'
import { computeWritingProcess } from '../src/lib/writingProcess'

const schema = new Schema({ nodes: { doc: { content: 'paragraph+' }, paragraph: { content: 'text*', group: 'block' }, text: { group: 'inline' } }, marks: { strong: {} } })
const initialDoc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] }] })
const edit = (ts: number, from: number, to: number, text = '', source = 'input'): ServerEvent => ({
  id: ts, sessionId: 'one', ts, source, delta: text.length - (to - from),
  steps: [{ stepType: 'replace', from, to, ...(text ? { slice: { content: [{ type: 'text', text }] } } : {}) }],
})

describe('replay-based writing observations', () => {
  it('counts equal-length and growing replacements independently of net delta', () => {
    const r = computeWritingProcess(schema, [edit(0, 1, 4, 'dog'), edit(100, 1, 4, 'black cat')], { initialDoc: initialDoc('cat') })
    expect(r.status).toBe('observed')
    expect(r.replacementTransactions).toBe(2)
    expect(r.removedChars).toBe(6)
    expect(r.insertedChars).toBe(12)
    expect(r.revisions.single_fragment).toBe(2)
  })
  it('coalesces adjacent backward deletes and recognizes the actual multiword span', () => {
    const events = [edit(0, 10, 11), edit(100, 9, 10), edit(200, 8, 9), edit(300, 7, 8), edit(400, 6, 7), edit(500, 5, 6)]
    const r = computeWritingProcess(schema, events, { initialDoc: initialDoc('alpha beta') })
    expect(r.revisionEpisodes).toBe(1)
    expect(r.revisions.multiword).toBe(1)
    expect(r.examples[0].transactions).toBe(6)
    expect(JSON.stringify(r)).not.toContain('alpha')
  })
  it('coalesces forward deletes but not a pause or focus-separated run', () => {
    const e = [edit(0, 1, 2), edit(100, 1, 2), edit(3000, 1, 2), { ...edit(3100, 1, 1), source: 'blur', steps: [] }, edit(3200, 1, 2)]
    const r = computeWritingProcess(schema, e, { initialDoc: initialDoc('abcde') })
    expect(r.revisionEpisodes).toBe(3)
    expect(r.revisions.single_fragment).toBe(1)
    expect(r.revisions.single_character).toBe(2)
  })
  it('distinguishes distant revisions from immediate backspace corrections', () => {
    const r = computeWritingProcess(schema, [edit(0, 1, 1, 'alpha beta'), edit(100, 10, 11), edit(200, 1, 2, 'A')])
    expect(r.earlierTextEpisodes).toBe(1)
  })
  it('reads paragraph crossings from the reconstructed document rather than node-size delta', () => {
    const doc = { type: 'doc', content: [initialDoc('alpha').content[0], initialDoc('beta').content[0]] }
    const r = computeWritingProcess(schema, [edit(0, 4, 10, 'X')], { initialDoc: doc })
    expect(r.revisions.paragraph_boundary).toBe(1)
    expect(r.status).toBe('observed')
  })
  it('applies paste/history for replay but does not call them typed revision evidence', () => {
    const r = computeWritingProcess(schema, [edit(0, 1, 1, 'alpha', 'paste'), edit(100, 1, 6, 'beta', 'history'), edit(200, 4, 5)])
    expect(r.historyTransactions).toBe(1)
    expect(r.removedChars).toBe(1)
    expect(r.insertedChars).toBe(0)
    expect(r.revisionEpisodes).toBe(1)
  })
  it('stops after a failed transaction and does not fabricate downstream observations', () => {
    const r = computeWritingProcess(schema, [edit(0, 1, 1, 'abc'), edit(100, 99, 100), edit(200, 1, 2)])
    expect(r.status).toBe('partial')
    expect(r.coverage.replayedEvents).toBe(1)
    expect(r.coverage.failedEventIndex).toBe(1)
    expect(r.removedChars).toBe(0)
  })
  it('rejects invalid times, unordered logs and mixed sessions', () => {
    expect(computeWritingProcess(schema, [edit(NaN, 1, 1)]).reason).toBe('invalid_timestamps')
    expect(computeWritingProcess(schema, [edit(100, 1, 1), edit(0, 1, 1)]).reason).toBe('noncausal_order')
    expect(computeWritingProcess(schema, [edit(0, 1, 1), { ...edit(1, 1, 1), sessionId: 'two' }]).reason).toBe('multiple_sessions')
  })
  it('rejects contradictory known causal sequences even when timestamps are tied', () => {
    for (const seq of [[2, 1], [1, 1]]) {
      const events = [edit(100, 1, 1, 'a'), edit(100, 2, 2, 'b')].map((e, i) => ({ ...e, clientSeq: seq[i] }))
      expect(computeWritingProcess(schema, events).reason).toBe('noncausal_order')
    }
  })
  it('does not turn multiple disconnected deletion regions into a paragraph crossing', () => {
    const transaction = { ...edit(0, 1, 2), delta: -2, steps: [
      { stepType: 'replace', from: 1, to: 2 }, { stepType: 'replace', from: 4, to: 5 },
    ] }
    const r = computeWritingProcess(schema, [transaction], { initialDoc: initialDoc('abc def') })
    expect(r.revisions.multiple_regions).toBe(1)
    expect(r.revisions.paragraph_boundary).toBe(0)
    expect(r.removedChars).toBe(2)
  })
  it('locates boundary pauses from current text including punctuation followed by a space', () => {
    const r = computeWritingProcess(schema, [edit(0, 1, 1, 'Hello. '), edit(3000, 8, 8, 'Next'), edit(6000, 12, 12, 'x')])
    expect(r.pauses.beforeSentence).toBe(1)
    expect(r.pauses.withinWord).toBe(1)
  })
  it('withholds observations if an apparently valid replay disagrees with the final document', () => {
    const r = computeWritingProcess(schema, [edit(0, 1, 1, 'abc'), edit(100, 1, 2)], { finalDoc: initialDoc('different') })
    expect(r.status).toBe('unavailable')
    expect(r.reason).toBe('final_document_mismatch')
    expect(r.revisionEpisodes).toBe(0)
    expect(r.examples).toEqual([])
  })
  it('does not treat formatting substitutions as revisions, or structural tokens as text', () => {
    const formatted = { ...edit(0, 1, 4, 'abc'), steps: [{ stepType: 'replace', from: 1, to: 4, slice: { content: [{ type: 'text', text: 'abc', marks: [{ type: 'strong' }] }] } }] }
    const r = computeWritingProcess(schema, [formatted], { initialDoc: initialDoc('abc') })
    expect(r.removedChars).toBe(0)
    expect(r.revisionEpisodes).toBe(0)
  })
})

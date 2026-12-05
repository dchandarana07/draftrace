/**
 * "Insert into document" used to drop any whole Ask AI answer into the essay,
 * labelled only in a hover tooltip. Now: one-click insert for short answers
 * only, the button says what the text becomes, and an insert still records
 * exactly as before (an 'ai' transaction carrying the inserted text).
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { getSchema } from '@tiptap/core'
import type { Schema } from '@tiptap/pm/model'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import { extensions } from '../src/editor/extensions'
import { AI_INSERT_MAX_WORDS, aiInsertTransaction, canInsertAiAnswer } from '../src/editor/aiInsert'
import { Message } from '../src/editor/Sidebar'
import { clearAiMessages, matchesAiMessage, registerAiMessage } from '../src/lib/aiSourceRegistry'

const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ')
const short = 'A thesis is the one claim your essay argues for.'
const long = words(AI_INSERT_MAX_WORDS + 1)

describe('which answers can be inserted', () => {
  it('allows short answers up to the limit, refuses longer and empty ones', () => {
    expect(canInsertAiAnswer(short)).toBe(true)
    expect(canInsertAiAnswer(words(AI_INSERT_MAX_WORDS))).toBe(true)
    expect(canInsertAiAnswer(long)).toBe(false)
    expect(canInsertAiAnswer('   ')).toBe(false)
  })
})

describe('the insert transaction', () => {
  const schema = getSchema(extensions) as Schema
  const base = EditorState.create({
    schema,
    doc: schema.nodeFromJSON({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'My draft here.' }] }] }),
  })
  it('replaces the selection and tags exactly the inserted text as AI', () => {
    // Select "draft" (positions 4..9 inside the paragraph).
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 4, 9)))
    const tr = aiInsertTransaction(state, 'thesis')
    // The recorder classifies on this meta and takes the inserted length from it.
    expect(tr.getMeta('aiInsert')).toBe('thesis')
    expect(state.apply(tr).doc.textContent).toBe('My thesis here.')
  })
  it('a copy of part of an answer still records as AI when pasted', () => {
    clearAiMessages()
    registerAiMessage(long)
    expect(matchesAiMessage(long.split(' ').slice(5, 30).join(' '))).toBe(true)
    clearAiMessages()
  })
})

describe('the answer bubble', () => {
  const render = (content: string, opts: { neutralLabel?: boolean; latest?: boolean; inserted?: boolean } = {}) =>
    renderToStaticMarkup(createElement(Message, { role: 'assistant', content, streaming: false, onInsert: () => undefined, ...opts }))

  it('labels the button with what the text becomes, visibly (not only in a tooltip)', () => {
    const html = render(short)
    expect(html).toMatch(/>Insert as AI text</)
    // Visible by default — it no longer appears only on hover.
    expect(html).not.toMatch(/opacity-0/)
  })
  it('says so after inserting', () => {
    expect(render(short, { inserted: true })).toMatch(/Inserted — marked as AI text in your writing record/)
  })
  it('offers no insert for a long answer, and explains once (on the latest answer)', () => {
    expect(render(long)).not.toMatch(/<button/)
    expect(render(long)).not.toMatch(/Only short answers/)
    expect(render(long, { latest: true })).toMatch(new RegExp(`Only short answers \\(up to ${AI_INSERT_MAX_WORDS} words\\) can be inserted`))
  })
  it('keeps the blind quiz free of recording language', () => {
    for (const html of [render(short, { neutralLabel: true, inserted: true }), render(long, { neutralLabel: true, latest: true })]) {
      expect(html).not.toMatch(/record|AI text|marked/i)
    }
    expect(render(short, { neutralLabel: true })).toMatch(/>Insert at cursor</)
  })
})

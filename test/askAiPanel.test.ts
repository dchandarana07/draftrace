/** The student's Ask AI panel (static renders, no browser): audit batch 4,
 *  items 36, 37, 42, 44, 45 and 54. The chat hook is replaced by a stub so
 *  each state the hook can be in is rendered directly. */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Schema } from '@tiptap/pm/model'
import { EditorState, Plugin, TextSelection } from '@tiptap/pm/state'
import type { Editor } from '@tiptap/react'

const chat = vi.hoisted(() => ({
  value: {} as Record<string, unknown>,
}))
vi.mock('../src/hooks/useChat', () => ({ useChat: () => chat.value }))
import { Sidebar, insertAiAnswer } from '../src/editor/Sidebar'

const base = () => ({ messages: [], isStreaming: false, error: null, errorCode: null, status: null, send: async () => true, stop: () => {}, reset: () => {} })
const render = (props: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(Sidebar, {
  editor: null, sessionId: 's', open: true, tab: 'ask', onTabChange: () => undefined, onClose: () => undefined, sources: [], ...props,
}))
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ')

beforeEach(() => { chat.value = base() })

describe('Ask AI panel states', () => {
  it('shows why a question could not be sent even before any message exists (item 37)', () => {
    chat.value = { ...base(), error: 'Chat history could not be loaded. Send a question to try again.' }
    const t = text(render())
    expect(t).toContain('Chat history could not be loaded')
    expect(t).toContain('Context-aware') // the intro is still there
  })
  it('takes the level the server enforces over the page’s assignment list (item 44)', () => {
    chat.value = { ...base(), status: { enabled: true, level: 'clarify', available: true } }
    const t = text(render({ aiLevel: undefined }))
    expect(t).toContain('AI assistant · Clarify only')
    expect(t).not.toContain('I can read your draft')
  })
  it('an assignment with Ask AI off says so calmly and takes no questions (item 44)', () => {
    chat.value = { ...base(), status: { enabled: false, level: 'coach', available: true } }
    const html = render()
    expect(text(html)).toContain('Ask AI is turned off for this assignment. You can keep writing.')
    expect(text(html)).not.toContain('Summarize my draft so far')
    expect(html).toMatch(/<textarea[^>]*disabled/)
  })
  it('a deployment without an assistant says so plainly, up front (item 54)', () => {
    chat.value = { ...base(), status: { enabled: true, level: 'coach', available: false } }
    const html = render({ askOnly: true })
    expect(text(html)).toContain('Ask AI isn’t available right now. You can keep writing.')
    expect(text(html)).not.toMatch(/free assistant|configured/)
    expect(html).toMatch(/<textarea[^>]*disabled/)
  })
  it('the same notice after the server refuses for that reason', () => {
    chat.value = { ...base(), errorCode: 'ai_not_configured', error: 'Ask AI isn’t available right now. You can keep writing.' }
    expect(text(render())).toContain('available right now')
  })
  it('“Hide messages” replaces “Clear conversation” and says the messages stay saved (item 42)', () => {
    chat.value = { ...base(), messages: [{ id: 'q', role: 'user', content: 'What is a thesis?' }, { id: 'a', role: 'assistant', content: 'A claim someone could dispute.' }] }
    const html = render()
    expect(html).not.toContain('Clear conversation')
    expect(text(html)).toContain('Hide messages')
    expect(html).toContain('They stay saved in your writing record, your instructor can see them, and the assistant still remembers the last few.')
    // Quiz wording says the same without the recording language.
    expect(render({ askOnly: true })).toContain('They stay saved with your submission')
  })
  it('an answer that repeats the student’s own question keeps its Insert button (item 36 is annotate-only)', () => {
    const EXT = 'The Treaty of Westphalia in 1648 established the modern principle of state sovereignty, ending decades of religious war.'
    chat.value = { ...base(), messages: [
      { id: 'q', role: 'user', content: `Repeat this back exactly: ${EXT}` },
      { id: 'a', role: 'assistant', content: `Sure: ${EXT}` },
    ] }
    const t = text(render())
    expect(t).toContain('Insert as AI text')
    expect(t).not.toMatch(/repeats your (own )?question|nothing new to insert/)
    expect(text(render({ askOnly: true }))).toContain('Insert at cursor')
  })
  it('an ordinary short answer keeps its Insert button', () => {
    chat.value = { ...base(), messages: [
      { id: 'q', role: 'user', content: 'What is a thesis?' },
      { id: 'a', role: 'assistant', content: 'A thesis is a claim someone could reasonably dispute.' },
    ] }
    expect(text(render())).toContain('Insert as AI text')
  })
})

describe('Insert says what actually happened (item 45)', () => {
  const schema = new Schema({ nodes: { doc: { content: 'block+' }, paragraph: { group: 'block', content: 'text*' }, question: { group: 'block', content: 'text*' }, text: {} } })
  const start = () => schema.node('doc', null, [schema.node('question', null, [schema.text('Q1. Define entropy.')]), schema.node('paragraph', null, [schema.text('My answer')])])
  // Like LockedTemplate: refuse any change to the question block.
  const lock = new Plugin({ filterTransaction: (tr, state) => !tr.docChanged || tr.doc.firstChild!.eq(state.doc.firstChild!) })
  const fakeEditor = (selFrom: number, selTo: number) => {
    let state = EditorState.create({ doc: start(), plugins: [lock] })
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, selFrom, selTo)))
    const view = { get state() { return state }, dispatch: (tr: never) => { state = state.apply(tr) }, coordsAtPos: () => ({ left: 0, right: 0, top: 0, bottom: 0 }) }
    return { isDestroyed: false, isEditable: true, get state() { return state }, view, commands: { focus: () => true } } as unknown as Editor
  }
  beforeEach(() => { vi.stubGlobal('requestAnimationFrame', () => 0) })
  afterEach(() => vi.unstubAllGlobals())

  it('reports an insert the quiz template refused as not inserted', () => {
    const editor = fakeEditor(2, 25) // selection covers the question and the answer
    expect(insertAiAnswer(editor, 'Entropy measures disorder.')).toBe(false)
    expect(editor.state.doc.eq(start())).toBe(true)
  })
  it('reports a real insert as inserted', () => {
    const editor = fakeEditor(23, 23) // a caret in the answer
    expect(insertAiAnswer(editor, 'Entropy measures disorder.')).toBe(true)
    expect(editor.state.doc.textContent).toContain('Entropy measures disorder.')
  })
})

/**
 * One word count on the writing page, with the instructor report's definition.
 * Before: the status bar used TipTap CharacterCount (splits on ' ' only) and
 * the strip under it split getText() on any whitespace, so a code block, a tab
 * or a non-breaking space showed two different totals stacked together — and
 * a live words-per-minute gauge sat beside "visible to your instructor".
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { getSchema } from '@tiptap/core'
import type { Schema } from '@tiptap/pm/model'
import { extensions } from '../src/editor/extensions'
import { countWords } from '../src/lib/categories'
import { docStats, nodeWords } from '../src/editor/docStats'
import { StatusBar, recordingDisclosure } from '../src/editor/StatusBar'

const schema = getSchema(extensions) as Schema
const t = (text: string) => ({ type: 'text', text })
const doc = schema.nodeFromJSON({
  type: 'doc',
  content: [
    { type: 'paragraph', content: [t('One two\tthree')] },
    { type: 'codeBlock', content: [t('let a = 1\nlet b = 2')] },
    { type: 'paragraph', content: [t('four'), { type: 'hardBreak' }, t('five')] },
    { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [t('six')] }] }] },
  ],
})
/** What TipTap CharacterCount.words() computes (its default wordCounter). */
const characterCountWords = doc.textBetween(0, doc.content.size, ' ', ' ').split(' ').filter((w) => w !== '').length

describe('docStats', () => {
  it('reproduces the old disagreement', () => {
    expect(characterCountWords).not.toBe(docStats(doc).words)
  })
  it('counts words the way the instructor report does', () => {
    // one two three | let a = 1 let b = 2 | four five | six
    expect(docStats(doc).words).toBe(3 + 8 + 2 + 1)
    expect(docStats(doc).words).toBe(countWords(doc.textBetween(0, doc.content.size, '\n', '\n')))
  })
  it('never glues words across blocks or line breaks', () => {
    const glued = schema.nodeFromJSON({ type: 'doc', content: [{ type: 'paragraph', content: [t('end')] }, { type: 'paragraph', content: [t('start')] }] })
    expect(docStats(glued).words).toBe(2)
    expect(nodeWords(doc.child(2))).toBe(2)
  })
  it('counts characters by code point, without paragraph breaks', () => {
    const d = schema.nodeFromJSON({ type: 'doc', content: [{ type: 'paragraph', content: [t('ab 😀')] }, { type: 'paragraph', content: [t('c')] }] })
    expect(docStats(d).characters).toBe(5)
  })
  it('empty document: zero words, no read time', () => {
    const empty = schema.nodeFromJSON({ type: 'doc', content: [{ type: 'paragraph' }] })
    expect(docStats(empty)).toEqual({ words: 0, characters: 0, readMinutes: 0 })
  })
})

describe('StatusBar', () => {
  const fakeEditor = { state: { doc }, isDestroyed: false, on: () => undefined, off: () => undefined }
  const render = (forAssignment?: boolean) => renderToStaticMarkup(createElement(StatusBar, {
    editor: fakeEditor as never, saveState: 'saved', lastSavedAt: null, forAssignment,
  }))
  it('shows the one count, and no speed gauge', () => {
    const html = render()
    expect(html).toContain('14 words')
    expect(html).not.toMatch(/wpm|idle|last 30s/i)
  })
  it('does not announce the count on every keystroke', () => {
    // The save line's own sr-only status (spokenSave) is a sibling live
    // region that speaks only save-state changes; it is not around the count.
    const html = render().replace(/<span[^>]*data-testid="save-spoken"[^>]*>[^<]*<\/span>/, '')
    expect(html).not.toContain('save-spoken')
    const stats = html.slice(html.indexOf('data-testid="doc-stats"') - 200, html.indexOf('data-testid="doc-stats"'))
    expect(stats).not.toMatch(/aria-live/)
  })
  it('keeps a plain, legible disclosure that matches where the document goes', () => {
    expect(render()).toContain(recordingDisclosure(true))
    expect(recordingDisclosure(true)).toMatch(/recorded and visible to your instructor/)
    expect(render(false)).toContain('not part of an assignment')
    expect(render(false)).not.toContain('visible to your instructor')
    // The site administrator's overview lists personal documents under
    // "Other sessions (no assignment)", so the copy must not say no one sees it.
    expect(recordingDisclosure(false)).toMatch(/site administrator can still see it/)
    expect(recordingDisclosure(false)).not.toMatch(/does not appear in any instructor/)
    expect(render(false)).toContain('site administrator can still see it')
    // The old strip was 10px slate-400; the disclosure is now body-size text.
    expect(render()).not.toMatch(/text-\[10px\]/)
  })
})

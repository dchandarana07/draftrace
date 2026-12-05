/**
 * Local recovery copies are the editor's document JSON. Students were handed
 * that raw JSON as their "copy"; recoveryText turns it into readable text,
 * without needing the editor schema (copies can come from older builds).
 */
import { describe, expect, it } from 'vitest'
import { getSchema } from '@tiptap/core'
import type { Schema } from '@tiptap/pm/model'
import { extensions } from '../src/editor/extensions'
import { recoveryText } from '../src/lib/recoveryText'

const p = (...content: unknown[]) => ({ type: 'paragraph', content })
const t = (text: string, marks?: unknown[]) => ({ type: 'text', text, ...(marks ? { marks } : {}) })

describe('recoveryText', () => {
  it('turns a document into paragraphs of plain text', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [t('My essay')] },
        p(t('First '), t('bold', [{ type: 'bold' }]), t(' paragraph.')),
        p(t('Line one'), { type: 'hardBreak' }, t('line two')),
        { type: 'paragraph' },
        p(t('Last.')),
      ],
    }
    expect(recoveryText(JSON.stringify(doc))).toBe('My essay\n\nFirst bold paragraph.\n\nLine one\nline two\n\nLast.\n')
  })

  it('keeps list, quote, task and table structure readable', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'bulletList', content: [
          { type: 'listItem', content: [p(t('apples')), { type: 'bulletList', content: [{ type: 'listItem', content: [p(t('green'))] }] }] },
          { type: 'listItem', content: [p(t('pears'))] },
        ] },
        { type: 'orderedList', attrs: { start: 3 }, content: [{ type: 'listItem', content: [p(t('third'))] }, { type: 'listItem', content: [p(t('fourth'))] }] },
        { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: true }, content: [p(t('done'))] }, { type: 'taskItem', attrs: { checked: false }, content: [p(t('todo'))] }] },
        { type: 'blockquote', content: [p(t('Question 1. Why?')), p(t('Because.'))] },
        { type: 'table', content: [
          { type: 'tableRow', content: [{ type: 'tableHeader', content: [p(t('A'))] }, { type: 'tableHeader', content: [p(t('B'))] }] },
          { type: 'tableRow', content: [{ type: 'tableCell', content: [p(t('1'))] }, { type: 'tableCell', content: [p(t('2'))] }] },
        ] },
        { type: 'image', attrs: { src: 'data:image/png;base64,AAAA', alt: 'chart' } },
        { type: 'codeBlock', content: [t('x = 1\ny = 2')] },
      ],
    }
    expect(recoveryText(JSON.stringify(doc))).toBe([
      '- apples\n  - green\n- pears',
      '3. third\n4. fourth',
      '[x] done\n[ ] todo',
      '> Question 1. Why?\n>\n> Because.',
      'A | B\n1 | 2',
      '[image: chart]',
      'x = 1\ny = 2',
    ].join('\n\n') + '\n')
  })

  it('never inlines image data', () => {
    const doc = { type: 'doc', content: [p(t('see')), { type: 'image', attrs: { src: 'data:image/png;base64,' + 'A'.repeat(5000) } }] }
    const text = recoveryText(JSON.stringify(doc))!
    expect(text).not.toMatch(/base64/)
    expect(text).toBe('see\n\n[image]\n')
  })

  it('reads the text of node types it does not know, and never throws', () => {
    const doc = { type: 'doc', content: [{ type: 'mysteryBlock', content: [t('kept text')] }, { type: 'paragraph', content: 'not-an-array' }, null, 42] }
    expect(recoveryText(JSON.stringify(doc))).toBe('kept text\n')
    expect(recoveryText('{')).toBe('{')
    expect(recoveryText('null')).toBeNull()
    expect(recoveryText(JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] }))).toBeNull()
    expect(recoveryText('')).toBeNull()
    expect(recoveryText(null)).toBeNull()
  })

  it('agrees with the editor on the words of a real document', () => {
    const schema = getSchema(extensions) as Schema
    const node = schema.nodeFromJSON({
      type: 'doc',
      content: [p(t('Alpha beta.')), { type: 'bulletList', content: [{ type: 'listItem', content: [p(t('gamma'))] }] }, p(t('delta'), { type: 'hardBreak' }, t('epsilon'))],
    })
    const words = (s: string) => s.replace(/^[-\d.[\]x>]+ /gm, '').split(/\s+/).filter(Boolean)
    expect(words(recoveryText(JSON.stringify(node.toJSON()))!)).toEqual(words(node.textBetween(0, node.content.size, '\n', '\n')))
  })
})

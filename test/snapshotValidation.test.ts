import { describe, expect, it } from 'vitest'
import { parseDocument, parseSnapshot } from '../server/lib/snapshotValidation'
import { getSchema } from '@tiptap/core'
import { extensions } from '../src/editor/extensions'

const empty = { type: 'doc', content: [{ type: 'paragraph' }] }
const linked = (attrs: unknown) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'link', marks: [{ type: 'link', attrs }] }] }] })
const pictured = (attrs: unknown) => ({ type: 'doc', content: [{ type: 'image', attrs }] })

describe('snapshot admission', () => {
  it('accepts a valid empty document', () => {
    expect(parseSnapshot(0, empty).content).toMatchObject(empty)
  })
  it.each([null, undefined, '1', NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid timestamp %s', (ts) => {
    expect(() => parseSnapshot(ts, empty)).toThrow()
  })
  it.each([
    null, [], {}, { type: 'text', text: 'wrong root' },
    { type: 'doc', content: [{ type: 'unknown' }] },
    { type: 'doc', content: [{ type: 'text', text: 'wrong child' }] },
    { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'NUL\0' }] }] },
    { type: 'doc', content: [{ type: 'paragraph', attrs: { 'bad\0key': 'value' } }] },
  ])('rejects invalid document %j', (content) => {
    expect(() => parseSnapshot(1, content)).toThrow()
  })
  it('rejects excessive nesting before invoking the recursive document parser', () => {
    let content: object = { type: 'paragraph' }
    for (let i = 0; i < 110; i++) content = { type: 'blockquote', content: [content] }
    expect(() => parseSnapshot(1, { type: 'doc', content: [content] })).toThrow('document too complex')
  })

  it('guards the actual schema renderer crash that doc.check does not catch', () => {
    const schema = getSchema(extensions)
    const content = linked({ href: { bad: true } })
    const node = schema.nodeFromJSON(content)
    expect(() => node.check()).not.toThrow()
    const mark = node.firstChild!.firstChild!.marks[0]
    expect(() => schema.marks.link.spec.toDOM!(mark, true)).toThrow(/replace/)
    expect(() => parseDocument(content)).toThrow('invalid link href')
  })

  it.each([
    linked({ href: { bad: true } }), linked({ href: ['https://example.com'] }),
    linked({ href: 1 }), linked({ href: true }), linked({ target: {} }),
    linked({ rel: [] }), linked({ class: false }), linked([]), linked('bad'),
    pictured({ src: { bad: true } }), pictured({ src: ['image.png'] }),
    pictured({ src: 1 }), pictured({ src: true }), pictured({ alt: {} }),
    pictured({ title: [] }), pictured([]), pictured('bad'),
  ])('rejects malformed link/image shapes in both entry points: %j', (content) => {
    expect(() => parseSnapshot(1, content)).toThrow()
    expect(() => parseDocument(content)).toThrow()
  })

  it.each([
    linked({ href: 'https://example.com', target: '_blank', rel: 'noopener', class: 'citation' }),
    linked({ href: '/relative', target: null }), linked({ href: null }), linked(null),
    pictured({ src: 'data:image/png;base64,aGVsbG8=', alt: 'Image', title: null }),
    pictured({ src: '/relative.png', alt: null }), pictured({ src: null }), pictured(null),
  ])('preserves supported string/null attributes: %j', (content) => {
    expect(() => parseSnapshot(1, content)).not.toThrow()
    expect(() => parseDocument(content)).not.toThrow()
  })
})

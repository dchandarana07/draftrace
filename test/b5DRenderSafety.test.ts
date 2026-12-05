/**
 * Item 9: style attributes a student controls must not reach the instructor's
 * report as free CSS. A forged step could set textStyle.color to
 * "red; position: fixed; inset: 0" or textAlign to "left; display: none" and
 * hide or cover text in the report. The fix is render-side only: the document
 * JSON (and therefore the replay) keeps the value; the DOM does not get it.
 */
import { describe, expect, it } from 'vitest'
import { getSchema } from '@tiptap/core'
import type { DOMOutputSpec, Mark, Node as PMNode } from '@tiptap/pm/model'
import { extensions, isSafeCssColor } from '../src/editor/extensions'

const schema = getSchema(extensions)

function attrsOf(spec: DOMOutputSpec): Record<string, string> {
  const arr = spec as unknown as [string, Record<string, string>?]
  return (arr[1] && typeof arr[1] === 'object' && !Array.isArray(arr[1]) ? arr[1] : {}) as Record<string, string>
}
const markDom = (m: Mark) => attrsOf(schema.marks[m.type.name].spec.toDOM!(m, true))
const nodeDom = (n: PMNode) => attrsOf(schema.nodes[n.type.name].spec.toDOM!(n))

const forged = 'red; position: fixed; inset: 0; z-index: 2147483647; background: white; font-size: 40px'

describe('render-side style allowlist (item 9)', () => {
  it('drops an injected colour from the DOM but keeps it in the JSON', () => {
    const json = {
      type: 'doc',
      content: [{ type: 'paragraph', attrs: { textAlign: null }, content: [{ type: 'text', text: 'hidden', marks: [{ type: 'textStyle', attrs: { color: forged } }] }] }],
    }
    const doc = schema.nodeFromJSON(json)
    doc.check()
    // JSON round-trip unchanged: the replay and stored record are untouched.
    expect(doc.toJSON()).toEqual(json)
    const mark = doc.firstChild!.firstChild!.marks[0]
    expect(markDom(mark).style ?? '').not.toContain('position')
    expect(markDom(mark).style ?? '').not.toContain('color')
  })

  it('keeps every colour a browser hands the editor on paste', () => {
    // Color.parseHTML reads element.style.color, which the browser normalises.
    const legit = [
      'rgb(0, 0, 0)', 'rgba(255, 0, 0, 0.5)', 'rgb(0 0 0 / 50%)', 'red', 'transparent', 'currentcolor',
      '#1a2b3c', 'hsl(120deg 50% 50%)', 'oklch(0.7 0.1 200)', 'color(srgb 1 0 0)', 'var(--accent)',
      'color-mix(in srgb, red 40%, blue)', 'lab(50% 40 59.5)',
    ]
    for (const c of legit) {
      expect(isSafeCssColor(c), c).toBe(true)
      const mark = schema.marks.textStyle.create({ color: c })
      expect(markDom(mark).style).toBe(`color: ${c}`)
    }
  })

  it('refuses CSS that could start a second declaration', () => {
    for (const c of [forged, 'red;display:none', 'red}', 'red !important', '"red"', 'red\\3b display:none', 'a'.repeat(300), '', 12 as unknown as string]) {
      expect(isSafeCssColor(c), String(c)).toBe(false)
    }
  })

  it('renders only the configured text alignments', () => {
    for (const a of ['left', 'center', 'right', 'justify']) {
      const p = schema.nodes.paragraph.create({ textAlign: a })
      expect(nodeDom(p).style).toBe(`text-align: ${a}`)
      const h = schema.nodes.heading.create({ level: 2, textAlign: a })
      expect(nodeDom(h).style).toBe(`text-align: ${a}`)
    }
    const json = { type: 'doc', content: [{ type: 'paragraph', attrs: { textAlign: 'left; position:fixed; top:0' }, content: [{ type: 'text', text: 'x' }] }] }
    const doc = schema.nodeFromJSON(json)
    expect(doc.toJSON()).toEqual(json)
    expect(nodeDom(doc.firstChild!).style ?? '').toBe('')
  })

  it('does not let a forged column width write into the table style', () => {
    const cell = (colwidth: unknown) => ({ type: 'tableCell', attrs: { colspan: 1, rowspan: 1, colwidth }, content: [{ type: 'paragraph', attrs: { textAlign: null } }] })
    const json = {
      type: 'doc',
      content: [{ type: 'table', content: [{ type: 'tableRow', content: [cell(['1px; position: fixed; inset: 0']), cell([120])] }] }],
    }
    const doc = schema.nodeFromJSON(json)
    expect(doc.toJSON()).toEqual(json)
    const spec = schema.nodes.table.spec.toDOM!(doc.firstChild!) as unknown as [string, Record<string, string>, [string, object, ...Array<[string, Record<string, string>]>]]
    const style = spec[1].style
    expect(style).not.toContain('position')
    expect(style).toBe('min-width: 145px')
    const cols = spec[2].slice(2) as Array<[string, Record<string, string>]>
    expect(cols.map((c) => c[1].style)).toEqual(['min-width: 25px', 'width: 120px'])
  })

  it('keeps a real table width exactly as before', () => {
    const cell = (w: number) => ({ type: 'tableCell', attrs: { colspan: 1, rowspan: 1, colwidth: [w] }, content: [{ type: 'paragraph', attrs: { textAlign: null } }] })
    const doc = schema.nodeFromJSON({ type: 'doc', content: [{ type: 'table', content: [{ type: 'tableRow', content: [cell(100), cell(10)] }] }] })
    const spec = schema.nodes.table.spec.toDOM!(doc.firstChild!) as unknown as [string, Record<string, string>, [string, object, ...Array<[string, Record<string, string>]>]]
    expect(spec[1].style).toBe('width: 110px')
    expect((spec[2].slice(2) as Array<[string, Record<string, string>]>).map((c) => c[1].style)).toEqual(['width: 100px', 'width: 25px'])
  })

  it('does not render a class on a link, so the app\'s own classes cannot hide or cover text', () => {
    const mark = schema.marks.link.create({ href: 'https://example.com', class: 'fixed inset-0 z-50 bg-white' })
    const dom = markDom(mark)
    expect(dom.class ?? null).toBeNull()
    expect(dom.href).toBe('https://example.com')
    expect(dom.rel).toBe('noopener noreferrer')
    // Still in the document itself.
    expect(mark.attrs.class).toBe('fixed inset-0 z-50 bg-white')
  })

  it('renders a code block language class only for a single language token', () => {
    const code = (language: unknown) => {
      const spec = schema.nodes.codeBlock.spec.toDOM!(schema.nodes.codeBlock.create({ language })) as unknown as [string, object, [string, { class: string | null }, 0]]
      return spec[2][1].class
    }
    expect(code('python')).toBe('language-python')
    expect(code('c++')).toBe('language-c++')
    expect(code('objective-c')).toBe('language-objective-c')
    expect(code(null)).toBeNull()
    expect(code('x hidden fixed')).toBeNull()
    expect(code('x"><img')).toBeNull()
  })

  it('leaves the schema attributes unchanged', () => {
    expect(Object.keys(schema.marks.textStyle.spec.attrs ?? {})).toEqual(['color'])
    expect(Object.keys(schema.nodes.paragraph.spec.attrs ?? {})).toEqual(['textAlign'])
    expect(Object.keys(schema.nodes.tableCell.spec.attrs ?? {}).sort()).toEqual(['colspan', 'colwidth', 'rowspan'])
    expect(Object.keys(schema.marks.link.spec.attrs ?? {}).sort()).toEqual(['class', 'href', 'rel', 'target'])
    expect(Object.keys(schema.nodes.codeBlock.spec.attrs ?? {})).toEqual(['language'])
  })
})

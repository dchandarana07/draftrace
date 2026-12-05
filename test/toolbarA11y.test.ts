/**
 * The formatting toolbar's icon buttons had a tooltip `title` and no
 * accessible name, so a screen reader announced ~25 unlabeled "button"s.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Toolbar, shortcutText } from '../src/editor/Toolbar'

const active = new Set(['bold', 'bulletList'])
const fakeEditor = {
  isActive: (name: unknown) => typeof name === 'string' && active.has(name),
  getAttributes: () => ({}),
}
const html = renderToStaticMarkup(createElement(Toolbar, { editor: fakeEditor as never }))
const buttons = html.match(/<button[^>]*>/g) ?? []

describe('Toolbar accessibility', () => {
  it('renders the whole toolbar', () => {
    expect(buttons.length).toBeGreaterThanOrEqual(25)
  })
  it('gives every icon button an accessible name', () => {
    for (const b of buttons) expect(b).toMatch(/aria-label="[^"]+"/)
  })
  it('says which formatting is on, and only toggles carry a pressed state', () => {
    expect(html).toMatch(/aria-label="Bold" aria-pressed="true"/)
    expect(html).toMatch(/aria-label="Italic" aria-pressed="false"/)
    expect(html).toMatch(/aria-label="Bullet list" aria-pressed="true"/)
    expect(html).not.toMatch(/aria-label="Undo" aria-pressed/)
    expect(html).not.toMatch(/aria-label="Insert table" aria-pressed/)
  })
  it('hides the icons themselves from assistive tech', () => {
    const svgs = html.match(/<svg[^>]*>/g) ?? []
    expect(svgs.length).toBeGreaterThan(0)
    // Each icon sits inside an aria-hidden wrapper.
    expect(html.split('<span aria-hidden="true" class="inline-flex"><svg').length - 1).toBe(svgs.length)
  })
  it('names the shortcut for the platform', () => {
    expect(shortcutText('mod+shift+Z', true)).toEqual({ shown: '⇧⌘Z', aria: 'Meta+Shift+Z' })
    expect(shortcutText('mod+B', false)).toEqual({ shown: 'Ctrl+B', aria: 'Control+B' })
  })
  it('scrolls sideways on phones instead of wrapping into rows', () => {
    expect(html).toMatch(/role="toolbar"[^>]*class="[^"]*flex-nowrap[^"]*overflow-x-auto[^"]*md:flex-wrap/)
  })
})

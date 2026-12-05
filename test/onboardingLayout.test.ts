/**
 * The first-run dialog must never trap a student on a short screen (a phone
 * held sideways, a short LMS iframe). The student cannot skip it (consent is
 * required) and no document is created until "Start writing" is pressed, so
 * the button has to stay reachable: the overlay scrolls, and the card is
 * centred with auto margins so its top is reachable when it overflows
 * (`items-center` would push the overflow past both edges).
 *
 * This checks the classes that produce that layout; the geometry itself was
 * measured in a browser when the fix was made.
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { StudentOnboarding } from '../src/components/Onboarding'

const classOf = (html: string, marker: RegExp) => {
  const m = html.match(marker)
  expect(m, `no element matching ${marker}`).toBeTruthy()
  return m![1].split(/\s+/)
}

describe('first-run dialog on a short screen', () => {
  const html = renderToStaticMarkup(createElement(StudentOnboarding, { needed: true, onAcknowledge: vi.fn(async () => {}) }))

  it('the overlay scrolls instead of clipping the dialog', () => {
    const overlay = classOf(html, /^<div class="([^"]*fixed inset-0[^"]*)"/)
    expect(overlay).toContain('overflow-y-auto')
    // Centring the overflow would put the top of the card out of reach.
    expect(overlay).not.toContain('items-center')
  })

  it('the card is centred with auto margins, so it starts at the top when it is taller than the screen', () => {
    const card = classOf(html, /<div class="([^"]*)" role="dialog"/)
    expect(card).toContain('my-auto')
    expect(card).toContain('shrink-0')
  })

  it('the long notice region is sized against the small viewport (svh), not vh', () => {
    const src = readFileSync('src/components/Onboarding.tsx', 'utf8')
    expect(src).toMatch(/max-h-\[min\(\d+svh,24rem\)\]/)
    expect(src).not.toMatch(/max-h-\[min\(\d+vh,/)
  })
})

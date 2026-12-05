/** Review follow-up: the instructor pages and the coding entry are lazy
 *  routes. A chunk that fails to load (a redeploy replaced it, or the
 *  connection dropped) used to unmount the whole app: a blank page. Every
 *  lazy route now sits inside PageLoadBoundary, which shows a short message
 *  and a Reload button. */
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { PageLoadBoundary, isChunkLoadError, pageLoadMessage } from '../src/components/PageLoadBoundary'

describe('PageLoadBoundary', () => {
  it('recognises a failed page download in each browser', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://x/assets/InstructorDetail-abc.js'))).toBe(true)
    expect(isChunkLoadError(new TypeError('error loading dynamically imported module'))).toBe(true)
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true)
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/x.css'))).toBe(true)
    expect(isChunkLoadError(new Error('Cannot read properties of undefined'))).toBe(false)
    expect(isChunkLoadError(null)).toBe(false)
  })

  it('catches the error and offers a reload instead of a blank page', () => {
    const err = new TypeError('Failed to fetch dynamically imported module: /assets/x.js')
    const state = PageLoadBoundary.getDerivedStateFromError(err)
    expect(state.error).toBe(err)
    const b = new PageLoadBoundary({ children: null })
    b.state = state
    const html = renderToStaticMarkup(b.render() as never)
    expect(html).toContain('role="alert"')
    expect(html).toContain('This page did not load.')
    expect(html).toContain('Reload')
    expect(pageLoadMessage(new Error('boom')).title).toBe('Something went wrong showing this page.')
  })

  it('going to another page clears the message; the same page keeps it', () => {
    const b = new PageLoadBoundary({ children: null, resetKey: '/instructor/sessions/b' })
    b.state = { error: new Error('x') }
    const calls: unknown[] = []
    b.setState = ((s: unknown) => { calls.push(s) }) as never
    b.componentDidUpdate({ children: null, resetKey: '/instructor/sessions/b' })
    expect(calls).toEqual([])
    b.componentDidUpdate({ children: null, resetKey: '/instructor/sessions/a' })
    expect(calls).toEqual([{ error: null }])
    // Nothing to clear when nothing failed.
    b.state = { error: null }
    b.componentDidUpdate({ children: null, resetKey: '/elsewhere' })
    expect(calls).toHaveLength(1)
  })

  it('renders its page untouched when nothing failed', () => {
    const html = renderToStaticMarkup(createElement(PageLoadBoundary, { resetKey: '/a' }, createElement('p', null, 'page')))
    expect(html).toBe('<p>page</p>')
  })

  it('every lazy route in App is wrapped', () => {
    const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
    const lazyNames = [...app.matchAll(/const (\w+) = (?:lazy\(|codePage\()/g)].map((m) => m[1])
    expect(lazyNames.length).toBeGreaterThanOrEqual(9)
    for (const name of lazyNames) {
      expect(app).toContain(`element={<LazyPage><${name} /></LazyPage>}`)
    }
  })
})

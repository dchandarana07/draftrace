/**
 * The signed-out home (Landing) and the instructor tour: what a school's own
 * install shows when the demo is off, what the demo says the tool does, and
 * the tour naming every report label plus coding assignments. Also the server
 * bundle defaulting to production (scripts/build-server.mjs).
 */
import { describe, expect, it } from 'vitest'
import { createElement, Fragment } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { DEMO_DESCRIPTION, NO_DEMO_MESSAGE, SignedOutHome, landingFlags } from '../src/components/Landing'
import { INSTRUCTOR_STEPS } from '../src/components/Onboarding'
import { CATEGORY_META } from '../src/lib/categories'

describe('landingFlags', () => {
  it('an older server (no flags) keeps today’s demo and example', () => {
    expect(landingFlags({})).toEqual({ demo: true, demoExample: true, codeSignIn: false })
  })
  it('demo off hides the example too', () => {
    expect(landingFlags({ demo: false, demoExample: true, codeSignIn: true })).toEqual({ demo: false, demoExample: false, codeSignIn: true })
  })
  it('demo on without an example', () => {
    expect(landingFlags({ demo: true, demoExample: false })).toMatchObject({ demo: true, demoExample: false })
  })
  it('the contact address comes from the server, and only with the demo on', () => {
    expect(landingFlags({ demo: true }).contactEmail).toBeUndefined()
    expect(landingFlags({ demo: true, contactEmail: 'team@example.edu' }).contactEmail).toBe('team@example.edu')
    expect(landingFlags({ demo: false, contactEmail: 'team@example.edu' }).contactEmail).toBeUndefined()
  })
})

describe('the page without a demo', () => {
  const render = (codeSignIn: boolean, onContinue?: () => void) =>
    renderToStaticMarkup(createElement(SignedOutHome, { codeSignIn, onContinue }))
  it('sends people to their course, with no guest editor, demo or contact', () => {
    const html = render(false)
    expect(html).toContain(NO_DEMO_MESSAGE)
    expect(html).not.toMatch(/Try it|finished example|mailto:|live demo|Instructor sign-in/)
  })
  it('offers instructor sign-in only where code sign-in is on', () => {
    expect(render(true)).toContain('href="/api/auth/admin-login"')
    expect(render(true)).toContain('Instructor sign-in')
  })
  it('a returning guest can still reach their draft', () => {
    expect(render(false, () => undefined)).toContain('Continue writing')
  })
})

describe('what the demo says the tool does', () => {
  it('describes the recording, names unknown text, and does not claim authorship', () => {
    expect(DEMO_DESCRIPTION).not.toMatch(/four origins|every character/i)
    expect(DEMO_DESCRIPTION).toMatch(/unknown/)
    expect(DEMO_DESCRIPTION).toMatch(/do not establish who wrote it/)
    const src = readFileSync('src/components/Landing.tsx', 'utf8')
    expect(src).not.toContain('How was this written?')
  })
})

describe('instructor tour', () => {
  const text = INSTRUCTOR_STEPS.map((s) => `${s.title} ${renderToStaticMarkup(createElement(Fragment, null, s.body))}`)
    .join(' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
  it('names all five report labels, the unknown one included', () => {
    for (const c of ['typed', 'internal_ai', 'external_attributed', 'external_unattributed', 'residual'] as const) {
      expect(text).toContain(CATEGORY_META[c].label)
    }
  })
  it('mentions coding assignments and where they live', () => {
    expect(text).toMatch(/Coding assignments are marked Code/)
    expect(text).toMatch(/roster/)
  })
  it('still ends on “Investigate, then talk”', () => {
    expect(INSTRUCTOR_STEPS.at(-1)!.title).toBe('Investigate, then talk')
  })
})

describe('server bundle', () => {
  it('defaults NODE_ENV to production in every entry, without overriding an explicit value', () => {
    const src = readFileSync('scripts/build-server.mjs', 'utf8')
    expect(src).toMatch(/banner: \{ js: NODE_ENV_BANNER \}/)
    // All three entries use the shared options that carry the banner.
    expect(src.match(/build\(\{ \.\.\.shared,/g)).toHaveLength(3)
  })

  it('runs the banner: unset or empty NODE_ENV gives production; any other value is kept', () => {
    const src = readFileSync('scripts/build-server.mjs', 'utf8')
    const banner = /const NODE_ENV_BANNER = "([^"]+)"/.exec(src)![1]
    const after = (env: Record<string, string>) => {
      const process = { env: { ...env } }
      new Function('process', banner)(process)
      return process.env.NODE_ENV
    }
    expect(after({})).toBe('production')
    // A bare `NODE_ENV=` line in .env (or `-e NODE_ENV=`) is the same as unset, not development.
    expect(after({ NODE_ENV: '' })).toBe('production')
    expect(after({ NODE_ENV: 'development' })).toBe('development')
    expect(after({ NODE_ENV: 'production' })).toBe('production')
  })
})

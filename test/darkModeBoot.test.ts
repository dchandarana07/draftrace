/**
 * Dark mode used to be applied only after sign-in and document setup
 * (src/store/doc.ts init), so the landing page and every quiz page flashed
 * light — and the quiz never turned dark at all. index.html now applies the
 * stored preference before the first paint.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const html = readFileSync(join(root, 'index.html'), 'utf8')
const docStore = readFileSync(join(root, 'src/store/doc.ts'), 'utf8')
const quizPage = readFileSync(join(root, 'src/pages/Quiz.tsx'), 'utf8')

const inlineScript = (() => {
  const m = /<script>([\s\S]*?)<\/script>/.exec(html)
  if (!m) throw new Error('no inline theme script in index.html')
  return m[1]
})()

function boot(stored: string | null | 'throws', pathname = '/') {
  const classes = new Set<string>()
  const localStorage = {
    getItem: (key: string) => {
      if (stored === 'throws') throw new Error('SecurityError')
      return key === 'asu-writer:dark' ? stored : null
    },
  }
  const document = { documentElement: { classList: { add: (c: string) => classes.add(c) } } }
  new Function('localStorage', 'document', 'location', inlineScript)(localStorage, document, { pathname })
  return classes.has('dark')
}

describe('theme at boot', () => {
  it('applies a stored dark preference before React mounts', () => {
    expect(boot('1')).toBe(true)
    expect(boot('1', '/q/abc123')).toBe(true)
    expect(boot('1', '/instructor')).toBe(true)
  })
  it('stays light unless dark was explicitly chosen', () => {
    expect(boot(null)).toBe(false)
    expect(boot('0')).toBe(false)
  })
  it('survives blocked storage (third-party iframe)', () => {
    expect(boot('throws')).toBe(false)
  })
  it('leaves the coding workspace light (it has no dark styles)', () => {
    expect(boot('1', '/code')).toBe(false)
    expect(boot('1', '/coder')).toBe(true)
  })
  it('reads the same key the in-app toggle writes', () => {
    const keys = [...docStore.matchAll(/localStorage\.(?:get|set)Item\('([^']*dark[^']*)'/g)].map((m) => m[1])
    expect(keys.length).toBeGreaterThan(0)
    for (const k of keys) expect(inlineScript).toContain(`'${k}'`)
  })
  it('paints the page background dark before the app stylesheet loads', () => {
    expect(html).toMatch(/<style>[^<]*html\.dark\s*\{[^}]*background-color/)
  })
})

describe('quiz recovery banners have dark variants', () => {
  it('every amber recovery banner sets a dark background and text colour', () => {
    const banners = [...quizPage.matchAll(/className="([^"]*border-amber-300[^"]*)"/g)].map((m) => m[1])
    expect(banners.length).toBeGreaterThanOrEqual(3)
    for (const cls of banners) {
      expect(cls).toMatch(/dark:border-/)
      expect(cls).toMatch(/dark:text-/)
    }
  })
})

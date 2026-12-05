/**
 * Page text for two server changes: the coding roster says when it shows only
 * part of the attempts (server/routes/code.ts ROSTER_LIMIT, `capped`), and an
 * assignment-wide deletion names the writing sessions kept on a coding row
 * (opened before setup, which never deletes them) apart from the attempts.
 * The routes themselves are tested against PostgreSQL in codeServer.test.ts
 * and codeLaunch.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CodeRoster, rosterCappedText } from '../src/pages/code/CodeRoster'
import { deletedCodeDataText } from '../src/code/ui/DataControls'
import type { RosterResponse } from '../src/code/types'

const roster = (extra: Partial<RosterResponse> = {}): RosterResponse => ({
  assignment: { id: 'a1', title: 'Loops lab', lockAt: null } as RosterResponse['assignment'],
  config: { language: 'python', entry: 'main.py' },
  attempts: [],
  ...extra,
})
const page = (r: RosterResponse) => renderToStaticMarkup(createElement(CodeRoster, { roster: r, attemptHref: (id: string) => `/x/${id}` }))

describe('the roster says when it is partial', () => {
  it('names how many it shows, out of how many, and that counts cover only those', () => {
    expect(rosterCappedText({ shown: 2000, total: 2345 })).toBe('This list shows the first 2,000 of 2,345 attempts, by student name. The counts, filters and notes about the same name or browser on this page cover only those.')
  })
  it('the page shows it only when the server says the list was cut', () => {
    expect(page(roster())).not.toContain('data-testid="roster-capped"')
    const html = page(roster({ capped: { shown: 2000, total: 2001 } }))
    expect(html).toContain('data-testid="roster-capped"')
    expect(html).toContain('This list shows the first 2,000 of 2,001 attempts, by student name.')
  })
})

describe('assignment-wide deletion on a coding assignment', () => {
  it('counts attempts as attempts, and kept writing sessions apart', () => {
    expect(deletedCodeDataText({ attempts: 3, sessions: 0 })).toBe('Deleted 3 student attempts.')
    expect(deletedCodeDataText({ attempts: 1, sessions: 0 })).toBe('Deleted 1 student attempt.')
    expect(deletedCodeDataText({ attempts: 3, sessions: 2 })).toBe('Deleted 3 student attempts and 2 writing sessions opened before this was a coding assignment.')
    expect(deletedCodeDataText({ attempts: 1, sessions: 1 })).toBe('Deleted 1 student attempt and 1 writing session opened before this was a coding assignment.')
  })
})

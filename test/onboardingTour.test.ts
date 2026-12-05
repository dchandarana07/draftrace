/**
 * The instructor's first-run tour describes the report that exists: its
 * category names and review-priority labels come from the same constants the
 * report renders, and it does not mention removed scores or overclaim the
 * replay.
 */
import { describe, expect, it } from 'vitest'
import { createElement, Fragment } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { INSTRUCTOR_STEPS } from '../src/components/Onboarding'
import { CATEGORY_META } from '../src/lib/categories'
import { REVIEW_BAND_LABEL } from '../src/lib/verdict'

const text = INSTRUCTOR_STEPS.map((s) => `${s.title} ${renderToStaticMarkup(createElement(Fragment, null, s.body))}`)
  .join(' ')
  .replace(/<[^>]+>/g, '')

describe('instructor onboarding tour', () => {
  it('uses the report’s own labels', () => {
    for (const c of ['typed', 'internal_ai', 'external_attributed', 'external_unattributed'] as const) {
      expect(text).toContain(CATEGORY_META[c].label.replace(/&/g, '&amp;'))
    }
    for (const v of ['fully_human', 'copied', 'insufficient'] as const) expect(text).toContain(REVIEW_BAND_LABEL[v])
    for (const view of ['Type Flow', 'Time Flow', 'Comparisons']) expect(text).toContain(view)
  })
  it('names no removed feature and does not overclaim the replay', () => {
    expect(text).not.toMatch(/Ownership|Light session|keystroke by keystroke|AI-flagged|flagged passages|\(Activity\)/i)
  })
})

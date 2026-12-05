/** Static renders of the Ask AI level copy (no browser needed). */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Sidebar } from '../src/editor/Sidebar'
import { QuizCreateDialog } from '../src/components/QuizCreateDialog'
import type { AiLevel } from '../src/lib/aiLevel'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ')
const sidebar = (aiLevel: AiLevel | undefined, askOnly: boolean) => text(renderToStaticMarkup(createElement(Sidebar, {
  editor: null, sessionId: null, open: true, tab: 'ask', onTabChange: () => undefined, onClose: () => undefined,
  sources: [], askOnly, aiLevel,
})))

describe('student Ask AI copy follows the level', () => {
  it('Clarify only in a (blind-safe) quiz: says what it does and never claims to see the answers', () => {
    const t = sidebar('clarify', true)
    expect(t).toContain('AI assistant · Clarify only')
    expect(t).toContain('not shown your answers')
    expect(t).not.toContain('I can see your answers')
    expect(t).toContain('What is this question actually asking?')
    expect(t).not.toContain('Is my answer missing anything obvious?')
    expect(t).toContain('saved with your submission and visible to your instructor')
    // Neutral (quiz) copy reveals nothing about provenance marking.
    expect(t).not.toContain('marked as coming from the assistant')
  })
  it('Clarify only on an assignment: no draft-reading claims or draft-feedback suggestions', () => {
    const t = sidebar('clarify', false)
    expect(t).toContain('not shown your draft')
    expect(t).not.toContain('I can read your draft')
    expect(t).not.toContain('Where does my argument feel weakest?')
    const html = renderToStaticMarkup(createElement(Sidebar, {
      editor: null, sessionId: null, open: true, tab: 'ask', onTabChange: () => undefined, onClose: () => undefined,
      sources: [], aiLevel: 'clarify',
    }))
    expect(html).toContain('placeholder="Ask about the question or a term…"')
  })
  it('Coach (and a missing level from an older server) keeps today’s copy', () => {
    for (const level of ['coach', undefined] as const) {
      expect(sidebar(level, true)).toContain('I can see your answers so far.')
      const t = sidebar(level, false)
      expect(t).toContain('I can read your draft.')
      expect(t).toContain('AI assistant · Coach')
    }
  })
})

describe('instructor create dialog', () => {
  it('offers Off, Clarify only and Coach as one labelled radio group, Coach by default', () => {
    const html = renderToStaticMarkup(createElement(QuizCreateDialog, { onClose: () => undefined, onCreated: () => undefined }))
    const radios = [...html.matchAll(/<input type="radio"[^>]*>/g)].map((m) => m[0])
    expect(radios.map((r) => /value="(\w+)"/.exec(r)?.[1])).toEqual(['off', 'clarify', 'coach'])
    expect(radios.filter((r) => /checked/.test(r)).map((r) => /value="(\w+)"/.exec(r)?.[1])).toEqual(['coach'])
    expect(html).toContain('<legend')
    expect(text(html)).toContain('fixed once a student starts')
    expect(text(html)).not.toContain('Allow Ask AI')
  })
})

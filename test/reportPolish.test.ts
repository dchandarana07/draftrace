/**
 * Instructor report chrome: collapsed detail panels that never hide a fairness
 * caveat, plain labels that keep the precise research term reachable without
 * a mouse, explanations that are not title-only, and a keyboard-operable
 * replay slider.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { HelpTip } from '../src/components/HelpTip'
import { TypingAutomationPanel } from '../src/components/TypingAutomationPanel'
import { REVISION_ROWS, WritingProcessPanel, revisionSummary } from '../src/components/WritingProcessPanel'
import { Scrubber, scrubberKeyTarget, scrubberValueText } from '../src/components/Scrubber'
import { computeSessionMetrics } from '../src/lib/sessionMetrics'
import type { WritingProcess } from '../src/lib/writingProcess'
import type { ServerEvent } from '../src/lib/api'

/** The markup inside the element with this id (up to its matching close). */
function bodyOf(html: string, id: string): string {
  const start = html.indexOf(`id="${id}"`)
  expect(start).toBeGreaterThan(-1)
  return html.slice(start)
}
const beforeBody = (html: string, id: string) => html.slice(0, html.indexOf(`id="${id}"`))

describe('HelpTip: explanations without a mouse', () => {
  it('is a named button whose description is in the page, not a title attribute', () => {
    const html = renderToStaticMarkup(createElement(HelpTip, { topic: 'Typing speed' }, 'Typed words per active minute.'))
    expect(html).toMatch(/<button[^>]*aria-label="About Typing speed"/)
    expect(html).toMatch(/aria-describedby="([^"]+)"/)
    const id = /aria-describedby="([^"]+)"/.exec(html)![1]
    expect(html).toContain(`id="${id}" class="sr-only">Typed words per active minute.`)
    expect(html).not.toContain('title=')
  })
})

describe('Typing automation panel', () => {
  const session = computeSessionMetrics([])
  const render = (fired: boolean) => renderToStaticMarkup(createElement(TypingAutomationPanel, {
    detection: {
      scripted: { score: fired ? 0.9 : 0, fired, features: fired ? { validGaps: 300, motorCV: 0.1, modeShare: 0.9 } : {} },
      copyTyping: { score: 0, fired: false, features: {} },
    } as never,
    session,
    onReplay: () => {},
  }))
  it('starts collapsed: the evidence sits in a hidden body behind a labelled toggle', () => {
    const html = render(false)
    expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*aria-controls="typing-automation-body"/)
    expect(bodyOf(html, 'typing-automation-body')).toMatch(/^id="typing-automation-body" hidden=""/)
    expect(bodyOf(html, 'typing-automation-body')).toContain('Evidence and limitations')
  })
  it('when the check fired, the caveat and what was seen stay visible while collapsed', () => {
    const html = render(true)
    const visible = beforeBody(html, 'typing-automation-body')
    expect(visible).toContain('Assistive input can produce similar timing')
    expect(visible).toContain('This does not establish whether a human or a bot typed the text')
    expect(visible).toContain('more regular than is typical')
  })
})

describe('Revision detail panel', () => {
  const process: WritingProcess = {
    version: 'revision-observations-v1', status: 'observed',
    coverage: { events: 10, replayedEvents: 10, inputEvents: 8, replayedInputEvents: 8, failedEventIndex: null },
    insertedChars: 120, removedChars: 14, replacementTransactions: 2, historyTransactions: 0,
    revisions: { single_character: 5, single_fragment: 3, multiword: 1, paragraph_boundary: 0, multiple_regions: 0 },
    revisionEpisodes: 9, earlierTextEpisodes: 2,
    pauses: { count: 0, beforeWord: 0, withinWord: 0, beforeSentence: 0, beforeParagraph: 0 }, examples: [],
  }
  const html = renderToStaticMarkup(createElement(WritingProcessPanel, { process, onReplay: () => {} }))
  it('shows a one-line count summary and collapses the table', () => {
    expect(revisionSummary(process)).toBe('9 revisions recorded, 2 of them further back in the text.')
    expect(beforeBody(html, 'writing-process-body')).toContain(revisionSummary(process))
    expect(bodyOf(html, 'writing-process-body')).toMatch(/^id="writing-process-body" hidden=""/)
  })
  it('leads with plain labels and keeps each precise term in an accessible explanation', () => {
    for (const row of REVISION_ROWS) {
      expect(html).toContain(`aria-label="About ${row.plain}"`)
      expect(html).toContain(`Research term: ${row.term}.`)
    }
    // The research terms are no longer the visible labels.
    expect(html).not.toMatch(/<dt[^>]*>Single-fragment removal spans/)
    expect(html).not.toMatch(/<dt[^>]*>Replacements within one transaction/)
  })
  it('never reads absence of revision as anything but a count', () => {
    const none = { ...process, revisionEpisodes: 0, earlierTextEpisodes: 0 }
    expect(revisionSummary(none)).toBe('No removals were recorded in the typed text.')
    expect(revisionSummary({ ...process, status: 'unavailable' })).toMatch(/unavailable/)
  })
})

describe('Replay slider keyboard control', () => {
  it('maps keys to positions within -1 … total-1', () => {
    expect(scrubberKeyTarget('ArrowRight', -1, 10)).toBe(0)
    expect(scrubberKeyTarget('ArrowLeft', 0, 10)).toBe(-1)
    expect(scrubberKeyTarget('ArrowLeft', -1, 10)).toBe(-1)
    expect(scrubberKeyTarget('ArrowUp', 9, 10)).toBe(9)
    expect(scrubberKeyTarget('PageUp', 0, 100)).toBe(5)
    expect(scrubberKeyTarget('PageDown', 2, 100)).toBe(-1)
    expect(scrubberKeyTarget('Home', 50, 100)).toBe(-1)
    expect(scrubberKeyTarget('End', 0, 100)).toBe(99)
    expect(scrubberKeyTarget(' ', 3, 10)).toBeNull()
    expect(scrubberKeyTarget('ArrowRight', 0, 0)).toBeNull()
    expect(scrubberValueText(-1, 4)).toBe('Before the first of 4 recorded events')
    expect(scrubberValueText(1, 4)).toBe('Event 2 of 4')
  })
  it('puts the slider role on a focusable playhead, not around the marker buttons', () => {
    const events = [
      { id: 1, sessionId: 's', ts: 1, source: 'input', delta: 1, steps: [] },
      { id: 2, sessionId: 's', ts: 2, source: 'paste', delta: 80, pastedTextLen: 80, steps: [] },
    ] as ServerEvent[]
    const html = renderToStaticMarkup(createElement(Scrubber, { events, idx: 0, onChange: () => {} }))
    const slider = /<div role="slider"([^>]*)>/.exec(html)
    expect(slider).not.toBeNull()
    expect(slider![1]).toContain('tabindex="0"')
    expect(slider![1]).toContain('aria-valuetext="Event 1 of 2"')
    // The marker button comes before the slider element, not inside it.
    expect(html.indexOf('aria-label="Uncited paste · +80 chars"')).toBeLessThan(html.indexOf('role="slider"'))
  })
})

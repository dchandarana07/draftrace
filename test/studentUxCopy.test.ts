/**
 * Student-facing copy and small decisions that must stay true of the code:
 * the quiz name screen's Enter key, the image notice on the quiz page, and the
 * Ask AI hint about copying from a long answer.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { askAiCopyHint, imageNoticeCopy, quizNameEnterAction, showImageNotice } from '../src/lib/studentUx'
import { AI_MATCH_MIN_CHARS, containedInAnswer, normalizeAiText } from '../src/lib/aiTextMatch'

describe('quiz name screen: Enter never acknowledges the data notice', () => {
  it('a non-blind quiz brings the notice into view instead of starting', () => {
    expect(quizNameEnterAction({ blind: false, ready: true, starting: false })).toBe('show-notice')
  })
  it('a blind quiz shows no notice, so Enter still starts it', () => {
    expect(quizNameEnterAction({ blind: true, ready: true, starting: false })).toBe('start')
  })
  it('does nothing while starting or not yet connected', () => {
    for (const blind of [true, false]) {
      expect(quizNameEnterAction({ blind, ready: false, starting: false })).toBe('none')
      expect(quizNameEnterAction({ blind, ready: true, starting: true })).toBe('none')
    }
  })
  it('Quiz.tsx starts from Enter only through that decision, and focuses the notice, not Begin', () => {
    const src = readFileSync('src/pages/Quiz.tsx', 'utf8')
    const input = src.slice(src.indexOf('id="quiz-name"'), src.indexOf('placeholder="First Last"'))
    expect(input).toMatch(/quizNameEnterAction\(/)
    expect(input).not.toMatch(/key === 'Enter' && [^)]*\) void start\(\)/)
    expect(input).toMatch(/noticeRef\.current/)
  })
})

describe('image notice on the quiz page', () => {
  const notStored = [
    { kind: 'not-stored' as const, count: 1 },
    { kind: 'not-stored' as const, count: 2 },
    { kind: 'not-stored' as const, count: 1, recovered: true },
    { kind: 'not-stored' as const, count: 3, recovered: true },
  ]
  it('never describes a record on the quiz (it says "saving", like the save chip)', () => {
    for (const n of notStored) {
      const c = imageNoticeCopy(n, 'quiz')
      expect(`${c.title} ${c.body}`).not.toMatch(/record/i)
      expect(c.body).toMatch(/placeholder/)
      expect(c.body).toMatch(/writing is not affected/)
    }
    expect(imageNoticeCopy({ kind: 'not-stored', count: 1 }, 'quiz').body).toMatch(/still shows on this page/)
    expect(imageNoticeCopy({ kind: 'not-stored', count: 1, recovered: true }, 'quiz').body).not.toMatch(/still show/)
  })
  it('the writing editor keeps its record wording', () => {
    expect(imageNoticeCopy({ kind: 'not-stored', count: 1 }).title).toMatch(/record/)
  })
  it('a blind quiz shows nothing new: the "not saved" notice is withheld there, older notices are not', () => {
    for (const n of notStored) {
      expect(showImageNotice(n, { blind: true })).toBe(false)
      expect(showImageNotice(n, { blind: false })).toBe(true)
    }
    expect(showImageNotice({ kind: 'reduced' }, { blind: true })).toBe(true)
    expect(showImageNotice({ kind: 'refused', reason: 'too-large' }, { blind: true })).toBe(true)
  })
  it('Quiz.tsx mounts the toast with quiz wording and the blind flag', () => {
    const src = readFileSync('src/pages/Quiz.tsx', 'utf8')
    expect(src).toMatch(/<ImageNoticeToast where="quiz" blind=\{quiz\.blind\} \/>/)
  })
})

describe('Ask AI hint under a long answer', () => {
  it('does not claim that anything copied is recorded as AI text', () => {
    const hint = askAiCopyHint(60)
    expect(hint).not.toMatch(/anything you copy/i)
    expect(hint).toMatch(/recorded as AI text/)
    expect(hint).toContain(`under ${AI_MATCH_MIN_CHARS} characters`)
    expect(hint).toMatch(/ordinary paste/)
    // The rule the hint describes.
    const answer = normalizeAiText('Photosynthesis converts light energy into chemical energy.')
    expect(containedInAnswer(normalizeAiText('light energy'), answer)).toBe(false)
    expect(containedInAnswer(normalizeAiText('converts light energy into chemical'), answer)).toBe(true)
  })
  it('Sidebar.tsx uses it', () => {
    expect(readFileSync('src/editor/Sidebar.tsx', 'utf8')).toMatch(/askAiCopyHint\(AI_INSERT_MAX_WORDS\)/)
  })
})

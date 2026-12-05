/**
 * Final-audit fixes on the writing and quiz side, the parts that need no
 * browser: Ask AI on a server with no AI provider, and a rate-limited reload.
 * The pages themselves are checked in test/studentWritingBrowser.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { newAssignmentAskAi } from '../server/lib/askAiDefault'
import { retryAfterHeaderMs } from '../src/lib/api'
import { serverAskedToWait, serverWaitCopy } from '../src/lib/studentUx'
import { DataNotice } from '../src/components/DataNotice'
import { ASK_AI_SENDS } from '../src/editor/Sidebar'
import { noticeSections } from '../src/lib/dataNotice'

describe('Ask AI on a server with no AI provider', () => {
  it('an assignment DraftTrace creates starts Off without a provider, and keeps the column default with one', () => {
    expect(newAssignmentAskAi({ ASKAI_API_KEY: '' })).toEqual({ aiEnabled: false })
    expect(newAssignmentAskAi({})).toEqual({ aiEnabled: false })
    expect(newAssignmentAskAi({ ASKAI_API_KEY: 'k' })).toEqual({})
  })

  it('the notice without Ask AI says nothing about an AI provider', () => {
    const off = renderToStaticMarkup(createElement(DataNotice, { aiEnabled: false }))
    expect(off).not.toMatch(/If you use Ask AI|OpenRouter|outside AI model/)
    const on = renderToStaticMarkup(createElement(DataNotice, { aiEnabled: true }))
    expect(on).toMatch(/OpenRouter/)
  })

  it('the Ask AI panel says where a question goes in the same terms as the notice', () => {
    const coach = noticeSections({ aiLevel: 'coach' }).find((s) => s.id === 'ai')!.body
    const clarify = noticeSections({ aiLevel: 'clarify' }).find((s) => s.id === 'ai')!.body
    expect(coach).toMatch(/your current draft are sent to an outside AI model through OpenRouter/)
    expect(ASK_AI_SENDS.coach).toMatch(/your current draft are sent to an outside AI model through OpenRouter/)
    expect(clarify).toMatch(/your draft is not sent/i)
    expect(ASK_AI_SENDS.clarify).toMatch(/Your draft is not sent/)
  })
})

describe('a request the server refuses with 429', () => {
  const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n] ?? null })

  it('reads when to try again from Retry-After (seconds or a date), else RateLimit-Reset', () => {
    expect(retryAfterHeaderMs(headers({ 'Retry-After': '7' }))).toBe(7000)
    expect(retryAfterHeaderMs(headers({ 'RateLimit-Reset': '41' }))).toBe(41000)
    const now = Date.parse('2026-11-22T10:00:00Z')
    expect(retryAfterHeaderMs(headers({ 'Retry-After': 'Sun, 22 Nov 2026 10:00:30 GMT' }), now)).toBe(30_000)
    expect(retryAfterHeaderMs(headers({}))).toBeUndefined()
  })

  it('keeps the server’s own words and waits as long as it said, within bounds', () => {
    const err = Object.assign(new Error('429 Please wait a moment before reloading again.'), { status: 429, retryAfterMs: 41_000 })
    expect(serverAskedToWait(err)).toEqual({ said: 'Please wait a moment before reloading again.', retryMs: 41_000 })
    expect(serverAskedToWait(Object.assign(new Error('429 Slow down'), { status: 429 }))?.retryMs).toBe(30_000)
    expect(serverAskedToWait(Object.assign(new Error('429 x'), { status: 429, retryAfterMs: 0 }))?.retryMs).toBe(2_000)
    expect(serverAskedToWait(Object.assign(new Error('429 x'), { status: 429, retryAfterMs: 3_600_000 }))?.retryMs).toBe(120_000)
    expect(serverAskedToWait(new Error('503 unavailable'))).toBeNull()
    expect(serverAskedToWait(new TypeError('Failed to fetch'))).toBeNull()
  })

  it('says what happened and that it recovers by itself, not to check the connection', () => {
    const copy = serverWaitCopy({ said: 'Please wait a moment before reloading again.', retryMs: 41_000 })
    expect(copy).toBe('The server is limiting requests from this page: “Please wait a moment before reloading again.” Writing continues here by itself in about 41 seconds.')
    expect(copy).not.toMatch(/internet|connection/i)
  })
})

describe('a paste of text already in the document (the student copying their own sentence)', async () => {
  const { schema } = await import('./helpers/editSim')
  const { Slice, Fragment } = await import('@tiptap/pm/model')
  const { isCopyOfDocumentText } = await import('../src/editor/extensions/PasteCapture')
  const p = (t: string) => schema.node('paragraph', null, t ? [schema.text(t)] : [])
  const doc = schema.node('doc', null, [p('Cities should replace parking minimums.'), p('Parking raises costs for everyone.')])
  const slice = (...paras: string[]) => new Slice(Fragment.from(paras.map(p)), 1, 1)

  it('is own text when every character is already there, in order, at least 15 of them', () => {
    expect(isCopyOfDocumentText(doc, slice('Cities should replace parking'))).toBe(true)
    // Across a paragraph break, as the engine joins text nodes.
    expect(isCopyOfDocumentText(doc, slice('parking minimums.', 'Parking raises'))).toBe(true)
  })
  it('is not own text when it is short, changed, or new', () => {
    expect(isCopyOfDocumentText(doc, slice('Cities should'))).toBe(false)
    expect(isCopyOfDocumentText(doc, slice('Cities should replace parking maximums'))).toBe(false)
    expect(isCopyOfDocumentText(doc, slice('A sentence from another website entirely.'))).toBe(false)
  })
})

describe('the report’s per-paragraph Uncited column', () => {
  it('prints a share of characters with its unit, not a bare 0–4 level', async () => {
    const { ProcessParagraphTable } = await import('../src/pages/InstructorDetail')
    const para = (idx: number, charCount: number) => ({ idx, charCount, revisionCount: 0 }) as never
    const comp = (typed: number, uncited: number) => ({ typed, internal_ai: 0, external_attributed: 0, external_unattributed: uncited, residual: 0 })
    const html = renderToStaticMarkup(createElement(ProcessParagraphTable, {
      visible: [para(0, 100), para(1, 50)],
      composition: new Map([[0, comp(63, 37)], [1, comp(50, 0)]]),
    }))
    const cells = [...html.matchAll(/<td[^>]*text-right[^>]*>(.*?)<\/td>/g)].map((m) => m[1].replace(/<[^>]+>/g, ''))
    expect(cells.some((c) => c.startsWith('37%'))).toBe(true)
    expect(cells.some((c) => c.startsWith('0%'))).toBe(true)
    expect(html).not.toMatch(/from 0 \(none\) to 4/)
  })
})

describe('a quiz whose time ran out', () => {
  it('the server offers Continue as handing it in, not as a quiz still in progress', async () => {
    const { openQuizAttemptAccess } = await import('../server/lib/assignmentGate')
    const { quizConfirmCopy } = await import('../src/lib/studentUx')
    const now = Date.parse('2026-11-22T10:00:00Z')
    expect(openQuizAttemptAccess({ submittedAt: null, deadlineAt: new Date(now + 60_000) }, now)).toBe('resume')
    expect(openQuizAttemptAccess({ submittedAt: null, deadlineAt: null }, now)).toBe('resume')
    expect(openQuizAttemptAccess({ submittedAt: null, deadlineAt: new Date(now - 1_000) }, now)).toBe('recovery')
    expect(openQuizAttemptAccess({ submittedAt: new Date(now - 5_000), deadlineAt: new Date(now - 1_000) }, now)).toBe('sealed')
    expect(quizConfirmCopy('recovery')).not.toMatch(/in progress/)
    expect(quizConfirmCopy('recovery')).toMatch(/time for this quiz is up/)
  })

  it('the done screen says time is up when the attempt was handed in at its deadline', async () => {
    const { quizDoneHeading, quizSealedAtTimeUp } = await import('../src/lib/studentUx')
    const deadlineAt = '2026-11-22T10:00:00.000Z'
    const at = (iso: string) => Date.parse(iso)
    expect(quizSealedAtTimeUp({ deadlineAt, submittedAt: '2026-11-22T10:00:00.400Z' }, at('2026-11-22T11:00:00Z'))).toBe(true)
    // Handed in early, read later: not time-up.
    expect(quizSealedAtTimeUp({ deadlineAt, submittedAt: '2026-11-22T09:50:00Z' }, at('2026-11-22T11:00:00Z'))).toBe(false)
    // Seal time not heard yet: now, on the server's clock.
    expect(quizSealedAtTimeUp({ deadlineAt, submittedAt: null }, at('2026-11-22T10:00:00.200Z'))).toBe(true)
    expect(quizSealedAtTimeUp({ deadlineAt: null, submittedAt: null }, at('2026-11-22T10:00:00Z'))).toBe(false)
    expect(quizDoneHeading({ recovery: false, timeUp: true })).toBe('Time is up, so your answers were handed in.')
    expect(quizDoneHeading({ recovery: false, timeUp: false })).toBe('Your answers are in.')
  })

  it('the done screen and the instructor agree on a Submit in the last seconds (one threshold)', async () => {
    const { quizSealedAtTimeUp } = await import('../src/lib/studentUx')
    const { submitTrigger } = await import('../server/lib/submitTrigger')
    const deadline = Date.parse('2026-11-22T10:00:00.000Z')
    const later = deadline + 3_600_000
    for (const before of [0, 500, 1_000, 1_001, 3_000, 4_999, 5_000, 5_001, 8_000, 60_000]) {
      const submittedAt = new Date(deadline - before).toISOString()
      const student = quizSealedAtTimeUp({ deadlineAt: new Date(deadline).toISOString(), submittedAt }, later)
      const instructor = submitTrigger({ deadlineAt: new Date(deadline), submittedAt, autoSubmitted: false })
      expect(student, `${before} ms before the deadline`).toBe(instructor === 'time')
    }
    // A Submit 3 s before the deadline is "time" to both, not "Your answers are in." to the student.
    expect(quizSealedAtTimeUp({ deadlineAt: new Date(deadline).toISOString(), submittedAt: new Date(deadline - 3_000).toISOString() }, later)).toBe(true)
  })
})

describe('the quiz paper marks the empty answer space under each question', async () => {
  const { schema } = await import('./helpers/editSim')
  const { templateDecorations } = await import('../src/editor/extensions/LockedTemplate')
  const { templateDoc, templatePromptTexts } = await import('../src/lib/quizTemplate')
  const questions = [{ prompt: 'What does a thesis do?' }, { prompt: 'Give an example.' }]
  const marks = (doc: ReturnType<typeof schema.nodeFromJSON>) => templateDecorations(doc, templatePromptTexts(questions))
    .find().map((d) => (d as unknown as { type: { attrs: Record<string, string> } }).type.attrs)
    .filter((a) => a.class === 'quiz-answer-empty').map((a) => a['data-answer-hint'])

  it('one quiet marker per empty answer, gone once that answer has text', () => {
    const fresh = schema.nodeFromJSON(templateDoc(questions))
    expect(marks(fresh)).toEqual(['Your answer to question 1', 'Your answer to question 2'])
    const json = templateDoc(questions)
    // Text in the SECOND paragraph of question 1's answer space still counts as its answer.
    ;(json.content[2] as { content?: unknown[] }).content = [{ type: 'text', text: 'My answer.' }]
    expect(marks(schema.nodeFromJSON(json))).toEqual(['Your answer to question 2'])
  })
})

describe('the New quiz dialog', () => {
  it('has a Cancel button beside Create, and a one-line Word target label with its note under the input', async () => {
    const { QuizCreateDialog } = await import('../src/components/QuizCreateDialog')
    let closed = 0
    const html = renderToStaticMarkup(createElement(QuizCreateDialog, { onClose: () => { closed++ }, onCreated: () => undefined }))
    const buttons = [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1].replace(/<[^>]+>/g, '').trim())
    expect(buttons).toContain('Cancel')
    expect(buttons.indexOf('Cancel')).toBe(buttons.indexOf('Create quiz &amp; get link') - 1)
    expect(html).toMatch(/>Word target<\/span><input[^>]*aria-describedby="[^"]+"/)
    expect(html).toContain('For all answers together. Shown to students.')
    expect(closed).toBe(0)
  })
})

describe('the writing and quiz side in step with the coding side', () => {
  it('a quiz link the server does not know gets the coding entry page’s card words', async () => {
    const { readFileSync } = await import('node:fs')
    const { QUIZ_BAD_LINK } = await import('../src/lib/studentUx')
    const code = readFileSync(new URL('../src/pages/CodeEntry.tsx', import.meta.url), 'utf8')
    expect(code).toContain(QUIZ_BAD_LINK.heading)
    expect(code).toContain(QUIZ_BAD_LINK.body)
    const quiz = readFileSync(new URL('../src/pages/Quiz.tsx', import.meta.url), 'utf8')
    expect(quiz).toContain('<h1 className="text-lg font-semibold">{QUIZ_BAD_LINK.heading}</h1>')
    expect(quiz).not.toContain('This link is not valid.')
  })

  it('deleting writing data counts attempts, like coding, and says "Nothing was deleted." once', async () => {
    const { readFileSync } = await import('node:fs')
    const { nothingDeleted } = await import('../src/components/DataControls')
    const src = readFileSync(new URL('../src/components/DataControls.tsx', import.meta.url), 'utf8')
    expect(src).toContain("`Delete ${n} attempt${n === 1 ? '' : 's'}`")
    expect(src).not.toMatch(/Delete \$\{n\} record/)
    expect(nothingDeleted('Nothing was deleted. Try again later.')).toBe('Nothing was deleted. Try again later.')
    expect(nothingDeleted('Forbidden.')).toBe('Nothing was deleted. Forbidden.')
  })
})

describe('one date form everywhere (src/lib/dateFormat.ts)', () => {
  // Local wall-clock dates, so the result does not depend on the machine's zone.
  const at = new Date(2026, 10, 21, 22, 49, 5)
  const now = new Date(2026, 10, 22, 9, 0).getTime()
  it('weekday, month, day, 12-hour time, no seconds; the year only for another year', async () => {
    const { when, day, clock, clockSeconds } = await import('../src/lib/dateFormat')
    expect(when(at, now)).toBe('Sat, Nov 21, 10:49 PM')
    expect(when(new Date(2025, 10, 21, 22, 49), now)).toBe('Fri, Nov 21, 2025, 10:49 PM')
    expect(day(at, now)).toBe('Sat, Nov 21')
    expect(clock(at)).toBe('10:49 PM')
    expect(clockSeconds(at)).toBe('10:49:05 PM')
  })
  it('the coding pages take the same formatter', async () => {
    const code = await import('../src/code/format')
    const shared = await import('../src/lib/dateFormat')
    expect(code.when).toBe(shared.when)
    expect(code.clock).toBe(shared.clock)
    expect(code.day).toBe(shared.day)
  })
  it('the writing and quiz pages no longer format dates by themselves', async () => {
    const { readFileSync } = await import('node:fs')
    for (const f of ['src/pages/Student.tsx', 'src/pages/Quiz.tsx', 'src/pages/InstructorList.tsx', 'src/pages/InstructorDetail.tsx',
      'src/pages/InstructorAccounts.tsx', 'src/components/InstructorReportHeader.tsx', 'src/components/AssignmentHome.tsx',
      'src/components/TimeFlowView.tsx', 'src/components/InteractionTimeline.tsx', 'src/editor/extensions/ProvenanceHighlight.ts',
      'src/lib/instructorUi.ts', 'src/lib/studentUx.ts', 'src/lib/recorderStopped.ts', 'src/lib/sameNameCopy.ts',
      'src/components/QuizCreateDialog.tsx', 'src/lib/studentHistory.ts']) {
      const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
      expect(src, f).not.toMatch(/toLocale(Date|Time)String\(|Date\([^)]*\)\.toLocaleString\(|hour12/)
    }
  })
})

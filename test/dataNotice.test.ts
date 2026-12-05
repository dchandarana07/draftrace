/**
 * The student data notice: its copy stays true of the code, the server's
 * per-session stamp records what actually happened, and the UI that shows it
 * renders the notice (and nothing in blind mode).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NOTICE_VERSION, describeNoticeStamp, noticeSections, noticeStamp } from '../src/lib/dataNotice'
import { DataNotice } from '../src/components/DataNotice'
import { StudentOnboarding } from '../src/components/Onboarding'

const all = (aiEnabled?: boolean) => noticeSections({ aiEnabled }).map((s) => `${s.heading}: ${s.body}`).join('\n')

describe('notice copy', () => {
  it('covers what is recorded, how it is used, who can see it, and how long it is kept', () => {
    const ids = noticeSections().map((s) => s.id)
    expect(ids).toEqual(['recorded', 'ai', 'use', 'access', 'kept'])
  })

  it('says tab and window departures are noted (the old copy said "Not your other tabs")', () => {
    const text = all()
    expect(text).toMatch(/each time you leave this tab or window/)
    expect(text).not.toMatch(/Not your other tabs/i)
  })

  it('names the outside AI service only when Ask AI is on', () => {
    expect(all(true)).toMatch(/OpenRouter/)
    expect(all(true)).toMatch(/current draft/)
    expect(all(false)).not.toMatch(/OpenRouter|Ask AI, your/)
    expect(noticeSections({ aiEnabled: false }).map((s) => s.id)).not.toContain('ai')
    // Clarify only never sends the draft (askAiPrompt.ts), so the notice must not claim it does.
    const ai = (aiLevel?: 'clarify' | 'coach') => noticeSections({ aiLevel }).find((x) => x.id === 'ai')!.body
    expect(ai('clarify')).not.toMatch(/current draft are sent/)
    expect(ai('clarify')).toMatch(/your draft is not sent/)
    expect(ai('coach')).toMatch(/your current draft are sent/)
    expect(ai()).toBe(ai('coach'))
  })

  it('names every reader and says how long data is kept, without inventing a period', () => {
    const text = all()
    expect(text).toMatch(/site administrator/)
    expect(text).toMatch(/teaching assistants of its course when the course is linked from your learning management system/)
    expect(text).toMatch(/Those instructors, teaching assistants and the administrator can download a copy/)
    expect(text).toMatch(/Other students cannot see it/)
    expect(text).toMatch(/Until your instructor or the site administrator deletes it/)
    expect(text).toMatch(/local copy may stay in this browser/)
    expect(text).not.toMatch(/\d+\s+days/)
  })

  it('does not overclaim: no AI-text detection of pastes, no "proof", no automatic decisions', () => {
    const text = all()
    expect(text).not.toMatch(/Sapling|AI-generated|detects? AI|proof/i)
    expect(text).toMatch(/never decides anything about you on its own/)
  })
})

/** The copy rests on these facts. If one changes, update the notice AND bump
 *  NOTICE_VERSION so every student reads the new text. */
describe('the facts the notice rests on still hold', () => {
  it('tab and window departures are recorded as attention events', () => {
    const recorder = readFileSync('src/hooks/useSessionRecorder.ts', 'utf8')
    expect(recorder).toMatch(/recordAttention\('blur'\)/)
    // "this tab or window": the window channel is recorded too.
    expect(recorder).toMatch(/window\.addEventListener\('blur', onWindowBlur\)/)
    expect(recorder).toMatch(/pushAttention\('blur', 'window'/)
  })
  it('Ask AI goes to OpenRouter and asks providers not to collect data', () => {
    expect(readFileSync('server/lib/askAiProtocol.ts', 'utf8')).toMatch(/https:\/\/openrouter\.ai\/api\/v1/)
    expect(readFileSync('server/routes/chat.ts', 'utf8')).toMatch(/data_collection: 'deny'/)
  })
  it('no client submits an AI-detection score, so the notice claims none', () => {
    for (const f of ['src/pages/Student.tsx', 'src/pages/Quiz.tsx']) {
      expect(readFileSync(f, 'utf8')).not.toMatch(/\bdetection\s*[:,}]/)
    }
  })
  it('course TAs can read (and export) LMS-linked work, so the notice names them', async () => {
    const { READ_ROLES, WRITE_ROLES } = await import('../server/lib/courseAccess')
    expect(READ_ROLES).toContain('ta')
    expect(WRITE_ROLES).not.toContain('ta')
    expect(noticeSections().find((s) => s.id === 'access')!.body).toMatch(/teaching assistants/)
  })
  it('the version is a positive integer', () => {
    expect(Number.isInteger(NOTICE_VERSION) && NOTICE_VERSION > 0).toBe(true)
  })
})

describe('noticeStamp: what a NEW session records', () => {
  it('blind assignments record the blind protocol, whatever the client claims', () => {
    for (const requestVersion of [undefined, NOTICE_VERSION]) {
      for (const userAckedVersion of [null, NOTICE_VERSION]) {
        expect(noticeStamp({ blind: true, userAckedVersion, requestVersion })).toEqual({
          noticeVersion: NOTICE_VERSION, noticeMode: 'blind_protocol', recordAck: false,
        })
      }
    }
  })
  it('an acknowledgement carried by the request is recorded on the identity once', () => {
    expect(noticeStamp({ blind: false, userAckedVersion: null, requestVersion: NOTICE_VERSION }))
      .toEqual({ noticeVersion: NOTICE_VERSION, noticeMode: 'acknowledged', recordAck: true })
    expect(noticeStamp({ blind: false, userAckedVersion: NOTICE_VERSION, requestVersion: NOTICE_VERSION }).recordAck).toBe(false)
  })
  it('an identity that acknowledged the current version on the server is acknowledged', () => {
    expect(noticeStamp({ blind: false, userAckedVersion: NOTICE_VERSION }).noticeMode).toBe('acknowledged')
  })
  it('an older acknowledgement, a stale request or none at all is recorded as not recorded, never refused', () => {
    expect(noticeStamp({ blind: false, userAckedVersion: NOTICE_VERSION - 1 }).noticeMode).toBe('not_recorded')
    expect(noticeStamp({ blind: false, userAckedVersion: null, requestVersion: NOTICE_VERSION + 1 }).noticeMode).toBe('not_recorded')
    expect(noticeStamp({ blind: false, userAckedVersion: undefined, requestVersion: '1' }).noticeMode).toBe('not_recorded')
  })
})

describe('instructor wording for the stamp', () => {
  it('has one plain line per state, and legacy rows say they predate notices', () => {
    expect(describeNoticeStamp(1, 'acknowledged')).toMatch(/acknowledged the data notice \(version 1\) before starting/)
    expect(describeNoticeStamp(1, 'blind_protocol')).toMatch(/Blind quiz: no data notice was shown in the app, by design/)
    expect(describeNoticeStamp(1, 'not_recorded')).toMatch(/No data-notice acknowledgement is on record/)
    expect(describeNoticeStamp(null, null)).toMatch(/predates data notices/)
    expect(describeNoticeStamp(undefined, undefined)).toMatch(/predates data notices/)
  })
})

describe('rendering', () => {
  it('DataNotice is a labelled region with every section', () => {
    const html = renderToStaticMarkup(createElement(DataNotice, { aiEnabled: false, title: 'About your data' }))
    expect(html).toMatch(/<section aria-labelledby="[^"]+"/)
    expect(html).toContain('About your data')
    for (const s of noticeSections({ aiEnabled: false })) expect(html).toContain(s.heading)
    expect(html).not.toContain('OpenRouter')
    expect(html).toMatch(/dark:/)
  })

  it('the student dialog appears only when the server says this identity still needs it', () => {
    const acknowledge = vi.fn(async () => {})
    expect(renderToStaticMarkup(createElement(StudentOnboarding, { needed: false, onAcknowledge: acknowledge }))).toBe('')
    const html = renderToStaticMarkup(createElement(StudentOnboarding, { needed: true, onAcknowledge: acknowledge }))
    expect(html).toMatch(/role="dialog"/)
    expect(html).toMatch(/aria-labelledby=/)
    expect(html).toContain('Your writing process is recorded')
    expect(html).not.toMatch(/proof you did the work/)
    expect(acknowledge).not.toHaveBeenCalled()
  })

  it('the quiz name screen renders the notice only when the quiz is not blind', () => {
    const quiz = readFileSync('src/pages/Quiz.tsx', 'utf8')
    expect(quiz).toMatch(/\{!quiz\.blind && \(\s*<div className="mt-5[^"]*" ref=\{noticeRef\} tabIndex=\{-1\}>\s*<DataNotice/)
    // The start request carries the version only from the name screen of a non-blind quiz.
    // (test/quizNoticeClient.test.ts runs the start closure and checks the Ask AI wording it sends.)
    expect(quiz).toMatch(/api\.startQuiz\(token, trimmed, nameArg === undefined && quiz && !quiz\.blind \? NOTICE_VERSION : undefined, shownAi\)/)
  })
})

describe('client calls', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('startQuiz sends noticeVersion only when given one', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ session: {}, resumed: false, sealed: false, serverNow: 0 }), { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    const { api } = await import('../src/lib/api')
    await api.startQuiz('tok', 'Ada Lovelace', NOTICE_VERSION)
    await api.startQuiz('tok', 'Ada Lovelace')
    const bodies = fetch.mock.calls.map((c) => JSON.parse(String((c as unknown as [string, RequestInit])[1].body)))
    expect(bodies).toEqual([{ name: 'Ada Lovelace', noticeVersion: NOTICE_VERSION }, { name: 'Ada Lovelace' }])
  })
  it('acknowledging posts the version for this identity', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, version: NOTICE_VERSION }), { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    const { dataApi } = await import('../src/lib/dataApi')
    await dataApi.acknowledgeNotice(NOTICE_VERSION)
    const [path, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/notice/ack')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ version: NOTICE_VERSION })
  })
})

describe('no session is created before the student has seen the notice', () => {
  it('the gate holds waiters until it opens, and is open by default', async () => {
    const { noticeGate } = await import('../src/lib/noticeGate')
    expect(noticeGate.isOpen()).toBe(true)
    await noticeGate.wait()
    noticeGate.close()
    let passed = false
    const waiting = noticeGate.wait().then(() => { passed = true })
    await Promise.resolve()
    expect(passed).toBe(false)
    noticeGate.open()
    await waiting
    expect(passed).toBe(true)
  })
  it('every session-creating call in the doc store waits on the gate first', () => {
    const store = readFileSync('src/store/doc.ts', 'utf8')
    for (const call of ['api.createSession(', 'api.sessionForAssignment(']) {
      const at = store.indexOf(call)
      expect(at).toBeGreaterThan(0)
      expect(store.slice(Math.max(0, at - 300), at)).toMatch(/await noticeGate\.wait\(\)/)
    }
  })
})

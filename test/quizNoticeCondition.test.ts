/** What a quiz attempt records about the notice the student read and the Ask
 *  AI condition it started under (review findings: the stamp said
 *  "acknowledged v1" whatever Ask AI wording the page had shown, a setting
 *  changed between page load and Begin went unnoticed, and nothing recorded
 *  whether an attempt that never used Ask AI ran with it Off or On). */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NOTICE_VERSION, noticeSections, noticeVariant } from '../src/lib/dataNotice'

const state = vi.hoisted(() => ({ results: [] as unknown[], calls: [] as Array<{ op: string; args: unknown[] }> }))
vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const chain = (): unknown => new Proxy({}, {
    get: (_t, key) => key === 'then'
      ? (ok: (v: unknown) => unknown) => Promise.resolve(state.results.shift() ?? []).then(ok)
      : (...args: unknown[]) => { state.calls.push({ op: String(key), args }); return chain() },
  })
  const db = {
    select: () => chain(),
    insert: (t: unknown) => { state.calls.push({ op: 'insert', args: [t] }); return chain() },
    update: () => chain(),
    transaction: async (cb: (tx: unknown) => unknown) => cb(db),
  }
  return { schema, pool: {}, db }
})

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }
async function start(user: Record<string, unknown> | undefined, body: Record<string, unknown>) {
  const router = (await import('../server/routes/quiz')).default as unknown as { stack: Layer[] }
  const route = router.stack.find((l) => l.route?.path === '/:token/start' && l.route.methods.post)!.route!
  const res = {
    statusCode: 200, body: undefined as unknown, cookies: [] as unknown[],
    status(n: number) { this.statusCode = n; return this },
    json(b: unknown) { this.body = b; return this },
    cookie(...a: unknown[]) { this.cookies.push(a) },
  }
  await route.stack.at(-1)!.handle({ method: 'POST', params: { token: 'tok123' }, body, user, secure: true }, res, () => {})
  return res
}
/** The values of the sessions INSERT, if one ran. */
async function sessionInsert() {
  const { schema } = await import('../server/db/client')
  const i = state.calls.findIndex((c) => c.op === 'insert' && c.args[0] === schema.sessions)
  if (i < 0) return null
  return state.calls.slice(i + 1).find((c) => c.op === 'values')!.args[0] as Record<string, unknown>
}

const USER = { id: '9e000000-0000-4000-8000-000000000001', handle: 'quiz-abc', name: 'Ana Lima', role: 'student', sessionEpoch: 0, noticeVersionAcked: null }
const QUIZ = { id: 'q1', entryToken: 'tok123', published: 'true', unlockAt: null, lockAt: null, timeLimitMin: 20, questions: [], blind: false, aiEnabled: true, aiLevel: 'coach' }
/** select assignment, select existing attempt (none), notice-ack update, session insert. */
const fresh = (quiz: Record<string, unknown>) => [[quiz], [], [], [{ id: 's1', startedAt: new Date() }]]

beforeEach(() => { state.results = []; state.calls = [] })

describe('notice wording and AI condition at quiz start', { timeout: 60_000 }, () => {
  it('noticeVariant names exactly the wordings noticeSections renders', () => {
    expect(noticeVariant({ aiEnabled: false, aiLevel: 'coach' })).toBe('off')
    expect(noticeSections({ aiEnabled: false }).some((s) => s.id === 'ai')).toBe(false)
    expect(noticeVariant({ aiEnabled: true, aiLevel: 'clarify' })).toBe('clarify')
    expect(noticeSections({ aiEnabled: true, aiLevel: 'clarify' }).find((s) => s.id === 'ai')!.body).toMatch(/draft is not sent/)
    expect(noticeVariant({ aiEnabled: true, aiLevel: 'coach' })).toBe('coach')
    expect(noticeVariant()).toBe('coach')
  })

  it('a page that showed Clarify, when the quiz is now Coach, starts nothing and is told to reload', async () => {
    state.results = fresh(QUIZ)
    const res = await start(USER, { name: 'Ana Lima', noticeVersion: NOTICE_VERSION, noticeAi: 'clarify' })
    expect(res.statusCode).toBe(409)
    expect(res.body).toMatchObject({ code: 'notice_outdated', aiEnabled: true, aiLevel: 'coach' })
    expect((res.body as { error: string }).error).toMatch(/Reload the page/)
    expect(await sessionInsert()).toBeNull()
    expect(state.calls.some((c) => c.op === 'insert')).toBe(false)
    expect(res.cookies).toEqual([])
  })

  it('a page that showed no Ask AI section, when Ask AI is now on, starts nothing', async () => {
    state.results = fresh(QUIZ)
    const res = await start(USER, { name: 'Ana Lima', noticeVersion: NOTICE_VERSION, noticeAi: 'off' })
    expect(res.statusCode).toBe(409)
    expect(await sessionInsert()).toBeNull()
  })

  it('a matching wording is recorded with the condition the attempt starts under', async () => {
    state.results = fresh({ ...QUIZ, aiLevel: 'clarify' })
    const res = await start(USER, { name: 'Ana Lima', noticeVersion: NOTICE_VERSION, noticeAi: 'clarify' })
    expect(res.statusCode).toBe(200)
    expect(await sessionInsert()).toMatchObject({ noticeMode: 'acknowledged', noticeVersion: NOTICE_VERSION, noticeVariant: 'clarify', aiCondition: 'clarify' })
  })

  it('Ask AI Off is recorded per attempt', async () => {
    state.results = fresh({ ...QUIZ, aiEnabled: false })
    const res = await start(USER, { name: 'Ana Lima', noticeVersion: NOTICE_VERSION, noticeAi: 'off' })
    expect(res.statusCode).toBe(200)
    expect(await sessionInsert()).toMatchObject({ noticeVariant: 'off', aiCondition: 'off' })
  })

  it('a page that does not say which wording it showed still starts; the wording is left unknown, not guessed', async () => {
    state.results = fresh(QUIZ)
    const res = await start(USER, { name: 'Ana Lima', noticeVersion: NOTICE_VERSION })
    expect(res.statusCode).toBe(200)
    expect(await sessionInsert()).toMatchObject({ noticeMode: 'acknowledged', noticeVariant: null, aiCondition: 'coach' })
  })

  it('a blind quiz shows no notice: no check, no wording, condition still recorded', async () => {
    state.results = [[{ ...QUIZ, blind: true }], [], [{ id: 's1', startedAt: new Date() }]]
    const res = await start(USER, { name: 'Ana Lima', noticeAi: 'clarify' })
    expect(res.statusCode).toBe(200)
    expect(await sessionInsert()).toMatchObject({ noticeMode: 'blind_protocol', noticeVariant: null, aiCondition: 'coach' })
  })

  it('a resume is never refused over the notice (it shows none)', async () => {
    state.results = [[QUIZ], [{ id: 's1', userId: USER.id, submittedAt: null, deadlineAt: new Date(Date.now() + 600_000) }]]
    const res = await start(USER, { name: 'Ana Lima', noticeVersion: NOTICE_VERSION, noticeAi: 'clarify' })
    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ resumed: true })
  })
})

import { readFileSync } from 'node:fs'
import { transformSync } from 'esbuild'
import { describe, expect, it, vi } from 'vitest'
import { drainSubmission } from '../src/lib/submissionDrain'
import { getSchema } from '@tiptap/core'
import { EditorState } from '@tiptap/pm/state'
import { extensions } from '../src/editor/extensions'
import { ReadOnlyDocument } from '../src/editor/extensions/ReadOnlyDocument'

const source = readFileSync(new URL('../src/pages/Student.tsx', import.meta.url), 'utf8')
const from = source.indexOf('async (disclosure: SubmissionDisclosure) => {')
const to = source.indexOf('\n    },\n    [current?.id, current?.sessionId', from)
const code = transformSync('const finalizeSubmit = ' + source.slice(from, to) + '\n}', { loader: 'ts' }).code
function setup() {
  const editor = { setEditable: vi.fn(), getJSON: () => ({ text: 'captured A' }), getText: () => 'captured A' }
  let holds = new Set<string>()
  const env = {
    current: { id: 'A', sessionId: 'sessionA' }, editor, workspace: { ready: true, locked: false }, sessionLocked: false,
    recording: { dead: false, freezeNow: vi.fn(), resumeNow: vi.fn(), ready: vi.fn(async () => 'ready' as 'ready' | 'failed'), flushNow: vi.fn(async () => {}), pendingCount: vi.fn(() => 0) },
    submissionCompletions: { current: new Map() }, submittingSessions: { current: new Set<string>() }, mounted: { current: true },
    activeSubmissionDoc: { current: { id: 'A', sid: 'sessionA', editor } },
    setSubmissionHolds: (update: (s: Set<string>) => Set<string>) => { holds = update(holds) },
    setSealedSessions: vi.fn(), setClosedSessions: vi.fn(), submitRefusal: () => null, setDisclosureOpen: vi.fn(), setSubmitState: vi.fn(), setSessionLocked: vi.fn(), setHomeRefresh: vi.fn(),
    api: { submit: vi.fn(async () => ({})), getSession: vi.fn(async () => ({ session: { submittedAt: null as string | null } })) },
    drainSubmission, bounded: (promise: Promise<unknown>) => promise,
  }
  return { env, held: () => holds.has('sessionA'), run: () => new Function(...Object.keys(env), code + ';return finalizeSubmit({})')(...Object.values(env)) as Promise<void> }
}

describe('actual main workspace submission closure', () => {
  it('freezes and captures before awaiting durable recovery, then drains before sealing', async () => {
    const { env, run } = setup()
    let ready!: (value: 'ready') => void
    env.recording.ready.mockReturnValue(new Promise(resolve => { ready = resolve }))
    let pending = 1
    env.recording.pendingCount.mockImplementation(() => pending)
    env.recording.flushNow.mockImplementation(async () => { pending = 0 })
    const result = run()
    expect(env.editor.setEditable).toHaveBeenCalledWith(false)
    expect(env.api.submit).not.toHaveBeenCalled()
    ready('ready'); await result
    expect(env.recording.flushNow).toHaveBeenCalledOnce()
    expect(env.api.submit).toHaveBeenCalledWith('sessionA', { content: { text: 'captured A' }, plainText: 'captured A', disclosure: {} })
    expect(env.setSessionLocked).toHaveBeenCalledWith(true)
  })
  it('refuses to seal when queue hydration fails', async () => {
    const { env, run } = setup(); env.recording.ready.mockResolvedValue('failed')
    await run()
    expect(env.api.submit).not.toHaveBeenCalled()
    expect(env.setSubmitState).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }))
  })
  it('cancels a submission when a doc switch occurs during hydration', async () => {
    const { env, run } = setup()
    env.recording.ready.mockImplementation(async () => { env.activeSubmissionDoc.current.id = 'B'; return 'ready' })
    await run()
    expect(env.api.submit).not.toHaveBeenCalled()
    expect(env.setSessionLocked).not.toHaveBeenCalled()
    expect(env.setSubmitState).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }))
  })
  it('does not lock B or show A completion when switching during the submit request', async () => {
    const { env, run } = setup()
    env.api.submit.mockImplementation(async () => { env.activeSubmissionDoc.current.id = 'B'; return {} })
    await run()
    expect(env.setSessionLocked).not.toHaveBeenCalled()
    expect(env.setSealedSessions).toHaveBeenCalled()
    expect(env.setSealedSessions.mock.calls[0][0](new Set())).toEqual(new Set(['sessionA']))
    expect(env.setSubmitState).not.toHaveBeenCalledWith({ status: 'done' })
  })
  it('retains a session-scoped seal when A is reopened as a new editor before completion', async () => {
    const { env, run } = setup()
    env.api.submit.mockImplementation(async () => {
      env.activeSubmissionDoc.current = { id: 'A', sid: 'sessionA', editor: { ...env.editor, setEditable: vi.fn() } }
      return {}
    })
    await run()
    expect(env.setSealedSessions.mock.calls[0][0](new Set())).toEqual(new Set(['sessionA']))
    expect(env.setSessionLocked).not.toHaveBeenCalled()
    expect(env.activeSubmissionDoc.current.editor.setEditable).not.toHaveBeenCalledWith(true)
  })
  it('keeps an ambiguous submit read-only until its outcome can be confirmed', async () => {
    const { env, run, held } = setup()
    env.api.submit.mockRejectedValue(new Error('connection lost'))
    env.api.getSession.mockRejectedValue(new Error('offline'))
    await run()
    expect(held()).toBe(true)
    expect(env.editor.setEditable).not.toHaveBeenCalledWith(true)
    expect(env.setSubmitState).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }))
  })
  it('recognizes an acknowledged server seal after a lost submit response', async () => {
    const { env, run } = setup()
    env.api.submit.mockRejectedValue(new Error('409'))
    env.api.getSession.mockResolvedValue({ session: { submittedAt: 'now' } })
    await run()
    expect(env.setSessionLocked).toHaveBeenCalledWith(true)
    expect(env.setSubmitState).toHaveBeenCalledWith({ status: 'done' })
  })
})

it('keeps the writer-release barrier pending until an in-flight submit outcome resolves', async () => {
  const from = source.indexOf('  if (editor && workspace.ready && !workspace.locked) {')
  const to = source.indexOf('\n  const activeSubmissionDoc', from)
  const barrierCode = transformSync(source.slice(from, to), { loader: 'ts' }).code
  let resolve!: () => void, released = false
  const env = {
    editor: {}, workspace: { ready: true, locked: false }, current: { sessionId: 'A' },
    releaseBarriers: { current: new WeakMap<object, () => Promise<void>>() },
    recording: { persistNow: vi.fn(async () => {}) },
    submissionCompletions: { current: new Map([['A', { promise: new Promise<void>(done => { resolve = done }) }]]) },
  }
  new Function(...Object.keys(env), barrierCode)(...Object.values(env))
  const barrier = env.releaseBarriers.current.get(env.editor)!().then(() => { released = true })
  await Promise.resolve(); await Promise.resolve()
  expect(env.recording.persistNow).toHaveBeenCalledOnce()
  expect(released).toBe(false)
  resolve(); await barrier
  expect(released).toBe(true)
})

it('refuses sealing while offline events remain pending', async () => {
  vi.useFakeTimers()
  try {
    const recording = { ready: async () => 'ready' as const, flushNow: vi.fn(async () => {}), pendingCount: () => 2 }
    const result = expect(drainSubmission(recording, () => true)).rejects.toThrow('waiting to upload')
    await vi.advanceTimersByTimeAsync(2_100)
    await result
    expect(recording.flushNow).toHaveBeenCalledTimes(4)
  } finally { vi.useRealTimers() }
})

it('blocks programmatic changes to a frozen document, while allowing explicit verified-base installation', () => {
  const schema = getSchema(extensions)
  const editor = { isEditable: false }
  const plugins = ReadOnlyDocument.config.addProseMirrorPlugins!.call({ editor } as never)
  const state = EditorState.create({ schema, plugins })
  expect(state.applyTransaction(state.tr.insertText('toolbar mutation', 1)).transactions).toHaveLength(0)
  const loaded = state.applyTransaction(state.tr.insertText('recorded base', 1).setMeta('loadRecordedDocument', true))
  expect(loaded.state.doc.textContent).toBe('recorded base')
})

it('rejects a deferred old editor when either its document or session binding differs', () => {
  const from = source.indexOf('  const binding = candidateEditor?.storage.documentBinding')
  const to = source.indexOf('\n  const releaseBarriers', from)
  const bindingCode = transformSync(source.slice(from, to), { loader: 'ts' }).code
  const candidate = { storage: { documentBinding: { id: 'A', sid: 'sessionA' } } }
  const bind = (current: object) => new Function('candidateEditor', 'current', bindingCode + ';return editor')(candidate, current)
  expect(bind({ id: 'B', sessionId: 'sessionB' })).toBeNull()
  expect(bind({ id: 'A', sessionId: 'differentSession' })).toBeNull()
  expect(bind({ id: 'A', sessionId: 'sessionA' })).toBe(candidate)
})

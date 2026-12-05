/** Changes that editor plugins APPEND to a transaction (a markdown paste
 *  rule, the Link autolink mark) are never emitted by TipTap on their own.
 *  The recorder must still record them, or the server's replay silently
 *  diverges from the document the student sees. Real ProseMirror state, the
 *  real recorder and PasteCapture, and the app's own replay. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Editor } from '@tiptap/react'
import { getExtensionField, getSchema, markPasteRule, pasteRulesPlugin } from '@tiptap/core'
import { EditorState, type Plugin, type Transaction } from '@tiptap/pm/state'

const h = vi.hoisted(() => ({
  effects: [] as Array<() => (() => void)>, add: vi.fn(), slots: [] as unknown[], cursor: 0, nextPid: 1,
}))
vi.mock('react', () => ({
  useRef: (current: unknown) => { const i = h.cursor++; return h.slots[i] ?? (h.slots[i] = { current }) },
  useMemo: (fn: () => unknown, deps: unknown[]) => {
    const i = h.cursor++, old = h.slots[i] as { deps: unknown[]; value: unknown } | undefined
    if (old && old.deps.every((d, k) => d === deps[k])) return old.value
    const value = fn(); h.slots[i] = { deps, value }; return value
  },
  useState: (v: unknown) => [v, vi.fn()],
  useCallback: (fn: unknown) => fn,
  useEffect: (fn: () => (() => void)) => h.effects.push(fn),
}))
vi.mock('../src/lib/api', () => ({ api: { postEvents: vi.fn(async () => ({ ok: true })), postSnapshot: vi.fn(async () => ({ ok: true })) } }))
vi.mock('../src/db/dexie', () => ({ db: { pending: {
  where: () => ({ equals: () => ({ sortBy: async () => [] }) }),
  add: h.add, delete: vi.fn(async () => undefined), bulkDelete: vi.fn(async () => undefined), update: vi.fn(async () => 1),
} } }))
vi.mock('../src/lib/aiSourceRegistry', () => ({ matchesAiMessage: () => false }))
import { useSessionRecorder } from '../src/hooks/useSessionRecorder'
import { extensions } from '../src/editor/extensions'
import { PasteCapture } from '../src/editor/extensions/PasteCapture'
import { computeProvenance } from '../src/lib/provenance'
import { resetRecorderClock } from '../src/lib/recorderClock'

const schema = getSchema(extensions)
const baseJson = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Intro. ' }] }] }

let cleanup: (() => void) | undefined
beforeEach(() => {
  vi.useFakeTimers(); h.effects = []; h.slots = []; h.cursor = 0; h.nextPid = 1; h.add.mockReset()
  h.add.mockImplementation(async () => h.nextPid++)
  vi.stubGlobal('window', { setInterval, clearInterval, addEventListener: vi.fn(), removeEventListener: vi.fn() })
  vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: 'visible' })
  resetRecorderClock()
})
afterEach(() => { cleanup?.(); cleanup = undefined; vi.useRealTimers(); vi.unstubAllGlobals() })

/** The plugins PasteCapture installs (its observer among them). */
function pasteCapturePlugins(): Plugin[] {
  const ctx = { name: PasteCapture.name, options: { onPaste: undefined }, storage: {}, editor: {}, parent: undefined }
  return getExtensionField<() => Plugin[]>(PasteCapture, 'addProseMirrorPlugins', ctx).call(ctx)
}
/** The real Link autolink plugin, switched on (the shared config has it off). */
function autolinkPlugins(): Plugin[] {
  const link = extensions.find((e) => e.name === 'link')!.configure({ autolink: true })
  const ctx = { name: link.name, options: link.options, storage: {}, editor: { schema, isEditable: true }, type: schema.marks.link, parent: undefined }
  return getExtensionField<() => Plugin[]>(link, 'addProseMirrorPlugins', ctx).call(ctx)
}

/** A stand-in for TipTap's Editor: dispatch applies the transaction (and
 *  whatever plugins append) and emits 'transaction' for the ROOT only. */
function editorWith(plugins: Plugin[]) {
  let state = EditorState.create({ schema, plugins, doc: schema.nodeFromJSON(baseJson) })
  let listener: (arg: { transaction: Transaction }) => void = () => {}
  const editor = {
    get state() { return state },
    on: (_: string, fn: typeof listener) => { listener = fn }, off: vi.fn(), getJSON: () => state.doc.toJSON(),
  }
  const dispatch = (tr: Transaction) => { state = state.apply(tr); listener({ transaction: tr }) }
  h.cursor = 0
  useSessionRecorder(editor as unknown as Editor, 'session', true)
  cleanup = h.effects.at(-1)!()
  return { editor, dispatch, get state() { return state } }
}

function replay() {
  const events = h.add.mock.calls.map((c, i) => ({ id: String(i + 1), ...(c[0] as { ev: Record<string, unknown> }).ev }))
  return computeProvenance(schema, [{ id: 'base', ts: 0, content: baseJson }], events as never)
}

it('a plain-text paste that a markdown paste rule turns bold replays to the document the student sees', () => {
  const rule = markPasteRule({ find: /(?:^|\s)(\*\*(?!\s+\*\*)((?:[^*]+))\*\*(?!\s+\*\*))/g, type: schema.marks.bold })
  const rules = pasteRulesPlugin({ editor: { schema, extensionManager: { commands: {} } } as never, rules: [rule] })
  const e = editorWith([...rules, ...pasteCapturePlugins()])
  e.dispatch(e.state.tr.insertText('Pasted **key point** here.', 8).setMeta('uiEvent', 'paste').setMeta('paste', true))
  expect(e.state.doc.textContent).toBe('Intro. Pasted key point here.') // the rule did run
  e.dispatch(e.state.tr.insertText(' Typed after.', e.state.doc.content.size - 1))
  e.dispatch(e.state.tr.insertText('New ', 1))
  const prov = replay()
  expect(prov.stepsSkipped).toBe(0)
  expect(prov.finalDoc.eq(e.state.doc)).toBe(true)
  // still one event per student action: the rule's change rode in the paste's event
  expect(h.add.mock.calls.map((c) => (c[0] as { ev: { source: string } }).ev.source)).toEqual(['paste', 'input', 'input'])
})

it('an autolinked URL replays with its link, without an extra event', () => {
  const e = editorWith([...autolinkPlugins(), ...pasteCapturePlugins()])
  for (const ch of ' see https://example.com/paper and more') e.dispatch(e.state.tr.insertText(ch, e.state.doc.content.size - 1))
  expect(JSON.stringify(e.state.doc.toJSON())).toContain('"link"')
  const prov = replay()
  expect(prov.stepsSkipped).toBe(0)
  expect(prov.finalDoc.eq(e.state.doc)).toBe(true)
  expect(h.add).toHaveBeenCalledTimes(' see https://example.com/paper and more'.length)
})

it('the shared editor configuration no longer autolinks', () => {
  const link = extensions.find((e) => e.name === 'link')!
  expect((link.options as { autolink: boolean }).autolink).toBe(false)
})

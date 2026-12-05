/**
 * Provenance capture. Observes the running workbench and reports what happened
 * as a stream of plain JSON events (see types.ts). It does not store or send
 * anything itself: callers supply `onEvent` (later: a durable queue + server ingest).
 * Every event is emitted synchronously, at the moment its cause is observed.
 *
 * Sources:
 *  - Text model content events (in-page, synchronous): every change to every
 *    workspace document with the editor's own edit-source label, undo/redo flags,
 *    EOL and flush flags. A private copy of each document is kept so each change
 *    also records the text it removed, and drift is reported as an integrity error.
 *  - The workspace file system provider: saves, creates, renames, deletes.
 *  - DOM clipboard events on the editor. On copy/cut the editor writes a copy
 *    handle into the clipboard (`application/vnd.code.copymetadata`) whenever a
 *    paste provider with `prepareDocumentPaste` is registered, so we register one.
 *    A paste whose clipboard carries a handle this session issued is internal.
 *  - Trusted DOM input (keydown, paste, drop, ...): attached to each edit as
 *    evidence, so edits with no recent real input stand out.
 *  - Workbench commands, configuration changes, focus and visibility.
 */
import { getService, ICodeEditorService, ICommandService, IConfigurationService, IModelService } from '@codingame/monaco-vscode-api'
import { showNotice } from '../workbench/notice.js'
import { LIMITS } from '../../../src/lib/code/protocol'
import { ExtensionHostKind, registerExtension } from '@codingame/monaco-vscode-api/extensions'
import type { ITextModel } from '@codingame/monaco-vscode-api/vscode/vs/editor/common/model'
import type { Selection } from '@codingame/monaco-vscode-api/vscode/vs/editor/common/core/selection'
import { EditorOption } from '@codingame/monaco-vscode-api/vscode/vs/editor/common/config/editorOptions'
import type { editor } from 'monaco-editor'
import type { WorkspaceFileSystem } from '../workbench/workspaceFs.js'
import { installEditContextProbe, onEditContextInput } from './editContextProbe.js'
import { ILanguageConfigurationService } from '@codingame/monaco-vscode-api'
import { isWindows } from '@codingame/monaco-vscode-api/vscode/vs/base/common/platform'
import type { CaptureEvent, CaptureEventInput, CopyRange, EditReason, InputTarget, InputEvidence, PasteLink, TextChange, TypedMatch } from './types.js'

export interface CaptureOptions {
  /** Receives every event in order. Must not throw; must be cheap (queue and return). */
  onEvent(event: CaptureEvent): void
  fs: WorkspaceFileSystem
  /** Compare the private copy of each document with the editor after every change. Default true. */
  verify?: boolean
}

export interface CaptureHandle {
  dispose(): void
}

/** Clipboard type the editor uses for its copy metadata (JSON with an `id` handle). */
const EDITOR_COPY_METADATA_MIME = 'application/vnd.code.copymetadata'
/** Our own marker type, declared by the paste provider so the editor issues a copy handle. */
const COPY_MARKER_MIME = 'application/x-drafttrace-copy'

const NOISY_COMMANDS = /^(_|setContext$|workbench\.action\.(focus|closeQuickOpen)|editor\.action\.(trigger(Suggest|ParameterHints)|wordHighlight)|cursor|scroll|getContextKeyInfo|vscode\.)/
// compositionstart/compositionupdate: without EditContext (Firefox, Safari) the editor's textarea
// applies composed text while handling these, before any beforeinput of the same composition.
const INPUT_EVENTS = ['keydown', 'beforeinput', 'paste', 'drop', 'compositionstart', 'compositionupdate', 'compositionend', 'pointerdown', 'pointerup', 'cut', 'copy'] as const
/**
 * Input events whose `data` is text the platform entered in one go: an EditContext textupdate,
 * a composition (Firefox and Safari deliver dictation, text replacements and an input method's
 * commit this way), or one beforeinput insertText.
 */
const TEXT_INPUT_EVENTS = new Set(['textupdate', 'compositionstart', 'compositionupdate', 'compositionend', 'beforeinput'])
/** How long after a DOM paste event an edit labelled as a paste is linked to it. */
const PASTE_LINK_MS = 3000
/** The editor's find controller contribution and the part of its find state capture reads. */
const FIND_CONTROLLER_ID = 'editor.contrib.findController'
type FindContribution = { getState?(): { replaceString: string; isRevealed: boolean; isReplaceRevealed: boolean } } & editor.IEditorContribution
const decoder = new TextDecoder()

/**
 * The content event carries the editor's edit-source metadata in fields marked
 * @internal (stripped from the public typings). They are present at runtime in the
 * pinned library version; capture reports source 'none' if they ever disappear.
 */
type ContentEvent = editor.IModelContentChangedEvent & {
  detailedReasons?: Array<{ metadata: Record<string, unknown> }>
  detailedReasonsChangeLengths?: number[]
}

function toReason(metadata: Record<string, unknown> | undefined): EditReason {
  if (!metadata) return { source: 'none' }
  const { source, kind, detailedSource, name, ...rest } = metadata as Record<string, unknown> & { source?: unknown }
  const reason: EditReason = { source: String(source ?? 'none') }
  if (kind !== undefined) reason.kind = String(kind)
  if (detailedSource !== undefined && detailedSource !== null) reason.detailedSource = String(detailedSource)
  if (name !== undefined) reason.name = String(name)
  const extra = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined && v !== null && v !== ''))
  if (Object.keys(extra).length) reason.extra = extra
  return reason
}

function copyHandle(data: DataTransfer | null): string | undefined {
  const raw = data?.getData(EDITOR_COPY_METADATA_MIME)
  if (!raw) return undefined
  try {
    const id: unknown = JSON.parse(raw)?.id
    return typeof id === 'string' ? id : undefined
  } catch {
    return undefined
  }
}

const normalizeEol = (text: string) => text.replace(/\r\n/g, '\n')
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const graphemes = (text: string) => { let n = 0; for (const _ of segmenter.segment(text)) n++; return n }

interface CopySource {
  /** The text the editor puts on the clipboard for these selections, rebuilt from the document. */
  text: string
  ranges: CopyRange[]
  versionId: number
  /** Set when `text` is one contiguous slice of the document starting here. */
  offset?: number
  /** The editor wrote CRLF line breaks within and after each piece (it does on Windows). */
  crlf: boolean
}

/**
 * Rebuilds what the editor copies for these selections (mirrors the editor's
 * `getPlainTextToCopy`): selections in document order; with `emptySelectionClipboard`, an
 * empty selection copies its whole line plus the document's line break (once per line);
 * several pieces are joined with the document's line break. Offsets are UTF-16 code units
 * into the document text before the copy.
 */
export function copySourceOf(model: ITextModel, selections: readonly Selection[], emptySelectionClipboard: boolean, forceCRLF: boolean): CopySource | null {
  const eol = model.getEOL()
  // On Windows the editor converts each piece's line breaks (and the one it appends to a whole
  // line) to CRLF, but still joins the pieces with the document's line break.
  const pieceEol = forceCRLF ? '\r\n' : eol
  const sorted = [...selections].sort((a, b) => a.startLineNumber - b.startLineNumber || a.startColumn - b.startColumn)
  const hasEmpty = sorted.some(s => s.isEmpty())
  const hasNonEmpty = sorted.some(s => !s.isEmpty())
  if (!hasNonEmpty && !emptySelectionClipboard) return null
  const pieces: Array<{ offset: number; length: number; append: string }> = []
  const piece = (startLine: number, startCol: number, endLine: number, endCol: number, append = '') => {
    const offset = model.getOffsetAt({ lineNumber: startLine, column: startCol })
    pieces.push({ offset, length: model.getOffsetAt({ lineNumber: endLine, column: endCol }) - offset, append })
  }
  const lineMode = hasEmpty && emptySelectionClipboard
  let prevLine = 0
  for (const s of sorted) {
    if (lineMode && s.isEmpty()) {
      if (s.startLineNumber !== prevLine) piece(s.startLineNumber, 1, s.startLineNumber, model.getLineMaxColumn(s.startLineNumber), pieceEol)
    } else if (!s.isEmpty()) {
      piece(s.startLineNumber, s.startColumn, s.endLineNumber, s.endColumn)
    }
    prevLine = s.startLineNumber
  }
  const doc = model.getValue()
  const sliceOf = (p: { offset: number; length: number }) => {
    const slice = doc.slice(p.offset, p.offset + p.length)
    return forceCRLF ? slice.replace(/\r?\n/g, '\r\n') : slice
  }
  const text = pieces.map(p => sliceOf(p) + p.append).join(eol)
  const first = pieces[0]
  const contiguous = first !== undefined && doc.slice(first.offset, first.offset + text.length) === text
  return {
    text,
    ranges: pieces.map(({ offset, length, append }) => ({ offset, length, ...(append ? { wholeLine: true as const } : {}) })),
    versionId: model.getVersionId(),
    crlf: forceCRLF && eol !== '\r\n' && pieces.some(p => p.append || sliceOf(p).includes('\n')),
    ...(contiguous ? { offset: first.offset } : {}),
  }
}

/** What the document's language lets the editor add while typing (from its language configuration). */
export interface TypingRules {
  /** Auto-closing pairs, e.g. ( and ), quotes, and multi-character ones such as JavaScript's doc-comment opener and closer. */
  pairs: ReadonlyArray<{ open: string; close: string }>
  /** Text Enter may append after the indentation (onEnter rules), e.g. " * " in a doc comment, "// " in a line comment. */
  enterAppend: readonly string[]
}

const DEFAULT_RULES: TypingRules = {
  pairs: ['()', '[]', '{}', '""', "''", '``'].map(p => ({ open: p[0], close: p[1] })),
  enterAppend: [],
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const WHITESPACE = /^[ \t]*$/

/**
 * Does the text a "type" edit inserted agree with the input the browser reported in the
 * same task? Every change of the edit (one per cursor) must be explained.
 */
function typedMatch(input: InputEvidence | null, changes: readonly TextChange[], rules: TypingRules = DEFAULT_RULES, before = ''): TypedMatch {
  if (!input || !input.sameTask) return 'no-input'
  const enter = input.detail === 'insertParagraph' || input.detail === 'insertLineBreak'
  const data = input.data
  const append = rules.enterAppend.filter(Boolean).map(escapeRegExp).join('|')
  // Enter: one or more line breaks, each followed by indentation and possibly an onEnter append text.
  const enterPattern = new RegExp(`^(\\r?\\n[ \\t]*(?:${append || '(?!)'})?[ \\t]*)+$`)
  type Part = 'exact' | 'auto-close' | 'indent' | 'reindent' | 'text-input' | 'trim'
  const explained = (c: TextChange): Part | null => {
    // Indentation the editor added earlier and the key press left unused (Enter on an indented
    // blank line, a key typed into it): the editor removes it. Nothing is entered.
    if (c.text === '' && c.removed !== '' && WHITESPACE.test(c.removed)) return 'trim'
    if (enter) return enterPattern.test(c.text) ? (c.text.replace(/\r/g, '') === '\n' ? 'exact' : 'indent') : null
    if (data === undefined) return null
    if (c.text === data) return 'exact'
    // One text input event carrying several characters (dictation, an input method committing a
    // phrase, a text replacement, a script's insertText): the editor applies it as one edit per
    // character. Its own value, so a consumer that does not know it does not read it as typing.
    if (TEXT_INPUT_EVENTS.has(input.type) && (input.type !== 'beforeinput' || /^insert(Text|CompositionText|ReplacementText)$/.test(input.detail ?? ''))
      && c.text.length > 0 && data.includes(c.text) && graphemes(data) > 1) return 'text-input'
    // The entered character completed an auto-closing pair's opening and the editor added the close.
    for (const { open, close } of rules.pairs) {
      if (open.endsWith(data) && c.text === data + close) return 'auto-close'
      // A multi-character opening (a doc comment's) completed by this key; the close is its own change.
      if (open.length > 1 && open.endsWith(data) && c.text === close && before.slice(0, c.offset).endsWith(open)) return 'auto-close'
      // Auto-surround of a selection: one change inserts the opening char, another the closing one.
      if (open === data && c.text === close && changes.some(o => o.text === data)) return 'auto-close'
    }
    // Re-indent on type: a key that closes a block (a nested "}", "]" or ")") makes the editor
    // rewrite the line's indentation. The change replaces the indentation, from the line start up
    // to the cursor, with new indentation and the key: nothing but whitespace and the key.
    const indent = c.text.endsWith(data) ? c.text.slice(0, c.text.length - data.length) : null
    if (indent !== null && WHITESPACE.test(indent) && WHITESPACE.test(c.removed) && graphemes(data) === 1 && !/\s/.test(data)
      && (c.offset === 0 || before[c.offset - 1] === '\n')) return 'reindent'
    return null
  }
  const results = changes.map(explained)
  if (results.some(r => r === null)) return 'mismatch'
  const parts = results.filter(r => r !== 'trim')
  if (!parts.length) return 'mismatch'
  if (parts.includes('text-input')) return 'text-input'
  return parts.includes('reindent') ? 'reindent' : parts.includes('auto-close') ? 'auto-close' : parts.includes('indent') ? 'indent' : 'exact'
}

export async function startCapture(options: CaptureOptions): Promise<CaptureHandle> {
  const { fs, verify = true } = options
  const disposers: Array<() => void> = []
  let seq = 0
  /**
   * While a cut is being dispatched, events are held back so that the `clipboard.copy` for the
   * cut (emitted when the dispatch reaches the window in the bubble phase) comes BEFORE the edit
   * that removed the text: its offsets describe the document before that edit, and a consumer
   * reading the stream in order must see the copy first.
   */
  let held: Array<{ event: CaptureEventInput; t: number }> | null = null
  const send = (event: CaptureEventInput, t: number): number => {
    options.onEvent({ ...event, seq: ++seq, t } as CaptureEvent)
    return seq
  }
  const emit = (event: CaptureEventInput): number => {
    if (held) { held.push({ event, t: Date.now() }); return -1 }
    return send(event, Date.now())
  }
  const release = () => {
    const pending = held
    held = null
    for (const { event, t } of pending ?? []) send(event, t)
  }
  const listen = <K extends keyof WindowEventMap>(type: K, handler: (e: WindowEventMap[K]) => void, capture: boolean) => {
    window.addEventListener(type, handler, { capture })
    disposers.push(() => window.removeEventListener(type, handler, { capture }))
  }

  emit({ type: 'session.start', root: fs.root, userAgent: navigator.userAgent, library: '@codingame/monaco-vscode-api@39.0.4' })
  // Where focus is as the page starts: readers take a new page load as focused and visible
  // (the closing tab of the last one reported blur and hidden), so a page that opens in a
  // background tab, or without focus, has to say so.
  emit({ type: 'focus', focused: document.hasFocus(), visible: document.visibilityState === 'visible' })

  // ---- trusted input evidence ------------------------------------------------
  let lastTrusted: { type: string; detail?: string; data?: string; t: number; dispatch: number } | null = null
  /** The current or most recent composition, until the next key press or click outside one. */
  let composition: { keys: number; open: boolean } | null = null
  /** When the latest key that an input method took was pressed (see imeKey). */
  let lastImeKey: number | null = null
  /** A key an input method takes: its "Process" key, a dead key, or a character key while composing.
   *  Not arrows, Escape, Shift and the like, which move or cancel but enter nothing. */
  const imeKey = (e: KeyboardEvent) => !e.ctrlKey && !e.metaKey
    && (e.key === 'Process' || e.key === 'Dead' || e.key === 'Unidentified' || (e.key.length === 1 && (e.keyCode === 229 || e.isComposing)))
  let dispatchCounter = 0
  let currentDispatch = 0
  // Marks the end of the task that dispatched a trusted input event. A posted message
  // runs as a new task and, unlike setTimeout, is not throttled in background tabs.
  const taskEnd = new MessageChannel()
  taskEnd.port1.onmessage = (m: MessageEvent<number>) => { if (currentDispatch === m.data) currentDispatch = 0 }
  disposers.push(() => taskEnd.port1.close())
  const describe = (e: Event) => e instanceof KeyboardEvent ? e.key : e instanceof InputEvent ? e.inputType : undefined
  // (textupdate events have no inputType; their `data` carries the text.)
  const textOf = (e: Event): string | undefined => {
    if (e instanceof InputEvent) return e.data ?? undefined
    if (e instanceof CompositionEvent) return e.data || undefined
    // EditContext's TextUpdateEvent is not in TypeScript's DOM library yet.
    if (e.type === 'textupdate' && typeof (e as Event & { text?: unknown }).text === 'string') return (e as Event & { text: string }).text
    return undefined
  }
  const onInput = (e: Event) => {
    if (!e.isTrusted) {
      const detail = describe(e)
      emit({ type: 'dom.untrusted', eventType: e.type, ...(detail !== undefined ? { detail } : {}) })
      return
    }
    // A paste is linked only to an edit that lands before the student does anything else.
    if (pendingPaste && (e.type === 'keydown' || e.type === 'pointerdown') && performance.now() - pendingPaste.t > 0) pendingPaste = null
    // Key presses that feed a composition: an input method the student types into. The key that
    // opens one (an IME's first letter, a dead key) comes just before compositionstart.
    if (e.type === 'compositionstart') {
      // The key that opened it: an input-method key just before, or the last real input at all.
      const opened = lastImeKey !== null && (performance.now() - lastImeKey < 300 || lastTrusted?.type === 'keydown')
      composition = { keys: opened ? 1 : 0, open: true }
      lastImeKey = null
    } else if (e.type === 'compositionend') {
      if (composition) composition.open = false
      // (lastImeKey stays: one key can commit this composition and open the next.)
    } else if (e.type === 'keydown' && e instanceof KeyboardEvent) {
      const ime = imeKey(e)
      lastImeKey = ime ? performance.now() : null
      // A key pressed outside any composition ends a composition that never reported its end.
      if (!e.isComposing && !(ime && composition?.open)) composition = null
      else if (composition?.open && ime) composition.keys++
    } else if (e.type === 'pointerdown' && !composition?.open) composition = null
    const id = ++dispatchCounter
    currentDispatch = id
    taskEnd.port2.postMessage(id)
    const data = textOf(e)?.slice(0, 200)
    lastTrusted = { type: e.type, detail: describe(e), ...(data !== undefined ? { data } : {}), t: performance.now(), dispatch: id }
  }
  for (const type of INPUT_EVENTS) listen(type, onInput, true)
  // Text the platform inserts without a key event arrives only as an EditContext textupdate.
  if (!installEditContextProbe()) console.warn('capture: EditContext unavailable; relying on DOM input events only')
  const probeSub = onEditContextInput(onInput)
  disposers.push(() => probeSub.dispose())
  const evidence = (): InputEvidence | null => lastTrusted && {
    type: lastTrusted.type,
    ...(lastTrusted.detail !== undefined ? { detail: lastTrusted.detail } : {}),
    ...(lastTrusted.data !== undefined ? { data: lastTrusted.data } : {}),
    ageMs: Math.round(performance.now() - lastTrusted.t),
    sameTask: currentDispatch !== 0 && currentDispatch === lastTrusted.dispatch,
  }

  // ---- commands -------------------------------------------------------------
  const commands = await getService(ICommandService)
  let lastCommand: { id: string; t: number } | null = null
  const cmdSub = commands.onWillExecuteCommand(e => {
    if (NOISY_COMMANDS.test(e.commandId)) return
    lastCommand = { id: e.commandId, t: performance.now() }
    emit({ type: 'command', id: e.commandId })
  })
  disposers.push(() => cmdSub.dispose())

  // ---- what the record can hold ------------------------------------------------
  // A file longer than the record holds cannot be recorded; say so, rather than let changes go unseen.
  const tooLong = (path: string) => showNotice(`${path} is longer than the workspace can record (${LIMITS.fileChars.toLocaleString('en-US')} characters). Changes to it are not recorded until it is shorter.`)

  // ---- clipboard --------------------------------------------------------------
  /** copy id -> what was copied, and whether it came from a workspace document capture tracks. */
  const copies = new Map<string, { text: string; seq: number; tracked: boolean }>()
  let localCopyCounter = 0
  let pendingPaste: { seq: number; origin: PasteLink['origin']; copyId?: string; trusted: boolean; t: number; text: string } | null = null
  const codeEditors = await getService(ICodeEditorService)
  const pathOf = (model: ITextModel): string | undefined => {
    const uri = model.uri
    if (uri.scheme === 'file' && uri.path.startsWith(fs.root + '/')) return fs.rel(uri.path)
    if (uri.scheme === 'untitled') return `untitled:${uri.path}`
    return undefined
  }
  /** The event targets an editor's own text input (not its find widget or another input inside it). */
  const isEditorTextInput = (e: Event) => e.target instanceof Element && e.target.matches('.monaco-editor .native-edit-context, .monaco-editor textarea.inputarea')
  /** Which workbench input (other than an editor's text) an event targets, if any. */
  const inputTarget = (e: Event): InputTarget | undefined => {
    const el = e.target instanceof Element ? e.target : null
    if (!el || !el.closest('.monaco-workbench') || !el.matches('input, textarea, [contenteditable], .native-edit-context')) return undefined
    if (el.closest('.find-widget')) return 'find-widget'
    if (el.closest('.search-view')) return 'search'
    if (el.closest('.quick-input-widget')) return 'quick-input'
    if (el.closest('.explorer-folders-view')) return 'explorer'
    if (el.closest('.terminal-wrapper, .xterm')) return 'terminal'
    return 'input'
  }
  /**
   * Pastes into workbench inputs (find/replace, search/replace, ...). Their text can reach a
   * document through a replace, so an edit whose inserted text contains one is linked to it.
   */
  const inputPastes: Array<{ seq: number; origin: PasteLink['origin']; target: InputTarget; field: Element }> = []
  /** Replace edits: the find widget's Replace / Replace All, and replace in the search view (a real click or key). */
  const replaceTarget = (reason: EditReason, input: InputEvidence | null): InputTarget | undefined =>
    reason.source === 'cursor' && (reason.detailedSource === 'replace' || reason.detailedSource === 'replaceAll') ? 'find-widget'
      : reason.source === 'unknown' && reason.name === 'pushEditOperation' && input?.sameTask ? 'search' : undefined
  const fieldValue = (field: Element) => field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement ? field.value : field.textContent ?? ''
  /**
   * The Replace field a replace edit took its text from, and that text. For the find widget it is
   * the widget of the editor that ran the replace on `model`, found through the editor itself and
   * its find state, never through CSS classes that say what is focused or shown: the editor sets
   * those when it gets round to it (the find widget's `visible` class waits for a timer, which a
   * busy or throttled page runs late), so they can be missing at the moment of the edit.
   */
  const replaceSource = (target: InputTarget, model: ITextModel): { field: Element | null; text?: string } => {
    if (target !== 'find-widget') return { field: document.querySelector('.search-view .replace-input textarea') }
    const editors = codeEditors.listCodeEditors().filter(ed => ed.getModel() === model)
    const stateOf = (ed: (typeof editors)[number]) => ed.getContribution<FindContribution>(FIND_CONTROLLER_ID)?.getState?.()
    const active = document.activeElement
    // The editor holding the focus (in its Replace field or its text), else one whose replace part is open.
    const ed = editors.find(ed => active !== null && !!ed.getDomNode()?.contains(active))
      ?? editors.find(ed => stateOf(ed)?.isReplaceRevealed) ?? editors.find(ed => stateOf(ed)?.isRevealed)
    if (!ed) return { field: null }
    const field = ed.getDomNode()?.querySelector('.find-widget .replace-part textarea') ?? null
    // The find state's replace string is what the editor itself inserted from.
    const text = stateOf(ed)?.replaceString
    return { field, ...(typeof text === 'string' ? { text } : {}) }
  }
  const focusedPath = () => {
    const model = codeEditors.getFocusedCodeEditor()?.getModel()
    return model ? pathOf(model) : undefined
  }
  const matchCopy = (text: string) => {
    const wanted = normalizeEol(text)
    return [...copies].reverse().find(([, c]) => c.tracked && normalizeEol(c.text) === wanted)?.[0]
  }
  /**
   * Internal only when the clipboard carries a handle we issued, for a copy from a tracked
   * workspace document, AND the text still equals what was copied. A handle alone proves
   * nothing: it can come from an untracked editor (settings, output) or be written by any page.
   */
  const classify = (text: string, handle: string | undefined): { origin: PasteLink['origin']; copyId?: string } => {
    const copy = handle ? copies.get(handle) : undefined
    if (copy && handle) {
      if (normalizeEol(copy.text) !== normalizeEol(text)) return { origin: 'handle-text-mismatch', copyId: handle }
      return { origin: copy.tracked ? 'internal' : 'untracked-source', copyId: handle }
    }
    const byText = matchCopy(text)
    return byText ? { origin: 'internal-by-text', copyId: byText } : { origin: 'external' }
  }

  // Capture phase: where the copied text sits, read from the document BEFORE the editor
  // handles the event (a cut has removed the text by the bubble phase).
  let copySource: { event: Event; source: CopySource; t: number } | null = null
  const releaseAfterTask = new MessageChannel()
  releaseAfterTask.port1.onmessage = () => release() // fallback, should the bubble phase never be reached
  disposers.push(() => releaseAfterTask.port1.close())
  const onCopyCapture = (e: ClipboardEvent) => {
    copySource = null
    if (!isEditorTextInput(e)) return
    if (e.type === 'cut' && !held) { held = []; releaseAfterTask.port2.postMessage(0) }
    const editor = codeEditors.getFocusedCodeEditor()
    const model = editor?.getModel()
    if (!editor || !model) return
    const source = copySourceOf(model, editor.getSelections() ?? [], editor.getOption(EditorOption.emptySelectionClipboard), isWindows)
    if (source) copySource = { event: e, source, t: Date.now() }
  }
  listen('copy', onCopyCapture, true)
  listen('cut', onCopyCapture, true)

  // Bubble phase: the editor has already written its data to the clipboard.
  const onCopy = (e: ClipboardEvent) => {
    if (!isEditorTextInput(e)) return
    const text = e.clipboardData?.getData('text/plain') ?? ''
    const copyId = copyHandle(e.clipboardData) ?? `local-${++localCopyCounter}`
    const path = focusedPath()
    const source = copySource?.event === e ? copySource.source : null
    // Stamped when the copy began, so it is not later than the edits held back behind it.
    const t = copySource?.event === e ? copySource.t : Date.now()
    copySource = null
    // Report positions only when the copied text is exactly what they point at.
    const where = source && source.text === text
      ? { ranges: source.ranges, versionId: source.versionId, ...(source.offset !== undefined ? { offset: source.offset } : {}), ...(source.crlf ? { crlf: true as const } : {}) }
      : source ? { sourceMismatch: true as const } : {}
    // Cut from the context menu or palette: the editor copies with a `copy` event, then deletes.
    const menuCut = lastCommand?.id === 'editor.action.clipboardCutAction' && performance.now() - lastCommand.t < 1000
    if (menuCut) lastCommand = null // consumed: a later keyboard copy is not a cut
    const op = e.type === 'cut' || menuCut ? 'cut' : 'copy'
    const copySeq = send({ type: 'clipboard.copy', op, ...(path ? { path } : {}), text, copyId, trusted: e.isTrusted, ...where }, t)
    release()
    // A copy counts as from the workspace only when it was real (trusted) and its text is exactly
    // what the document held at the copied positions (a page script can rewrite clipboard data).
    copies.set(copyId, { text, seq: copySeq, tracked: path !== undefined && !path.startsWith('untitled:') && e.isTrusted && !!source && source.text === text })
  }
  listen('copy', onCopy, false)
  listen('cut', onCopy, false)

  /** Text this many characters long, pasted at every cursor of `ed`, would make its file longer
   *  than the record can hold (every route a paste takes into a document is checked with this). */
  type PasteTarget = { getModel(): ITextModel | null; getSelections(): Selection[] | null }
  const pasteTooLong = (ed: PasteTarget, text: string, perCursor?: readonly string[] | null): string | null => {
    const model = ed.getModel()
    if (!model || !text) return null
    const path = pathOf(model)
    if (!path || path.startsWith('untitled:')) return null
    const selections = ed.getSelections() ?? []
    const selected = selections.reduce((n, s) => n + model.getValueLengthInRange(s), 0)
    // One piece per cursor when the editor splits it so; otherwise the whole text at each cursor.
    const added = perCursor && perCursor.length === selections.length ? perCursor.reduce((n, t) => n + t.length, 0) : text.length * Math.max(1, selections.length)
    return model.getValueLength() - selected + added > LIMITS.fileChars ? path : null
  }
  const refusePaste = (path: string) => showNotice(`Not pasted: ${path} would be longer than the workspace can hold (${LIMITS.fileChars.toLocaleString('en-US')} characters).`)
  // The command palette's and the context menu's Paste read the clipboard API and hand the text to
  // the editor's paste handler, with no DOM paste event; capture's own plain-text paste does too.
  // The same check as the DOM paste below runs there, so no route can paste past the limit.
  type Triggerable = PasteTarget & { trigger(source: string | null | undefined, handlerId: string, payload: unknown): void }
  const guarded = new WeakSet<object>()
  const guardPaste = (ed: Triggerable) => {
    if (guarded.has(ed)) return
    guarded.add(ed)
    const original = ed.trigger.bind(ed)
    ed.trigger = (source, handlerId, payload) => {
      const p = payload as { text?: unknown; multicursorText?: unknown } | null
      if (handlerId === 'paste' && typeof p?.text === 'string') {
        const per = Array.isArray(p.multicursorText) ? p.multicursorText.filter((t): t is string => typeof t === 'string') : null
        const tooLong = pasteTooLong(ed, p.text, per)
        if (tooLong) {
          refusePaste(tooLong)
          return
        }
      }
      return original(source, handlerId, payload)
    }
  }
  for (const ed of codeEditors.listCodeEditors()) guardPaste(ed as unknown as Triggerable)
  const editorAddSub = codeEditors.onCodeEditorAdd((ed) => guardPaste(ed as unknown as Triggerable))
  disposers.push(() => editorAddSub.dispose())

  // Capture phase: read the clipboard before the editor handles (and consumes) the event.
  const onPaste = (e: ClipboardEvent) => {
    const text = e.clipboardData?.getData('text/plain') ?? ''
    const handle = copyHandle(e.clipboardData)
    const mimeTypes = [...(e.clipboardData?.types ?? [])]
    if (!isEditorTextInput(e)) {
      const target = inputTarget(e)
      if (!target) return
      const { origin, copyId } = classify(text, handle)
      const seq = emit({ type: 'clipboard.paste', target, text, origin, ...(copyId ? { copyId } : {}), mimeTypes, trusted: e.isTrusted })
      // Only pastes into a Replace field can reach a document (through a replace edit).
      const field = e.target instanceof Element && e.target.closest('.find-widget .replace-part, .search-view .replace-input') ? e.target : null
      if (field && text) { inputPastes.push({ seq, origin, target, field }); if (inputPastes.length > 500) inputPastes.shift() }
      return
    }
    const path = focusedPath()
    if (!path) return // pastes into editors capture does not track (settings JSON, output) are not recorded
    // A paste that would make the file longer than the record can hold is refused here.
    const pasteEditor = codeEditors.getFocusedCodeEditor()
    const tooLong = pasteEditor ? pasteTooLong(pasteEditor, text) : null
    if (tooLong) {
      e.preventDefault()
      e.stopImmediatePropagation()
      refusePaste(tooLong)
      return
    }
    const { origin, copyId } = classify(text, handle)
    // Files or links on the clipboard make the editor's path/link paste providers insert text
    // through a different edit (not labelled paste). Paste just the plain text instead, as a paste.
    const viaProviders = mimeTypes.includes('Files') || mimeTypes.includes('text/uri-list')
    const pasteSeq = emit({
      type: 'clipboard.paste', path, text, origin,
      ...(copyId ? { copyId } : {}),
      ...(handle && !copies.has(handle) ? { foreignHandle: true } : {}),
      mimeTypes, trusted: e.isTrusted,
      ...(viaProviders ? { plainTextOnly: true as const } : {}),
    })
    pendingPaste = text ? { seq: pasteSeq, origin, ...(copyId ? { copyId } : {}), trusted: e.isTrusted, t: performance.now(), text: normalizeEol(text) } : null
    if (viaProviders) {
      e.preventDefault()
      e.stopImmediatePropagation()
      if (text) codeEditors.getFocusedCodeEditor()?.trigger('keyboard', 'paste', { text, pasteOnNewLine: false, multicursorText: null, mode: null })
    }
  }
  listen('paste', onPaste, true)
  // Emptying a Replace field forgets the pastes into it.
  listen('input', (e: Event) => {
    const el = e.target instanceof Element ? e.target.closest('.find-widget .replace-part, .search-view .replace-input') && e.target : null
    if (el && !fieldValue(el)) for (let i = inputPastes.length - 1; i >= 0; i--) if (inputPastes[i].field === el) inputPastes.splice(i, 1)
  }, true)

  /** Links an edit labelled as a paste to the DOM paste that caused it, or classifies it by text when there was none. */
  const pasteLink = (reason: EditReason, inserted: string, pieces: readonly string[]): PasteLink | undefined => {
    if (reason.kind !== 'paste') return undefined
    // Linked only when the edit inserted exactly the pasted text (whole, or spread one line per cursor).
    const joined = normalizeEol(pieces.join('\n'))
    const matches = (text: string) => normalizeEol(inserted) === text || joined === text || joined === text.replace(/\n$/, '')
    if (pendingPaste && performance.now() - pendingPaste.t < PASTE_LINK_MS && matches(pendingPaste.text)) {
      const link: PasteLink = { pasteSeq: pendingPaste.seq, origin: pendingPaste.origin, trusted: pendingPaste.trusted, ...(pendingPaste.copyId ? { copyId: pendingPaste.copyId } : {}) }
      pendingPaste = null
      return link
    }
    // No DOM paste event (e.g. paste from the command palette or context menu, which read the clipboard API).
    return classify(inserted, undefined)
  }

  // The editor only writes a copy handle when some paste provider prepares copies.
  const { getApi } = registerExtension({ name: 'capture', publisher: 'drafttrace', version: '0.0.1', engines: { vscode: '*' } }, ExtensionHostKind.LocalProcess, { system: true })
  const vscode = await getApi()
  const pasteSub = vscode.languages.registerDocumentPasteEditProvider({ pattern: '**' }, {
    prepareDocumentPaste() { /* nothing to prepare: declaring the method is what matters */ },
  }, { providedPasteEditKinds: [], copyMimeTypes: [COPY_MARKER_MIME] })
  disposers.push(() => pasteSub.dispose())

  // ---- documents ------------------------------------------------------------
  const modelService = await getService(IModelService)
  const languageConfiguration = await getService(ILanguageConfigurationService)
  const rulesCache = new Map<string, TypingRules>()
  const rulesSub = languageConfiguration.onDidChange(() => rulesCache.clear()) // configurations load lazily
  disposers.push(() => rulesSub.dispose())
  const rulesFor = (model: ITextModel): TypingRules => {
    const languageId = model.getLanguageId()
    let rules = rulesCache.get(languageId)
    if (!rules) {
      const config = languageConfiguration.getLanguageConfiguration(languageId)
      const pairs = config.characterPair.getAutoClosingPairs().map(p => ({ open: p.open, close: p.close }))
      const enterAppend = (config.underlyingConfig.onEnterRules ?? []).map(r => r.action.appendText ?? '').filter(Boolean)
      rules = { pairs: pairs.length ? pairs : DEFAULT_RULES.pairs, enterAppend }
      rulesCache.set(languageId, rules)
    }
    return rules
  }
  const tracked = new Map<ITextModel, { path: string; shadow: string; tooLong: boolean; dispose(): void }>()
  let degradedReported = false

  const onContent = (model: ITextModel, e: ContentEvent) => {
    const state = tracked.get(model)
    if (!state) return
    const changes: TextChange[] = []
    const before = state.shadow
    let text = state.shadow
    for (const c of e.changes) {
      const removed = text.slice(c.rangeOffset, c.rangeOffset + c.rangeLength)
      changes.push({
        offset: c.rangeOffset,
        length: c.rangeLength,
        range: [c.range.startLineNumber, c.range.startColumn, c.range.endLineNumber, c.range.endColumn],
        text: c.text,
        removed,
      })
      text = text.slice(0, c.rangeOffset) + c.text + text.slice(c.rangeOffset + c.rangeLength)
    }
    state.shadow = text
    const over = text.length > LIMITS.fileChars
    if (over && !state.tooLong) tooLong(state.path)
    state.tooLong = over
    const reasons = e.detailedReasons ?? []
    if (!reasons.length && !degradedReported) {
      degradedReported = true
      emit({ type: 'capture.degraded', detail: 'text model events carry no edit-source metadata (library internals changed?); reasons will be "none"' })
    }
    const reason = toReason(reasons[0]?.metadata)
    const now = performance.now()
    // A command is attributed only if it ran after the latest real input and within 2 s.
    const command = lastCommand && now - lastCommand.t < 2000 && (!lastTrusted || lastCommand.t >= lastTrusted.t)
      ? { id: lastCommand.id, ageMs: Math.round(now - lastCommand.t) } : undefined
    const input = evidence()
    const inOrder = [...changes].reverse().map(c => c.text)
    const paste = pasteLink(reason, inOrder.join(''), inOrder)
    const typed = reason.source === 'cursor' && reason.kind === 'type' ? typedMatch(input, changes, rulesFor(model), before) : undefined
    // One text input event that carried several characters (dictation, a text replacement, an
    // input method committing a phrase, or a script calling insertText): still "typed", but not
    // keystroke by keystroke. Reported so analysis can tell.
    // Keys an input method took during a composition mean the student typed into it: not a burst.
    // That holds for edits the composition itself drives while open, and for its commit.
    const composed = reason.source === 'cursor' && (reason.kind === 'compositionType' || reason.kind === 'compositionEnd')
    const byComposition = !!input && (input.type === 'textupdate' || input.type.startsWith('composition') || (input.type === 'beforeinput' && input.detail === 'insertCompositionText'))
    const keyedComposition = composition !== null && composition.keys > 0 && (composed || (composition.open && byComposition))
    // ('exact' too: an editor that applies the whole text as one edit.)
    const burst = typed === 'text-input' || typed === 'exact'
      ? !keyedComposition && !!input?.sameTask && TEXT_INPUT_EVENTS.has(input.type) && graphemes(input.data ?? '') > 1
      // A composition (or a replacement the platform made without one) that put several characters
      // at one cursor with no key an input method took.
      : composed && !keyedComposition && changes.some(c => graphemes(c.text) > 1)
    // Keys the input method took during this composition, against the characters it has put in:
    // an input method spells what the student keys (several keys per character, or one for a
    // dead key or a syllable). More characters than keys came from the input method itself: a
    // predicted phrase, a dictionary entry, or whatever drives the composition.
    const imeKeys = keyedComposition && composition
      ? { keys: composition.keys, chars: composed ? Math.max(0, ...changes.map(c => graphemes(c.text))) : graphemes(input?.data ?? '') }
      : undefined
    if (reason.kind === 'compositionEnd' && composition && !composition.open) composition = null // the last edit of a composition
    // Replace edits: the replace string as it stands in its field, and every paste into that field
    // since it was last empty (the text may have been edited, or used as a regex template, since).
    const target = replaceTarget(reason, input)
    const source = target ? replaceSource(target, model) : null
    const field = source?.field ?? null
    const replaceText = source?.text ?? (field ? fieldValue(field) : undefined)
    if (field && !replaceText) for (let i = inputPastes.length - 1; i >= 0; i--) if (inputPastes[i].field === field) inputPastes.splice(i, 1)
    const viaInput = field ? inputPastes.filter(p => p.field === field) : []
    emit({
      type: 'edit',
      path: state.path,
      versionId: e.versionId,
      reason,
      ...(reasons.length > 1 ? { reasons: reasons.map((r, i) => ({ ...toReason(r.metadata), changeCount: e.detailedReasonsChangeLengths?.[i] ?? 0 })) } : {}),
      ...(e.isUndoing ? { undoRedo: 'undo' as const } : e.isRedoing ? { undoRedo: 'redo' as const } : {}),
      isFlush: e.isFlush,
      isEolChange: e.isEolChange,
      eol: e.eol === '\r\n' ? '\r\n' : '\n',
      changes,
      input,
      ...(typed ? { typed } : {}),
      ...(burst ? { burst: true as const } : {}),
      ...(imeKeys ? { composition: imeKeys } : {}),
      ...(target && replaceText !== undefined ? { replace: { target, text: replaceText } } : {}),
      ...(viaInput.length ? { inputPaste: viaInput.map(p => ({ pasteSeq: p.seq, origin: p.origin, target: p.target })) } : {}),
      ...(command ? { command } : {}),
      ...(paste ? { paste } : {}),
    })
    if (verify) {
      const actual = model.getValue()
      if (actual !== text) {
        emit({ type: 'capture.integrityError', path: state.path, versionId: e.versionId, detail: `shadow length ${text.length}, editor length ${actual.length}` })
        state.shadow = actual
      }
    }
  }

  const track = (model: ITextModel) => {
    const path = pathOf(model)
    if (!path || tracked.has(model)) return
    const shadow = model.getValue()
    const sub = model.onDidChangeContent(e => onContent(model, e as ContentEvent))
    tracked.set(model, { path, shadow, tooLong: false, dispose: () => sub.dispose() })
    emit({ type: 'doc.open', path, text: shadow, eol: model.getEOL() === '\r\n' ? '\r\n' : '\n', versionId: model.getVersionId() })
  }
  modelService.getModels().forEach(track)
  const addSub = modelService.onModelAdded(track)
  const removeSub = modelService.onModelRemoved(model => {
    const state = tracked.get(model)
    if (!state) return
    state.dispose()
    tracked.delete(model)
    emit({ type: 'doc.close', path: state.path })
  })
  disposers.push(() => { addSub.dispose(); removeSub.dispose(); for (const s of tracked.values()) s.dispose(); tracked.clear() })

  // A new file may start with text only if that text is what a tracked document at that path
  // already holds (it was produced by recorded edits), e.g. saving an editor left open on a
  // path that a rename moved away. See WorkspaceFileSystem.writeFile.
  const validatorSub = fs.setCreateValidator((path, text) => [...tracked.values()].some(d => d.path === path && d.shadow === text))
  disposers.push(() => validatorSub.dispose())

  // ---- file system ----------------------------------------------------------
  const fsSub = fs.onDidOperate(op => {
    switch (op.op) {
      case 'write': emit({ type: 'fs.write', path: op.path, created: op.created, size: op.content.byteLength, text: decoder.decode(op.content) }); break
      case 'mkdir': emit({ type: 'fs.mkdir', path: op.path }); break
      case 'delete': emit({ type: 'fs.delete', path: op.path, isDirectory: op.isDirectory, removedFiles: op.removedFiles }); break
      case 'rename': emit({ type: 'fs.rename', from: op.from, to: op.to, isDirectory: op.isDirectory, movedFiles: op.movedFiles }); break
    }
  })
  disposers.push(() => fsSub.dispose())

  // ---- configuration, focus ---------------------------------------------------
  const config = await getService(IConfigurationService)
  const cfgSub = config.onDidChangeConfiguration(e => {
    const keys = [...e.affectedKeys]
    emit({ type: 'config.change', keys, values: Object.fromEntries(keys.map(k => [k, config.getValue(k)])), source: e.source })
  })
  disposers.push(() => cfgSub.dispose())
  const onFocus = () => {
    // A composition the page lost focus during may never report its end.
    if (!document.hasFocus()) composition = null
    emit({ type: 'focus', focused: document.hasFocus(), visible: document.visibilityState === 'visible' })
  }
  listen('focus', onFocus, false)
  listen('blur', onFocus, false)
  document.addEventListener('visibilitychange', onFocus)
  disposers.push(() => document.removeEventListener('visibilitychange', onFocus))

  return { dispose() { for (const d of disposers.splice(0).reverse()) d() } }
}

/**
 * Drives a real ProseMirror editor (with the history plugin) and records each
 * transaction the way useSessionRecorder does, so analysis tests run against
 * the steps a browser session would actually produce — cut, paste over a
 * selection, char-by-char backspace, undo and redo included.
 */
import { getSchema } from '@tiptap/core'
import { EditorState, TextSelection, type Transaction } from '@tiptap/pm/state'
import { history, undo, redo } from '@tiptap/pm/history'
import { Slice, Fragment, type Schema } from '@tiptap/pm/model'
import { extensions } from '../../src/editor/extensions'
import type { ServerEvent } from '../../src/lib/api'

export const schema = getSchema(extensions) as Schema

export class EditSim {
  state: EditorState
  events: ServerEvent[] = []
  t = 1_700_000_000_000
  seq = 1000

  /** legacyHistory: record undo / redo the way recorders before the
   *  historyDir field did (no direction on the steps), so the engine has to
   *  infer it — what every session recorded before that change replays as. */
  readonly legacyHistory: boolean

  constructor(baseDoc?: unknown, opts: { legacyHistory?: boolean } = {}) {
    this.state = EditorState.create({ schema, plugins: [history()], ...(baseDoc ? { doc: schema.nodeFromJSON(baseDoc) } : {}) })
    this.legacyHistory = !!opts.legacyHistory
  }
  private rec(tr: Transaction, source: string, extra: Record<string, unknown> = {}) {
    const before = this.state.doc
    tr.setTime(this.t) // the history plugin groups undo steps by transaction time
    this.state = this.state.apply(tr)
    // Same as useSessionRecorder: a history event's steps carry its direction.
    const meta = source === 'history' && !this.legacyHistory ? (tr.getMeta('history$') as { redo?: unknown } | undefined) : undefined
    const historyDir = meta && typeof meta.redo === 'boolean' ? (meta.redo ? 'redo' : 'undo') : undefined
    this.events.push({
      id: this.events.length + 1, sessionId: 's', ts: this.t, source,
      delta: this.state.doc.nodeSize - before.nodeSize,
      steps: tr.steps.map((s) => (historyDir ? { ...s.toJSON(), historyDir } : s.toJSON())), clientSeq: this.seq++, ...extra,
    } as unknown as ServerEvent)
  }
  /** Type one character per transaction; '\n' splits the block (Enter). */
  type(text: string, gap = 150) {
    for (const ch of text) {
      this.t += gap
      if (ch === '\n') this.rec(this.state.tr.split(this.state.selection.from), 'input')
      else this.rec(this.state.tr.insertText(ch), 'input')
    }
  }
  backspace(n: number, gap = 100) {
    for (let i = 0; i < n; i++) {
      this.t += gap
      const p = this.state.selection.from
      this.rec(this.state.tr.delete(p - 1, p), 'input')
    }
  }
  /** Forward-Delete: remove the character after the cursor, one per transaction. */
  forwardDelete(n: number, gap = 100) {
    for (let i = 0; i < n; i++) {
      this.t += gap
      const p = this.state.selection.from
      this.rec(this.state.tr.delete(p, p + 1), 'input')
    }
  }
  /** Select the n characters before the cursor and delete them in one keystroke. */
  selectDelete(n: number, gap = 100) {
    this.t += gap
    const p = this.state.selection.from
    this.sel(p - n, p)
    this.rec(this.state.tr.deleteSelection(), 'input')
  }
  sel(from: number, to = from) {
    this.state = this.state.apply(this.state.tr.setSelection(TextSelection.create(this.state.doc, from, to)))
  }
  wait(ms: number) { this.t += ms }
  /** Select [from,to) and delete it (cut, or select + Delete). Returns the text. */
  cut(from: number, to: number): string {
    this.t += 500
    this.sel(from, to)
    const text = this.state.doc.textBetween(from, to, '\n')
    this.rec(this.state.tr.deleteSelection(), 'input')
    return text
  }
  /** Insert text at the selection (replacing it) as a paste / drop / ai event. */
  paste(text: string, source = 'paste') {
    this.t += 500
    const tr = this.state.tr.replaceSelection(new Slice(Fragment.from(schema.text(text)), 0, 0))
    this.rec(tr, source, { pastedTextLen: text.length })
  }
  /** Cut [from,to) keeping its structure (may span paragraphs). */
  cutSlice(from: number, to: number): Slice {
    this.t += 500
    this.sel(from, to)
    const slice = this.state.doc.slice(from, to)
    this.rec(this.state.tr.deleteSelection(), 'input')
    return slice
  }
  copySlice(from: number, to: number): Slice { return this.state.doc.slice(from, to) }
  pasteSlice(slice: Slice, source = 'paste') {
    this.t += 500
    this.rec(this.state.tr.replaceSelection(slice), source, { pastedTextLen: slice.content.textBetween(0, slice.content.size, '\n').length })
  }
  /** Drag [from,to) to `target`: one 'drop' transaction that deletes and inserts. */
  dragMove(from: number, to: number, target: number) {
    this.t += 500
    const slice = this.state.doc.slice(from, to)
    const tr = this.state.tr.delete(from, to)
    const at = tr.mapping.map(target)
    tr.replace(at, at, slice)
    this.rec(tr, 'drop', { pastedTextLen: to - from })
  }
  undo() { this.t += 400; undo(this.state, (tr) => this.rec(tr, 'history')) }
  redo() { this.t += 400; redo(this.state, (tr) => this.rec(tr, 'history')) }
  find(s: string): number {
    let pos = -1
    this.state.doc.descendants((n, p) => {
      if (n.isText && pos < 0) { const i = n.text!.indexOf(s); if (i >= 0) pos = p + i }
    })
    return pos
  }
  end(): number { return this.state.doc.content.size - 1 }
  text(): string { return this.state.doc.textContent }
}

export const S1 = 'The river had been rising for three days before anyone in the village thought to move the boats. '
export const S2 = 'My grandmother said the water always remembers where it used to run and it will come back there. '
export const S3 = 'We carried the chairs upstairs and stacked the books on the highest shelf we could reach that night. '
export const S4 = 'In the morning the street was a slow brown mirror and the dog would not leave the top of the stairs. '
export const BODY = S1 + S2 + S3 + S4

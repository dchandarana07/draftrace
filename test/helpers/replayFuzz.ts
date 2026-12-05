/**
 * Random coding records for differential tests of the replay
 * (test/codeReplayDifferential.test.ts): every edit kind the tracker treats
 * differently, at random places in small files, with the shapes that are easy
 * to get wrong (surrogate pairs, CRLF, two inserts at one offset, names that
 * are Object.prototype members or integers). Most events fit the files; some
 * are made not to, so refusals are compared too.
 */
import { diffAsChange, applyEvent } from '../../src/lib/code/replay'
import type { CauseKind, Change, CodeEvent, FileMap } from '../../src/lib/code/protocol'

/** An event before it is given its seq and time. */
type Draft = CodeEvent extends infer T ? (T extends CodeEvent ? Omit<T, 'seq' | 'ts'> : never) : never

const TOKENS = [
  'a', 'b', 'x', ' ', '\n', '\r\n', '\t', 'é', '😀', '𝔸', 'def ', 'foo', 'bar(', ')', '    ', 'x = 1', 'return x\n',
  'abcd', 'yyyy', 'print("hi")\r\n', 'for i in range(10):\n', '# note\n', '\uD83D', '\uDE00',
]
const NAMES = ['main.py', 'b.py', 'lib/c.py', 'constructor', '10', '2', 'toString', 'd.txt']
const EDIT_CAUSES: CauseKind[] = ['type', 'type.ime', 'auto', 'delete', 'cut', 'paste.internal', 'paste.external', 'drop', 'completion', 'snippet', 'tool', 'system', 'unknown']

/** `clean`: every event fits the files (the summary and the record page stop at the first that
 *  does not, so only clean records exercise them in full), with bursts of unknown and workspace
 *  edits close together (grouped rows on the record page). */
export type FuzzOptions = { events: number; bigFile?: boolean; clean?: boolean }

export function randomRecord(r: () => number, opts: FuzzOptions): { starter: FileMap; events: CodeEvent[] } {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]
  const int = (n: number) => Math.floor(r() * n)
  const words = (k: number) => {
    let s = ''
    for (let i = 0; i < k; i++) s += pick(TOKENS)
    return s
  }

  const starter: FileMap = {}
  const nFiles = 1 + int(3)
  for (let i = 0; i < nFiles; i++) starter[NAMES[i]] = r() < 0.15 ? '' : words(opts.bigFile ? 400 + int(400) : int(40))
  // The model: files as plain strings (replay.ts applyEvent), and per file its states, one per
  // applied edit, with the one it is at: an undo of k edits goes k states back, a redo forward.
  const files: FileMap = Object.assign(Object.create(null) as FileMap, starter)
  const timeline = new Map<string, { states: string[]; at: number }>()
  /** Set by the undo/redo branch: how far the next edit moves along the timeline. */
  let move = 0
  const deleted: string[] = []
  const events: CodeEvent[] = []
  let seq = 0
  let ts = 1000
  let ids = 0
  const copies: Array<{ id: string; text: string }> = []
  /** Text edits removed (4+ characters): put back later, it can keep its origin. */
  const removed: string[] = []

  const clean = opts.clean === true
  /** Set for a burst of edits close together. */
  let quick = false
  const push = (e: Draft, apply = true): boolean => {
    ts += quick ? int(2000) : r() < 0.02 ? 40 * 60_000 : r() < 0.05 ? 3 * 60_000 : int(3000)
    const ev = { ...e, seq: ++seq, ts } as CodeEvent
    events.push(ev)
    if (!apply) return false
    const ok = applyEvent(files, ev) === null
    if (ok && ev.type === 'edit') for (const c of ev.changes) if (c.r.length >= 4) removed.push(c.r)
    if (ok && ev.type === 'edit') {
      const tl = timeline.get(ev.file) ?? { states: [files[ev.file]], at: 0 }
      if (move !== 0) tl.at += move
      else {
        tl.states = tl.states.slice(Math.max(0, tl.at - 60), tl.at + 1)
        tl.states.push(files[ev.file])
        tl.at = tl.states.length - 1
      }
      timeline.set(ev.file, tl)
    }
    if (ok && ev.type === 'file.delete') timeline.delete(ev.file)
    if (ok && ev.type === 'file.rename') {
      const tl = timeline.get(ev.file)
      timeline.delete(ev.file)
      if (tl) timeline.set(ev.to, tl)
    }
    move = 0
    return ok
  }
  const names = () => Object.keys(files)
  const someFile = () => (names().length ? pick(names()) : null)
  const edit = (file: string, changes: Change[], kind: CauseKind, extra: Record<string, unknown> = {}) =>
    push({ type: 'edit', file, changes, cause: { kind }, ...extra } as Draft)
  /** A random range of the file's text: [o, o + n). */
  const range = (text: string, max: number) => {
    const o = int(text.length + 1)
    return { o, n: Math.min(text.length - o, int(max + 1)) }
  }

  while (events.length < opts.events) {
    const file = someFile()
    const roll = r()
    if (!file || roll < 0.03) {
      // Create: new content, empty, or a deleted file's content (its origins come back).
      const free = NAMES.filter((n) => files[n] === undefined)
      if (clean && !free.length) continue
      const name = clean ? pick(free) : pick(NAMES)
      const content = deleted.length && r() < 0.4 ? pick(deleted) : r() < 0.2 ? '' : words(int(12))
      push({ type: 'file.create', file: name, content, cause: { kind: pick(['system', 'unknown', 'tool', 'paste.external'] as CauseKind[]) } })
      continue
    }
    const text = files[file]
    if (roll < 0.05) {
      const ok = clean || r() < 0.85
      if (push({ type: 'file.delete', file, content: ok ? text : `${text}?` })) deleted.push(text)
      continue
    }
    if (roll < 0.07) {
      const free = NAMES.filter((n) => files[n] === undefined)
      if (!clean || free.length) push({ type: 'file.rename', file, to: clean ? pick(free) : pick(NAMES) })
      continue
    }
    if (roll < 0.3) {
      // A key press: insert, or type over a selection.
      const { o, n } = range(text, r() < 0.5 ? 0 : 3)
      edit(file, [{ o, r: text.slice(o, o + n), t: pick(TOKENS) }], pick(['type', 'type', 'type.ime', 'auto'] as CauseKind[]))
      continue
    }
    if (roll < 0.4) {
      const { o, n } = range(text, 8)
      if (n > 0) edit(file, [{ o, r: text.slice(o, o + n), t: '' }], pick(['delete', 'cut'] as CauseKind[]))
      continue
    }
    if (roll < 0.47) {
      // Several changes in one edit (multi-cursor, replace all, format), sometimes two at one offset.
      const k = 2 + int(5)
      const at = new Set<number>()
      for (let i = 0; i < k; i++) at.add(int(text.length + 1))
      const offsets = [...at].sort((a, b) => a - b)
      const changes: Change[] = []
      let floor = 0
      for (const o of offsets) {
        if (o < floor) continue
        const n = Math.min(int(4), text.length - o, (offsets.find((x) => x > o) ?? text.length) - o)
        changes.push({ o, r: text.slice(o, o + n), t: r() < 0.3 ? '' : words(1 + int(2)) })
        // A second insert at the same offset: after a removal there it overlaps (refused), before it it fits.
        if (r() < 0.2) {
          if (clean) changes.splice(changes.length - 1, 0, { o, r: '', t: words(1) })
          else changes.push({ o, r: '', t: words(1) })
        }
        floor = o + n
      }
      // Some refer to the changes out of order; replay sorts them (same-offset order matters, so not when clean).
      if (!clean && r() < 0.3) changes.reverse()
      if (changes.every((c) => c.r || c.t)) edit(file, changes.filter((c) => c.r || c.t), pick(EDIT_CAUSES))
      continue
    }
    if (roll < 0.55) {
      // Undo or redo of the newest one to three edits, as the editor sends it (one replaced range).
      const undo = r() < 0.6
      const tl = timeline.get(file)
      const k = 1 + int(3)
      const to = tl ? tl.at + (undo ? -k : k) : -1
      const target = tl && tl.states[tl.at] === text && to >= 0 && to < tl.states.length ? tl.states[to] : null
      if (target !== null && target !== text && r() < 0.9) {
        const changes = r() < 0.5 ? diffAsChange(text, target) : [{ o: 0, r: text, t: target }]
        move = undo ? -k : k
        edit(file, changes, undo ? 'undo' : 'redo')
      } else {
        const { o, n } = range(text, 3)
        if (n > 0 || r() < 0.5) edit(file, [{ o, r: text.slice(o, o + n), t: words(int(2)) }], undo ? 'undo' : 'redo')
      }
      continue
    }
    if (roll < 0.62) {
      // Copy a stretch, then maybe paste it (internal, linked by copyId) somewhere.
      const { o, n } = range(text, 30)
      const id = `c${++ids}`
      push({ type: 'copy', file, copyId: id, chars: n, o: r() < 0.9 ? o : undefined })
      copies.push({ id, text: text.slice(o, o + n) })
      continue
    }
    if (roll < 0.7 && copies.length) {
      const c = pick(copies)
      const pasteId = `p${++ids}`
      push({ type: 'paste', file, pasteId, origin: 'internal', copyId: c.id, chars: c.text.length })
      const t = r() < 0.8 ? c.text : words(2)
      const cur = files[file]
      const { o, n } = range(cur, 2)
      if (t) edit(file, [{ o, r: cur.slice(o, o + n), t }], 'paste.internal', { pasteId })
      continue
    }
    if (roll < 0.74 && removed.length) {
      // Removed text put back (a cut pasted, a line moved): by itself, or as a move inside one edit.
      const t = pick(removed)
      const kind = pick(['cut', 'delete', 'tool', 'drop', 'paste.internal', 'undo'] as CauseKind[])
      const { o, n } = range(text, 6)
      const at = int(text.length + 1)
      if (r() < 0.4 && n >= 4 && (at < o || at >= o + n || (!clean && at === o))) edit(file, [{ o, r: text.slice(o, o + n), t: '' }, { o: at, r: '', t: text.slice(o, o + n) }], kind)
      else edit(file, [{ o: at, r: '', t }], kind)
      continue
    }
    if (roll < 0.8) {
      // Text already in some file, put in by a command, a drop or an untraced internal paste.
      const src = files[pick(names())]
      const { o, n } = range(src, 24)
      const t = n >= 4 ? src.slice(o, o + n) : words(3)
      const at = int(text.length + 1)
      edit(file, [{ o: at, r: '', t }], pick(['tool', 'drop', 'paste.internal', 'cut', 'delete'] as CauseKind[]))
      continue
    }
    if (roll < 0.84) {
      const pasteId = `p${++ids}`
      const t = words(1 + int(r() < 0.1 ? 40 : 4))
      if (r() < 0.7) push({ type: 'paste', file, pasteId, origin: 'external', chars: t.length })
      const { o, n } = range(text, 3)
      edit(file, [{ o, r: text.slice(o, o + n), t }], 'paste.external', r() < 0.8 ? { pasteId } : {})
      continue
    }
    if (roll < 0.88 && clean) {
      // A burst of edits with no captured cause, or written by the workspace, close together in one
      // file: the record page lists them as one row. Some continue where the last ended, some jump.
      const kind = pick(['unknown', 'system'] as CauseKind[])
      let at = int(text.length + 1)
      quick = true
      for (let i = 2 + int(12); i > 0; i--) {
        const cur = files[file]
        if (cur === undefined) break
        if (r() < 0.3) at = int(cur.length + 1)
        at = Math.min(at, cur.length)
        const t = r() < 0.2 ? '' : words(1 + int(2))
        const n = Math.min(cur.length - at, t ? int(2) : 1 + int(2))
        if (!t && !n) continue
        if (edit(file, [{ o: at, r: cur.slice(at, at + n), t }], kind, r() < 0.5 ? { raw: null } : {})) at += t.length
      }
      quick = false
      continue
    }
    if (roll < 0.88) {
      // An edit that does not fit: wrong removed text, past the end, overlapping, or no such file.
      const kind = int(4)
      if (kind === 0 && text.length) {
        const { o } = range(text, 0)
        edit(file, [{ o: Math.min(o, text.length - 1), r: '\u0000', t: 'z' }], 'type')
      } else if (kind === 1) edit(file, [{ o: text.length + 1, r: '', t: 'z' }], 'type')
      else if (kind === 2 && text.length >= 2) edit(file, [{ o: 0, r: text.slice(0, 2), t: 'q' }, { o: 1, r: text.slice(1, 2), t: 'w' }], 'tool')
      else edit('nope.py', [{ o: 0, r: '', t: 'z' }], 'type')
      continue
    }
    // Events that change no file, for the summary and the record page.
    const k = int(7)
    if (k === 0) push({ type: 'attention', state: pick(['focus', 'blur', 'hidden', 'visible'] as const) })
    else if (k === 1) push({ type: 'run', runId: `r${++ids}`, language: 'python', entry: file, tests: r() < 0.5 })
    else if (k === 2) push({ type: 'run.end', runId: `r${ids}`, status: pick(['ok', 'error', 'stopped'] as const), ms: int(900), passed: int(4), failed: int(3), ...(r() < 0.5 ? { total: int(8) } : {}) })
    else if (k === 3) {
      const ref = events.length ? events[int(events.length)].seq : undefined
      push({ type: 'note', ref, kind: pick(['ai-tool', 'skipped', 'other', 'documentation'] as const), ...(r() < 0.3 ? { by: 'workspace' as const, fact: 'in-files' as const } : {}), text: 'n' })
    } else if (k === 4) push({ type: 'meta', info: { kind: pick(['session', 'program-input', 'scripted-input', 'settings']), origin: 'external', via: 'paste', chars: 3 } })
    else if (k === 5) push({ type: 'active', file })
    else push({ type: 'paste', file, pasteId: `p${++ids}`, origin: 'external', chars: 5 })
  }
  return { starter, events }
}

export type { Change }

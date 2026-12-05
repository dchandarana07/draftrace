/**
 * Rebuilds file contents from a capture stream. Pure, no DOM or workbench
 * dependencies, so the server can run the same code to validate an upload.
 *
 * Two states are tracked, because the workbench has both:
 *  - documents: text of each document open in the editor, built ONLY from the
 *    text a document was loaded with and the `edit` events applied to it;
 *  - disk: saved contents, starting from the seed.
 *
 * Every check compares one against the other:
 *  - a document loads (`doc.open`) with the disk text, or, right after a rename,
 *    with the text of the document that was moved;
 *  - a save (`fs.write` of an existing file) writes exactly the replayed document text.
 * Anything that does not line up is reported as an issue. A new file created
 * outside the editor (explorer "New File") starts empty; non-empty creation is
 * reported as `unexplained-content` unless it restores text that was at that path
 * before a delete or rename (undo, or saving an editor still open on the old path).
 */
import type { CaptureEvent, TextChange } from './types.js'

export interface ReplayIssue {
  seq: number
  path: string
  kind: 'sequence-gap' | 'removed-mismatch' | 'out-of-range' | 'write-mismatch' | 'open-mismatch' | 'edit-without-document' | 'unexplained-content' | 'integrity-error'
  detail: string
}

export interface ReplayResult {
  /** Final state: replayed document text where a document is open, else saved text. */
  files: Record<string, string>
  /** Replayed text of documents still open at the end of the stream. */
  documents: Record<string, string>
  issues: ReplayIssue[]
  editsApplied: number
}

export function applyChanges(text: string, changes: readonly TextChange[]): { text: string; problems: string[] } {
  const problems: string[] = []
  // The editor reports multi-range changes ordered from the end of the document to the
  // start, so applying them one after another with the reported offsets is correct.
  // The browser test asserts that ordering on every multi-change edit it sees.
  for (const c of changes) {
    if (c.offset < 0 || c.offset + c.length > text.length) {
      problems.push(`change at ${c.offset}+${c.length} outside text of length ${text.length}`)
      continue
    }
    const removed = text.slice(c.offset, c.offset + c.length)
    if (removed !== c.removed) problems.push(`removed text differs at ${c.offset}: expected ${JSON.stringify(c.removed)}, found ${JSON.stringify(removed)}`)
    text = text.slice(0, c.offset) + c.text + text.slice(c.offset + c.length)
  }
  return { text, problems }
}

const sorted = (map: Map<string, string>) => Object.fromEntries([...map].sort(([a], [b]) => a.localeCompare(b)))
const short = (s: string) => JSON.stringify(s.length > 60 ? s.slice(0, 60) + '…' : s)

export function replay(seed: Record<string, string>, events: readonly CaptureEvent[]): ReplayResult {
  const disk = new Map(Object.entries(seed))
  const documents = new Map<string, string>()
  /** Text that was at a path before it was deleted or renamed away. */
  const former = new Map<string, string>()
  /** rename target -> source, until the target's document opens. */
  const movedFrom = new Map<string, string>()
  const issues: ReplayIssue[] = []
  let editsApplied = 0
  const issue = (seq: number, path: string, kind: ReplayIssue['kind'], detail: string) => { issues.push({ seq, path, kind, detail }) }

  let lastSeq = 0
  for (const e of events) {
    if (e.seq !== lastSeq + 1) issue(e.seq, '', 'sequence-gap', `expected seq ${lastSeq + 1}, got ${e.seq}: events were lost, reordered or duplicated`)
    lastSeq = e.seq
    switch (e.type) {
      case 'doc.open': {
        const source = movedFrom.get(e.path)
        movedFrom.delete(e.path)
        const expected = source !== undefined && documents.has(source) ? documents.get(source) : disk.get(e.path)
        if (expected === undefined) {
          if (e.text !== '') issue(e.seq, e.path, 'unexplained-content', `document opened with ${e.text.length} chars the stream never produced`)
        } else if (expected !== e.text) {
          issue(e.seq, e.path, 'open-mismatch', `opened ${short(e.text)} but replay expected ${short(expected)}`)
        }
        // From here on the document is what the editor says it is; edits are checked against it.
        documents.set(e.path, e.text)
        break
      }
      case 'doc.close':
        documents.delete(e.path)
        break
      case 'edit': {
        const current = documents.get(e.path)
        if (current === undefined) { issue(e.seq, e.path, 'edit-without-document', 'edit to a document that is not open'); break }
        const { text, problems } = applyChanges(current, e.changes)
        for (const p of problems) issue(e.seq, e.path, p.includes('outside') ? 'out-of-range' : 'removed-mismatch', p)
        documents.set(e.path, text)
        editsApplied++
        break
      }
      case 'fs.write': {
        const doc = documents.get(e.path)
        if (!e.created && doc !== undefined && doc !== e.text) {
          issue(e.seq, e.path, 'write-mismatch', `saved ${short(e.text)} but the replayed document is ${short(doc)}`)
        } else if (e.created && e.text !== '' && former.get(e.path) !== e.text && doc !== e.text) {
          issue(e.seq, e.path, 'unexplained-content', `new file appeared with ${e.text.length} chars not produced by edits`)
        } else if (!e.created && doc === undefined && disk.get(e.path) !== e.text) {
          issue(e.seq, e.path, 'unexplained-content', `file rewritten with no open document (${e.text.length} chars)`)
        }
        disk.set(e.path, e.text)
        break
      }
      case 'fs.rename':
        for (const [from, to] of e.movedFiles) {
          const text = disk.get(from)
          disk.delete(from)
          if (text !== undefined) disk.set(to, text)
          const latest = documents.get(from) ?? text
          if (latest !== undefined) former.set(from, latest)
          movedFrom.set(to, from)
        }
        break
      case 'fs.delete':
        for (const p of e.removedFiles) {
          const latest = documents.get(p) ?? disk.get(p)
          if (latest !== undefined) former.set(p, latest)
          disk.delete(p)
        }
        break
      case 'capture.integrityError':
        issue(e.seq, e.path, 'integrity-error', e.detail)
        break
      default:
        break
    }
  }
  const files = new Map(disk)
  for (const [path, text] of documents) if (!path.startsWith('untitled:') && disk.has(path)) files.set(path, text)
  return { files: sorted(files), documents: sorted(documents), issues, editsApplied }
}

/**
 * Wire format for coding attempts ("drafttrace-code", version 2).
 *
 * One attempt is an ordered list of events. `seq` is contiguous per attempt
 * (1, 2, 3, ...) and is the only ordering the server trusts; `ts` is the
 * client's clock and is kept as a claim. Events that change files carry the
 * text they removed, so the server can replay the list and refuse a batch
 * that does not fit the files it already holds.
 *
 * DOM-free: imported by the server, the IDE package and the instructor report.
 */

export const LIMITS = {
  /** UTF-16 code units per file. */
  fileChars: 200_000,
  files: 60,
  pathChars: 200,
  /** Events per ingest request. */
  batchEvents: 500,
  /** Serialized size of one event. */
  eventBytes: 300_000,
  /** Changes inside one edit event (multi-cursor, replace-all, format). */
  editChanges: 5_000,
  noteChars: 2_000,
  /** Captured program output per stream per run. */
  runStreamChars: 262_144,
  /** UTF-8 bytes of all workspace files together: the code runner refuses a
   *  bigger workspace (runner/src/protocol.ts maxTotalFileBytes). */
  workspaceBytes: 5_000_000,
  /** Folder depth the runner accepts: at most this many path segments. */
  pathSegments: 8,
} as const

export type FileMap = Record<string, string>

/** Why a change happened, as captured at the moment it happened. Never
 *  inferred from size or timing: a change with no captured cause stays
 *  'unknown'. */
export type CauseKind =
  | 'type' // one trusted key press produced this text
  | 'type.ime' // composed through an input method
  | 'auto' // editor added it around a key press: closing bracket, indentation
  | 'delete' // backspace, delete, delete-word and similar
  | 'cut'
  | 'paste.internal' // clipboard content was copied inside this workspace
  | 'paste.external'
  | 'drop'
  | 'completion' // accepted suggestion
  | 'snippet'
  | 'tool' // editor command: format, comment, move line, rename, replace all
  | 'undo'
  | 'redo'
  | 'system' // starter reset, file written by a program run
  | 'unknown'

export const CAUSE_KINDS: readonly CauseKind[] = [
  'type', 'type.ime', 'auto', 'delete', 'cut', 'paste.internal', 'paste.external',
  'drop', 'completion', 'snippet', 'tool', 'undo', 'redo', 'system', 'unknown',
]

export type Cause = {
  kind: CauseKind
  /** Command or provider id when known, e.g. 'editor.action.formatDocument'. */
  detail?: string
}

/** Text a program run wrote into a file from input pasted into it while it ran (the workspace's
 *  runModel.stagesForWritten). The paste itself is the 'program-input' meta event; the edits that
 *  carry its text into the files are the program's writes, not pastes of their own. */
export function isProgramInputPaste(c: Cause): boolean {
  return (c.kind === 'paste.external' || c.kind === 'paste.internal') && c.detail === 'program input'
}

/** One replaced range. `o` is the UTF-16 offset in the file as it was before
 *  this event; `r` is the text that was there; `t` is the text put in. */
export type Change = { o: number; r: string; t: string }

type Base = { seq: number; ts: number }

export type EditEvent = Base & {
  type: 'edit'
  file: string
  changes: Change[]
  cause: Cause
  /** The editor's own reason object, kept verbatim so labels can be re-derived. */
  raw?: unknown
  /** Links a paste edit to its 'paste' event. */
  pasteId?: string
}
export type FileCreateEvent = Base & { type: 'file.create'; file: string; content: string; cause: Cause }
export type FileDeleteEvent = Base & { type: 'file.delete'; file: string; content: string }
export type FileRenameEvent = Base & { type: 'file.rename'; file: string; to: string }

export type PasteEvent = Base & {
  type: 'paste'
  file: string
  pasteId: string
  origin: 'internal' | 'external'
  /** The in-workspace copy this paste came from, when internal. */
  copyId?: string
  chars: number
}
/** `o` is the offset of the copied range in the file at copy time, so a later
 *  internal paste can inherit where that text originally came from. */
export type CopyEvent = Base & { type: 'copy'; file: string; copyId: string; chars: number; o?: number; cut?: boolean }
export type AttentionEvent = Base & { type: 'attention'; state: 'focus' | 'blur' | 'hidden' | 'visible' }
export type ActiveFileEvent = Base & { type: 'active'; file: string | null }
export type RunEvent = Base & { type: 'run'; runId: string; language: string; entry: string; tests?: boolean }
export type RunEndEvent = Base & {
  type: 'run.end'
  runId: string
  /** 'not-started': the code runner never started the program (it could not
   *  load: offline, blocked, or its files missing), so nothing ran. Such a run
   *  carries no test counts and no error fields. 'crashed' is a run that
   *  started and whose runner then stopped working. */
  status: 'ok' | 'error' | 'stopped' | 'timeout' | 'crashed' | 'not-started'
  ms: number
  errorType?: string
  errorLine?: number
  errorFile?: string
  passed?: number
  failed?: number
  /** Tests the run set out to run. passed + failed is fewer when it was
   *  stopped part way (Stop, time up). Absent from runs recorded before it. */
  total?: number
}
/** A note about a paste or anything else. Append-only: a later note about
 *  the same `ref` adds to the record, it does not replace it. */
export type NoteEvent = Base & {
  type: 'note'
  /** Who wrote it: the student, or the workspace itself (a fact it saw, such
   *  as text copied from the instructions it showed). Absent on notes
   *  recorded before the field existed; readers treat those as the
   *  student's (see `noteBy`). Like every event, a claim of the client. */
  by?: NoteAuthor
  /** On a workspace note: which fact it states (WORKSPACE_FACTS). The
   *  workspace writes nothing else, and its text is that fact's sentence. */
  fact?: WorkspaceFact
  /** seq of the event the note is about, if any. A note about a paste
   *  points at the paste's 'edit' event (the one that put the text in the
   *  file), not at the 'paste' event before it. */
  ref?: number
  kind: 'own-earlier' | 'course-material' | 'documentation' | 'ai-tool' | 'classmate' | 'other' | 'skipped' | 'reflection'
  text?: string
}
export type NoteAuthor = 'student' | 'workspace'

/** Who wrote a note. A note without `by` was recorded before notes carried it. */
export const noteBy = (n: Pick<NoteEvent, 'by'>): NoteAuthor => (n.by === 'workspace' ? 'workspace' : 'student')

/** The words the workspace starts its own notes with. Only for telling old
 *  records apart in what they say about themselves; never for authorship. */
export const WORKSPACE_NOTE_PREFIX = 'Noted by the workspace:'

/** Everything the workspace notes on its own about a paste, and the exact
 *  words it records. A workspace note with any other text is refused, so
 *  `by: 'workspace'` cannot carry words of the client's choosing. */
export const WORKSPACE_FACTS = {
  instructions: { kind: 'course-material', text: `${WORKSPACE_NOTE_PREFIX} copied from the assignment instructions shown in this workspace.` },
  'in-files': { kind: 'other', text: `${WORKSPACE_NOTE_PREFIX} the same text was already in the workspace files when it was pasted.` },
  'in-output': { kind: 'other', text: `${WORKSPACE_NOTE_PREFIX} the same text appeared in the program’s output in the terminal.` },
} as const satisfies Record<string, { kind: NoteEvent['kind']; text: string }>
export type WorkspaceFact = 'instructions' | 'in-files' | 'in-output'

export type MetaEvent = Base & { type: 'meta'; info: Record<string, string | number | boolean | null> }

export type CodeEvent =
  | EditEvent | FileCreateEvent | FileDeleteEvent | FileRenameEvent
  | PasteEvent | CopyEvent | AttentionEvent | ActiveFileEvent
  | RunEvent | RunEndEvent | NoteEvent | MetaEvent

export type CodeEventType = CodeEvent['type']

/** Distributes Omit over the union so each member keeps its own fields. */
export type Unsequenced<T = CodeEvent> = T extends CodeEvent ? Omit<T, 'seq'> : never

const NOTE_KINDS = ['own-earlier', 'course-material', 'documentation', 'ai-tool', 'classmate', 'other', 'skipped', 'reflection']
const RUN_STATUS = ['ok', 'error', 'stopped', 'timeout', 'crashed', 'not-started']
const ATTENTION = ['focus', 'blur', 'hidden', 'visible']

/** Names that are properties of every plain object. A file called one of
 *  these breaks code that indexes files by name in a `{}` (`__proto__` is not
 *  even stored), so no new file may have one as its whole path. */
const OBJECT_NAMES: ReadonlySet<string> = new Set(Object.getOwnPropertyNames(Object.prototype))

/** One path segment as the code runner accepts it (runner/src/protocol.ts
 *  PATH_SEGMENT): starts with a letter, digit or _, then letters, digits,
 *  spaces, _ . and -; 100 characters at most. */
const RUNNER_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.\- ]{0,99}$/

/**
 * A name a NEW file may have: a workspace-relative POSIX path the code runner
 * also accepts (see RUNNER_SEGMENT, at most LIMITS.pathSegments segments), and
 * not the name of an Object.prototype property. Used for starter files, the
 * Run file, and the names `file.create` and `file.rename` introduce.
 *
 * Files that already exist are referred to with `storedPath`, which is the
 * older, wider rule: attempts recorded before this rule may hold such names
 * and must keep replaying and accepting edits.
 */
export function validPath(p: unknown): p is string {
  if (!storedPath(p) || OBJECT_NAMES.has(p)) return false
  const parts = p.split('/')
  return parts.length <= LIMITS.pathSegments && parts.every((seg) => RUNNER_SEGMENT.test(seg))
}

/** Workspace-relative POSIX path as records have always allowed it: no
 *  leading slash, no '.' or '..' segments, no control characters or
 *  backslashes. For references to a file that already exists (an edit, a
 *  delete, a rename's source) and for reading stored records. */
export function storedPath(p: unknown): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.length > LIMITS.pathChars) return false
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(p)) return false
  if (p.startsWith('/') || p.endsWith('/')) return false
  return p.split('/').every((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
}

/** UTF-8 length of `s`, counted exactly as the runner counts file sizes
 *  (runner/src/protocol.ts utf8Length). */
export function utf8Length(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) { n += 4; i++ }
    else n += 3
  }
  return n
}

/** Characters in `s` leaving out spaces, tabs and line breaks: the unit of every
 *  character count the record pages show (src/code/attemptIndex.ts, origin.ts
 *  totalsFor), and so of the counts the workspace shows the student too. */
export function nonSpaceChars(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) n++
  }
  return n
}

/** UTF-8 bytes of all files together (compare with LIMITS.workspaceBytes). */
export function workspaceBytes(files: FileMap): number {
  let n = 0
  for (const k of Object.keys(files)) n += utf8Length(files[k])
  return n
}

const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max
const isSeq = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const optional = <T>(v: unknown, ok: (x: unknown) => x is T): boolean => v === undefined || ok(v)
const isId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v)

function validCause(c: unknown): c is Cause {
  if (!c || typeof c !== 'object') return false
  const { kind, detail } = c as Cause
  return CAUSE_KINDS.includes(kind) && (detail === undefined || isStr(detail, 200))
}

/** Returns null when `e` is a well-formed event, else a short reason.
 *  Shape only: whether an edit fits the current files is replay's job.
 *  A name a file is given (`file.create`, a rename's target) must pass
 *  `validPath`; a reference to a file that exists passes `storedPath`. */
export function eventProblem(e: unknown): string | null {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return 'not an object'
  const ev = e as Record<string, unknown>
  if (!isSeq(ev.seq)) return 'bad seq'
  if (!isCount(ev.ts)) return 'bad ts'
  switch (ev.type) {
    case 'edit': {
      if (!storedPath(ev.file)) return 'bad file'
      if (!validCause(ev.cause)) return 'bad cause'
      if (!optional(ev.pasteId, isId)) return 'bad pasteId'
      const ch = ev.changes
      if (!Array.isArray(ch) || ch.length === 0 || ch.length > LIMITS.editChanges) return 'bad changes'
      for (const c of ch) {
        if (!c || typeof c !== 'object') return 'bad change'
        const { o, r, t } = c as Change
        if (!isCount(o) || !isStr(r, LIMITS.fileChars) || !isStr(t, LIMITS.fileChars)) return 'bad change'
        if (r.length === 0 && t.length === 0) return 'empty change'
      }
      return null
    }
    case 'file.create':
      if (!validPath(ev.file)) return 'bad file'
      if (!isStr(ev.content, LIMITS.fileChars)) return 'bad content'
      return validCause(ev.cause) ? null : 'bad cause'
    case 'file.delete':
      if (!storedPath(ev.file)) return 'bad file'
      return isStr(ev.content, LIMITS.fileChars) ? null : 'bad content'
    case 'file.rename':
      // The source exists already; the target is a new name.
      return storedPath(ev.file) && validPath(ev.to) && ev.file !== ev.to ? null : 'bad rename'
    case 'paste':
      if (!storedPath(ev.file) || !isId(ev.pasteId) || !isCount(ev.chars)) return 'bad paste'
      if (ev.origin !== 'internal' && ev.origin !== 'external') return 'bad origin'
      return optional(ev.copyId, isId) ? null : 'bad copyId'
    case 'copy':
      if (!storedPath(ev.file) || !isId(ev.copyId) || !isCount(ev.chars) || !optional(ev.o, isCount)) return 'bad copy'
      return ev.cut === undefined || typeof ev.cut === 'boolean' ? null : 'bad cut'
    case 'attention':
      return ATTENTION.includes(ev.state as string) ? null : 'bad state'
    case 'active':
      return ev.file === null || storedPath(ev.file) ? null : 'bad file'
    case 'run':
      if (!isId(ev.runId) || !isStr(ev.language, 32) || !storedPath(ev.entry)) return 'bad run'
      return ev.tests === undefined || typeof ev.tests === 'boolean' ? null : 'bad tests'
    case 'run.end': {
      if (!isId(ev.runId) || !RUN_STATUS.includes(ev.status as string) || !isCount(ev.ms)) return 'bad run.end'
      if (ev.errorType !== undefined && !isStr(ev.errorType, 200)) return 'bad errorType'
      if (!optional(ev.errorLine, isCount) || !optional(ev.passed, isCount) || !optional(ev.failed, isCount) || !optional(ev.total, isCount)) return 'bad run.end'
      // A run that never started ran nothing: no test counts, and no error of the program's.
      if (ev.status === 'not-started' && [ev.passed, ev.failed, ev.total, ev.errorType, ev.errorLine, ev.errorFile].some((x) => x !== undefined)) return 'bad run.end'
      return ev.errorFile === undefined || storedPath(ev.errorFile) ? null : 'bad errorFile'
    }
    case 'note':
      if (!NOTE_KINDS.includes(ev.kind as string)) return 'bad note kind'
      if (!optional(ev.ref, isSeq)) return 'bad ref'
      if (ev.by !== undefined && ev.by !== 'student' && ev.by !== 'workspace') return 'bad by'
      if (ev.by === 'workspace') {
        // The workspace only ever states one of its fixed facts about one paste, in that fact's words.
        const f = Object.prototype.hasOwnProperty.call(WORKSPACE_FACTS, ev.fact as string) ? WORKSPACE_FACTS[ev.fact as WorkspaceFact] : null
        if (!f || ev.ref === undefined || ev.kind !== f.kind || ev.text !== f.text) return 'bad workspace note'
      } else if (ev.fact !== undefined) return 'bad fact'
      return ev.text === undefined || isStr(ev.text, LIMITS.noteChars) ? null : 'bad text'
    case 'meta': {
      const info = ev.info
      if (!info || typeof info !== 'object' || Array.isArray(info)) return 'bad info'
      const entries = Object.entries(info)
      if (entries.length > 40) return 'bad info'
      for (const [k, v] of entries) {
        if (k.length > 64) return 'bad info'
        if (v !== null && typeof v !== 'number' && typeof v !== 'boolean' && !isStr(v, 500)) return 'bad info'
      }
      return null
    }
    default:
      return 'unknown type'
  }
}

/**
 * True for events that are not work: the window's focus, which file is
 * open, facts about the browser. A page holds these back while its own
 * submit is under way (ide/src/session/submitHold.ts), and the server takes
 * the ones that page still sends in the moment of its own seal as part of
 * that moment rather than as work refused after it (server/routes/code.ts
 * noteRefused). Everything else, a file change above all, is sent and
 * counted.
 */
export function isAttentionEvent(e: { type: string }): boolean {
  return e.type === 'attention' || e.type === 'active' || e.type === 'meta'
}

/** True for events that change workspace files. */
export function changesFiles(e: CodeEvent): e is EditEvent | FileCreateEvent | FileDeleteEvent | FileRenameEvent {
  return e.type === 'edit' || e.type === 'file.create' || e.type === 'file.delete' || e.type === 'file.rename'
}

/** Returns null when `files` is an acceptable new workspace (starter files),
 *  else a reason. Every name must pass `validPath` and the whole must fit the
 *  runner's LIMITS.workspaceBytes. */
export function filesProblem(files: unknown): string | null {
  if (!files || typeof files !== 'object' || Array.isArray(files)) return 'not an object'
  const entries = Object.entries(files)
  if (entries.length > LIMITS.files) return 'too many files'
  let bytes = 0
  for (const [path, content] of entries) {
    if (!validPath(path)) return `bad path`
    if (!isStr(content, LIMITS.fileChars)) return `file too large or not text`
    bytes += utf8Length(content)
  }
  if (bytes > LIMITS.workspaceBytes) return 'files too large in total'
  return null
}

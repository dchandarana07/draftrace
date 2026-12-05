/**
 * How each captured origin is named, coloured and explained on the coding
 * record pages. One table, so the bar, the gutter, the legend, the roster
 * and the limits panel all say the same thing.
 *
 * Colour is data: every hue here stands for an origin and nothing else.
 * Typed text carries no background in the code view (it is most of the
 * code, and tinting it would tint everything); only its gutter mark is blue.
 * Pasted text is orange (as in the writing report), never red: a paste is
 * not wrong in itself. Untraced in-workspace pastes and drops share one hue;
 * they are the same kind of fact (a move whose source was lost).
 */
import type { OriginKind } from '../lib/code/origin'

export type OriginMeta = {
  /** Plain label, as short as it can be while still saying what was captured. */
  label: string
  /** One or two sentences: what the label means and how sure the record is. */
  means: string
  /** Solid colour for bars, legend swatches and the gutter. */
  color: string
  /** Background tint for characters in the code view; null = no tint. */
  tint: string | null
}

/** Order used everywhere: the student's own keys first, then the editor,
 *  then text from outside, then what the record cannot place. */
export const ORIGIN_ORDER: OriginKind[] = [
  'typed',
  'auto',
  'completion',
  'tool',
  'paste.external',
  'paste.internal',
  'drop',
  'system',
  'unknown',
  'starter',
]

/** Origins counted in totals and bars. Starter code is shown on its own. */
export const COUNTED_ORIGINS: OriginKind[] = ORIGIN_ORDER.filter((k) => k !== 'starter')

export const ORIGIN_META: Record<OriginKind, OriginMeta> = {
  typed: {
    label: 'Typed',
    means:
      'Entered by key presses in this editor, and the text matched the keys. Text entered through an input method (Japanese, Chinese, Korean, accented letters) counts as typed too: there the keys spell the characters rather than match them one for one. Where the browser reported how many keys went into the input method, more characters than keys is shown as a completion instead. Software that drives the browser can produce key presses that look the same; the record cannot tell them apart.',
    color: '#2563eb',
    tint: null,
  },
  auto: {
    label: 'Added while typing',
    means: 'Closing brackets, quotes and indentation the editor added or rewrote around a key press.',
    color: '#93c5fd',
    tint: null,
  },
  completion: {
    label: 'Completion',
    means: 'An editor suggestion or snippet the student accepted, or text an input method put in beyond the keys pressed in it (a predicted word or phrase). The record says a suggestion was accepted, not what produced it.',
    color: '#0d9488',
    tint: 'rgba(13, 148, 136, 0.15)',
  },
  tool: {
    label: 'Editor command',
    means: 'Text produced by an editor command such as format or rename that could not be traced back to text already in the files.',
    color: '#65a30d',
    tint: 'rgba(101, 163, 13, 0.14)',
  },
  'paste.external': {
    label: 'Pasted from outside',
    means:
      'Clipboard text that was not copied inside this workspace. Where it came from is not recorded: it may be documentation, another program, or the student’s own earlier code.',
    color: '#ea580c',
    tint: 'rgba(234, 88, 12, 0.12)',
  },
  'paste.internal': {
    label: 'Pasted, copy not traced',
    means: 'Pasted text that was copied inside this workspace, but the copied range could not be matched, so its earlier origin is lost.',
    color: '#c026d3',
    tint: 'rgba(192, 38, 211, 0.12)',
  },
  drop: {
    label: 'Dropped in',
    means: 'Text dragged into the editor whose earlier origin could not be traced.',
    color: '#c026d3',
    tint: 'rgba(192, 38, 211, 0.12)',
  },
  system: {
    label: 'Written by a program or the workspace',
    means: 'Text the student’s program wrote to a file during a run, or text the workspace wrote itself (a file reloaded or restored). The list of insertions says which. It is not typed: what the program read, and anything pasted into its input, is in the record of that run.',
    color: '#78716c',
    tint: 'rgba(120, 113, 108, 0.15)',
  },
  unknown: {
    label: 'Unknown cause',
    means: 'The record cannot say how this text got in: no cause was captured, or (for an undo it could not trace) the text it restored is not known. It holds when the text arrived and what it was, and the recorded detail.',
    color: '#6b7280',
    tint: 'repeating-linear-gradient(135deg, rgba(107, 114, 128, 0.22) 0 2px, rgba(107, 114, 128, 0.08) 2px 5px)',
  },
  starter: {
    label: 'Starter code',
    means: 'From the assignment’s starter files. Not counted in any total on this page.',
    color: '#cbd5e1',
    tint: null,
  },
}

/** Plain words for the `detail` strings the capture layer writes on a cause
 *  (src/lib/code/fromCapture.ts). Unlisted details are shown as recorded. */
const DETAIL_WORDS: Record<string, string> = {
  'typing label, no key press': 'the editor called it typing, but no key press was seen',
  'typing label, different text entered': 'the editor called it typing, but the text did not match the key pressed',
  'untraced undo': 'an undo brought the text back, but the text it restored could not be traced',
  'untraced redo': 'a redo brought the text back, but the text it restored could not be traced',
  'untraced paste': 'pasted from a copy made in the workspace, but the record was too long to trace where the copied text came from',
  'scripted paste': 'a paste the browser marked as generated by a script, not by a user action',
  'document replaced': 'the whole document was replaced at once',
  'file written without an editor': 'the file was written without going through the editor',
  'file created with content': 'a file appeared with content already in it',
  'editor reattached to file': 'an editor was reattached to a file that had been moved or deleted',
  resync: 'the record re-synchronised the file with the editor',
  reload: 'the file was reloaded from disk',
  load: 'the file was loaded into the editor',
  discard: 'unsaved changes were discarded',
  restore: 'a deleted file was restored',
  rename: 'a file was renamed',
  eol: 'line endings were switched',
  format: 'format document',
  'new file': 'a new empty file',
  'closing pair': 'closing bracket or quote',
  indentation: 'indentation the editor rewrote while typing',
  'input method': 'the input method put in more characters than keys were pressed in it, as with a predicted word or phrase',
  run: 'written by the student’s program during a run',
  'program input': 'pasted into the program’s input in the terminal, then written into this file by the program',
  'program input entered at once': 'entered into the program’s input in one piece, with no paste seen, then written into this file by the program',
  'program input in many pieces': 'written by the program, mixing text pasted into its input with its own in too many pieces to tell apart',
  'reload not matched to program writes': 'an open file was reloaded after the program wrote to it, and the new text did not match what the program wrote',
  'unrecorded file': 'the file was outside what the record can hold for a while (too long, one file too many, or a name it cannot store), so how this text got there was not recorded',
}

/** The label of one listed insertion: text labelled 'system' says whether the student's program
 *  wrote it during a run (cause detail 'run') or the workspace wrote it itself. */
/** What a label means, in the reader's words: to the student, "you" and "your" for the student. */
export function originMeans(kind: OriginKind, viewer: 'instructor' | 'student'): string {
  const m = ORIGIN_META[kind].means
  return viewer === 'student' ? m.replace(/the student’s/g, 'your').replace(/the student\b/g, 'you') : m
}

export function insertionLabel(ins: { kind: OriginKind; detail?: string }, viewer: 'instructor' | 'student'): string {
  if (ins.kind === 'system') return ins.detail === 'run' ? `Written by ${viewer === 'student' ? 'your' : 'the student’s'} program during a run` : 'Written by the workspace'
  return ORIGIN_META[ins.kind].label
}

export function detailWords(detail: string | undefined): string | null {
  if (!detail) return null
  if (DETAIL_WORDS[detail]) return DETAIL_WORDS[detail]
  if (detail.startsWith('type:')) return `the editor called it typing, driven by “${detail.slice(5) || 'nothing'}”`
  return detail
}

export const NOTE_KIND_LABEL: Record<string, string> = {
  'own-earlier': 'My own earlier work',
  'course-material': 'Course material',
  documentation: 'Documentation',
  'ai-tool': 'An AI tool',
  classmate: 'A classmate',
  other: 'Other',
  skipped: 'Chose not to say',
  reflection: 'Reflection',
}

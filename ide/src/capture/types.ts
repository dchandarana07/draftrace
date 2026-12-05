/**
 * Wire format of the capture stream. Everything here is plain JSON so it can be
 * queued, sent to the server and replayed without the workbench. Paths are
 * relative to the workspace folder. Offsets are UTF-16 code units, the same
 * unit as JavaScript string indices and the editor's own offsets.
 */

/** Why the editor says a text change happened. Copied from the editor's own edit-source metadata. */
export interface EditReason {
  /** e.g. 'cursor', 'suggest', 'snippet', 'unknown', 'applyEdits', 'setValue', 'eolChange', 'reloadFromDisk' */
  source: string
  /** For source 'cursor': 'type' | 'paste' | 'cut' | 'executeCommand' | 'executeCommands' | 'compositionType' | 'compositionEnd' */
  kind?: string
  /** For source 'cursor': the caller that drove the cursor edit, e.g. 'keyboard', a command id. */
  detailedSource?: string
  /** For source 'unknown': a free-form name chosen by the caller (e.g. an edit source string). */
  name?: string
  /** Any remaining metadata keys (extension id, provider id, ...). */
  extra?: Record<string, unknown>
}

export interface TextChange {
  /** Offset into the document as it is just before this change is applied (see replay.ts for ordering). */
  offset: number
  /** Number of UTF-16 code units replaced. */
  length: number
  /** [startLine, startColumn, endLine, endColumn], 1-based, as reported by the editor. */
  range: [number, number, number, number]
  /** Text inserted. */
  text: string
  /** Text that was replaced (computed by the capture layer from its own copy of the document). */
  removed: string
}

/** The most recent real (isTrusted) user input the page saw before an edit. */
export interface InputEvidence {
  /** DOM event type: keydown, paste, drop, compositionend, mousedown, beforeinput ... */
  type: string
  /** KeyboardEvent.key for keydown, inputType for beforeinput. */
  detail?: string
  /** InputEvent.data for beforeinput (the text the browser says the user entered), first 200 chars. */
  data?: string
  /** Milliseconds between that input and the edit. */
  ageMs: number
  /** True when the edit happened synchronously inside that event's dispatch. */
  sameTask: boolean
}

/**
 * Where pasted text came from.
 *  - internal: the clipboard carried a copy handle this session issued for a copy from a tracked
 *    workspace document, and the pasted text equals the copied text.
 *  - internal-by-text: no handle, but the text equals something copied from a tracked document (weaker).
 *  - untracked-source: our handle, but the copy came from an editor capture does not track
 *    (settings JSON, output, a file outside the workspace).
 *  - handle-text-mismatch: our handle, but the clipboard text differs from what was copied.
 *  - external: none of the above.
 */
export interface PasteLink {
  origin: 'internal' | 'internal-by-text' | 'untracked-source' | 'handle-text-mismatch' | 'external'
  /** isTrusted of the DOM paste event; absent when there was none. */
  trusted?: boolean
  /** seq of the `clipboard.paste` event this edit came from; absent when no DOM paste event was seen. */
  pasteSeq?: number
  copyId?: string
}

/**
 * For edits labelled cursor/type: does the inserted text agree with the same-task input?
 *  exact: equals the entered text; text-input: part of one input event that carried several characters
 *  (dictation, an input method, a text replacement, a script's insertText; see `burst`);
 *  auto-close: entered char plus its closing pair (from the language's configuration);
 *  indent: Enter plus indentation; reindent: the entered char, with the editor rewriting the
 *  indentation before it on its line (a nested closing bracket); mismatch: something else was
 *  inserted; no-input: no same-task input. Any of them may also remove indentation the editor
 *  added and the student left unused (Enter on an indented blank line).
 */
/** A workbench input other than a document's editor (see `clipboard.paste`). */
export type InputTarget = 'find-widget' | 'search' | 'quick-input' | 'explorer' | 'terminal' | 'input'

/** One piece of copied text: see `clipboard.copy`. */
export interface CopyRange { offset: number; length: number; wholeLine?: true }

export type TypedMatch = 'exact' | 'auto-close' | 'indent' | 'reindent' | 'text-input' | 'mismatch' | 'no-input'

interface Base { seq: number; t: number }

export type CaptureEvent =
  | (Base & { type: 'session.start'; root: string; userAgent: string; library: string })
  /** A document was loaded into the editor. Its text anchors replay and lets the server verify it. */
  | (Base & { type: 'doc.open'; path: string; text: string; eol: '\n' | '\r\n'; versionId: number })
  | (Base & { type: 'doc.close'; path: string })
  | (Base & {
      type: 'edit'
      path: string
      versionId: number
      reason: EditReason
      /** Present only when one event merged changes with different reasons: one entry per group, in `changes` order. */
      reasons?: Array<EditReason & { changeCount: number }>
      /** Present when the change came from undo or redo. */
      undoRedo?: 'undo' | 'redo'
      isFlush: boolean
      isEolChange: boolean
      eol: '\n' | '\r\n'
      changes: TextChange[]
      /** Most recent trusted user input, or null if none was ever seen. */
      input: InputEvidence | null
      /** Present on cursor/type edits. */
      typed?: TypedMatch
      /** Most recent workbench command (id and age in ms), when one ran after the latest real input and within 2 s. */
      command?: { id: string; ageMs: number }
      /** Present on edits labelled as a paste. */
      paste?: PasteLink
      /**
       * On cursor/type edits: the text input event behind it carried more than one character at once
       * (dictation, a text replacement, an input method committing a phrase, or a script calling
       * insertText). The editor applies such input as one edit per character, each flagged.
       * On composition edits (cursor/compositionType, compositionEnd): the composition inserted more
       * than one character and no key was pressed while it was open. That is how Firefox and Safari
       * deliver dictation, text replacements and a script's insertText (a one-shot composition);
       * an input method the student types into presses keys during the composition.
       */
      burst?: true
      /**
       * On edits an input method made while the student typed into it (keys it took during the
       * composition): those keys, counting the one that opened it, and the characters the edit
       * put in (the composition's text, or the whole committed text when the editor applies it
       * one character at a time). More characters than keys came from the input method itself.
       */
      composition?: { keys: number; chars: number }
      /**
       * On replace edits (find widget Replace/Replace All; search view replace by a real click or key):
       * the replace string as it stands in its field (a regex template when regex mode is on).
       */
      replace?: { target: InputTarget; text: string }
      /**
       * On replace edits: every paste into that Replace field since it was last empty. Replace edits are
       * labelled as commands; this is where their text came from.
       */
      inputPaste?: Array<{ pasteSeq: number; origin: PasteLink['origin']; target: InputTarget }>
    })
  | (Base & { type: 'fs.write'; path: string; created: boolean; size: number; text: string })
  | (Base & { type: 'fs.mkdir'; path: string })
  | (Base & { type: 'fs.delete'; path: string; isDirectory: boolean; removedFiles: string[] })
  | (Base & { type: 'fs.rename'; from: string; to: string; isDirectory: boolean; movedFiles: Array<[string, string]> })
  /**
   * Copy or cut inside the editor. `copyId` is the editor's copy handle (or `local-N` when it issued none).
   *
   * Where the copied text came from, in the document as it was just before the copy (UTF-16 offsets,
   * the same text the `doc.open`/`edit` stream reconstructs at `versionId`). Present only when capture
   * rebuilt exactly `text` from these positions; otherwise `sourceMismatch` is set and no positions are given.
   *  - `ranges`: the document ranges the editor copied, in document order. Each piece of the clipboard
   *    text is `doc.slice(offset, offset + length)`, plus the document's line break when `wholeLine` is set
   *    (an empty selection copies its whole line; the range then excludes the line's own break). With
   *    several ranges (multi-cursor) the pieces are joined with the document's line break.
   *  - `offset`: set when `text` is one contiguous slice of the document, `doc.slice(offset, offset + text.length)`
   *    (a single selection, or a whole-line copy that is not the last line). Absent for multi-cursor copies
   *    whose pieces are not adjacent.
   */
  | (Base & {
      type: 'clipboard.copy'; op: 'copy' | 'cut'; path?: string; text: string; copyId: string; trusted: boolean
      offset?: number
      ranges?: CopyRange[]
      versionId?: number
      sourceMismatch?: true
      /** The editor wrote CRLF line breaks within and after each piece (Windows); rebuild pieces with CRLF. */
      crlf?: true
    })
  /**
   * A paste event reached the editor. See PasteLink for `origin`. `foreignHandle` means the clipboard carried
   * another editor instance's copy handle (e.g. copied in a different tab or a desktop editor).
   */
  | (Base & {
      type: 'clipboard.paste'
      path?: string
      text: string
      origin: PasteLink['origin']
      copyId?: string
      foreignHandle?: boolean
      mimeTypes: string[]
      trusted: boolean
      /**
       * Set when the paste went into a workbench input instead of a document (no `path`): the find/replace
       * widget, the search view, quick open, the explorer's name box, the program terminal, or another input.
       * Text pasted into a find/replace or search input can reach a document through a replace; such edits
       * carry `inputPaste`.
       */
      target?: InputTarget
      /** The clipboard also carried files or links; capture had the editor paste only the plain text, as a paste. */
      plainTextOnly?: true
    })
  | (Base & { type: 'command'; id: string })
  | (Base & { type: 'dom.untrusted'; eventType: string; detail?: string })
  | (Base & { type: 'focus'; focused: boolean; visible: boolean })
  /** Effective values after the change; they change how labels should be read (e.g. autoClosingBrackets). */
  /** `source`: the workbench's ConfigurationTarget (2 user settings, 7 a default registered as a feature loads, 8 in memory). */
  | (Base & { type: 'config.change'; keys: string[]; values: Record<string, unknown>; source?: number })
  /** Capture lost a data source it relies on; labels after this are less informative. */
  | (Base & { type: 'capture.degraded'; detail: string })
  /** The capture layer's copy of a document stopped matching the editor's. Replay of that file is not trustworthy. */
  | (Base & { type: 'capture.integrityError'; path: string; versionId: number; detail: string })

export type CaptureEventType = CaptureEvent['type']
/** Distributes Omit over the union so each member keeps its own fields. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
export type CaptureEventInput = DistributiveOmit<CaptureEvent, 'seq' | 't'>

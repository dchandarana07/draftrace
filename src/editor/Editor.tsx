import { EditorContent, type Editor as EditorType } from '@tiptap/react'
import { Toolbar } from './Toolbar'
import { StatusBar, type SaveState } from './StatusBar'
import type { ServerSync } from '../hooks/useAutosave'
import './styles.css'

type Props = {
  editor: EditorType | null
  saveState: SaveState
  lastSavedAt: number | null
  /** Server side of the save status (see StatusBar). */
  sync?: ServerSync
  unsentSince?: number | null
  stoppedLabel?: string
  /** Short visible note in the status bar (why Submit is unavailable). */
  note?: string | null
  trailing?: React.ReactNode
  /** False for a personal document: nothing is submitted to an instructor. */
  forAssignment?: boolean
}

export function Editor({ editor, saveState, lastSavedAt, sync, unsentSince, stoppedLabel, note, trailing, forAssignment = true }: Props) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Toolbar editor={editor} />
      <div
        // !min-h-0: .editor-surface sets min-height 100% (right for the quiz
        // canvas); here it pushed the status bar below the window.
        className="editor-surface relative !min-h-0 flex-1 overflow-y-auto bg-slate-100 dark:bg-slate-950"
        role="region"
        aria-label={forAssignment
          ? 'Document editor — your writing process (typing, pasting, edits, timing) is recorded for this assignment.'
          : 'Document editor — your writing process (typing, pasting, edits, timing) is recorded.'}
      >
        <div className="editor-paper">
          <EditorContent editor={editor} />
          {trailing}
        </div>
      </div>
      <StatusBar
        editor={editor}
        saveState={saveState}
        lastSavedAt={lastSavedAt}
        sync={sync}
        unsentSince={unsentSince}
        stoppedLabel={stoppedLabel}
        note={note}
        forAssignment={forAssignment}
      />
    </div>
  )
}

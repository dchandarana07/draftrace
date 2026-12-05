/**
 * Refuses drag-and-drop that starts outside the page: files from the computer (which the
 * explorer would upload and the editor would open or insert) and text dragged in from
 * another application or tab. Drags that start inside the workbench (moving a file in
 * the explorer, dragging an editor tab or a view) are untouched. Moving selected text
 * inside the editor is not HTML drag-and-drop at all (the editor tracks the mouse), and is
 * recorded as an `editor.contrib.dragAndDrop` edit.
 *
 * Without this, a dropped file could also make the browser navigate away from the page.
 * Listeners run in the capture phase on window, ahead of every workbench handler.
 */
let installed = false
/** A type only drags that start in this page carry: set on dragstart, never by another page or the OS. */
const INTERNAL_TYPE = `application/x-drafttrace-drag-${Math.random().toString(36).slice(2)}`
/** Drag events refused so far, and whether the last one was trusted (for the browser test). */
export const dropGuardStats = { refused: 0, drops: 0, lastTrusted: false }

export function installDropGuard(target: Window = window): void {
  if (installed) return
  installed = true
  target.addEventListener('dragstart', e => { e.dataTransfer?.setData(INTERNAL_TYPE, '') }, true)
  const refuse = (e: DragEvent) => {
    const types = [...(e.dataTransfer?.types ?? [])]
    // Files never come from inside the page; anything else must carry this page's marker.
    if (types.includes(INTERNAL_TYPE) && !types.includes('Files')) return
    dropGuardStats.refused++
    if (e.type === 'drop') dropGuardStats.drops++
    dropGuardStats.lastTrusted = e.isTrusted
    e.preventDefault() // never let the browser open the dropped file in place of the page
    e.stopImmediatePropagation()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'none'
  }
  for (const type of ['dragenter', 'dragover', 'drop'] as const) target.addEventListener(type, refuse, true)
}

/**
 * The Enter that commits a name typed into the explorer (New File, New Folder, Rename) must
 * not also be delivered as text. Without this, the workbench creates and focuses the new
 * file's editor while the keydown is still being dispatched, and the key's default action
 * (an `insertParagraph`) lands in that editor: every new file started with a newline that
 * capture recorded as typing (observed on every New File in the browser test). That edit,
 * arriving immediately after the model was created, was also what most often triggered the
 * tokenizer error "Cannot set null/undefined state" (see settings.ts, asyncTokenization).
 */
export function installExplorerEnterGuard(target: Window = window): void {
  target.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing || !(e.target instanceof Element)) return
    if (e.target.closest('.explorer-folders-view .monaco-inputbox')) e.preventDefault()
  }, true)
}

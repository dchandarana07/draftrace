/**
 * What a first-time student sees, beyond what settings can express.
 *
 * On open: the file explorer on the left (Explorer and Search are the only side bar views),
 * the assignment's file in the editor, and a status bar with the cursor position,
 * indentation and language. The panel (the program terminal) opens when the student runs
 * their code. There is no title bar, menu bar, accounts button or layout control; the host
 * page draws its own top bar. The gear menu holds the few preferences a student may want.
 */
import { getService, IStatusbarService, IStorageService, IWorkbenchLayoutService } from '@codingame/monaco-vscode-api'
import { MenuId, MenuRegistry } from '@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions'
import { StorageScope, StorageTarget } from '@codingame/monaco-vscode-api/vscode/vs/platform/storage/common/storage'
import { Parts } from '@codingame/monaco-vscode-api/vscode/vs/workbench/services/layout/browser/layoutService'

/** Status bar entries that do nothing useful here (the line-ending and encoding pickers are removed). */
export const HIDDEN_STATUS_ENTRIES = ['status.editor.eol', 'status.editor.encoding', 'status.workbench.keyboardLayout']
/** Panel tabs that are not part of the student's surface. Output stays available to the host (Run). */
const UNPINNED_PANELS = ['workbench.panel.output']
const SIDEBAR_WIDTH = 248

/** Gear menu: command palette, theme, font size. Call before `initialize()`. */
export function contributeGearMenu(): void {
  const items: Array<[string, string, string, number]> = [
    ['workbench.action.selectTheme', 'Color Theme', '2_preferences', 1],
    ['editor.action.fontZoomIn', 'Increase Font Size', '3_font', 1],
    ['editor.action.fontZoomOut', 'Decrease Font Size', '3_font', 2],
    ['editor.action.fontZoomReset', 'Reset Font Size', '3_font', 3],
  ]
  for (const [id, title, group, order] of items) MenuRegistry.appendMenuItem(MenuId.GlobalActivity, { command: { id, title }, group, order })
}

/** Adjustments that need the running workbench. */
export async function applyStudentLayout(): Promise<void> {
  const storage = await getService(IStorageService)
  storage.store('workbench.activity.showAccounts', false, StorageScope.PROFILE, StorageTarget.USER)

  // An unpinned panel has no tab unless it is the one showing (e.g. if the host reveals it).
  const pinnedKey = 'workbench.panel.pinnedPanels'
  const pinned = JSON.parse(storage.get(pinnedKey, StorageScope.PROFILE, '[]')) as Array<{ id: string; pinned: boolean; visible?: boolean; order?: number }>
  for (const id of UNPINNED_PANELS) {
    const entry = pinned.find(p => p.id === id)
    if (entry) entry.pinned = false
    else pinned.push({ id, pinned: false, visible: true })
  }
  storage.store(pinnedKey, JSON.stringify(pinned), StorageScope.PROFILE, StorageTarget.USER)

  const statusbar = await getService(IStatusbarService) as unknown as { updateEntryVisibility?(id: string, visible: boolean): void }
  for (const id of HIDDEN_STATUS_ENTRIES) statusbar.updateEntryVisibility?.(id, false)

  // The search results summary ends with " - " before an "Open in editor" link (search editors are
  // not available, and style.css hides the link): drop the dangling separator.
  const sidebar = document.querySelector('.part.sidebar') ?? document.body
  new MutationObserver(() => {
    for (const message of sidebar.querySelectorAll('.search-view .messages .message')) {
      for (const node of message.childNodes) if (node.nodeType === Node.TEXT_NODE && node.textContent === ' - ') node.textContent = ''
    }
  }).observe(sidebar, { subtree: true, childList: true, characterData: true })

  const layout = await getService(IWorkbenchLayoutService)
  const size = layout.getSize(Parts.SIDEBAR_PART)
  if (size.width > SIDEBAR_WIDTH) layout.setSize(Parts.SIDEBAR_PART, { width: SIDEBAR_WIDTH, height: size.height })
}

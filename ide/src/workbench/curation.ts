/**
 * Command curation: what a student can see and run in the workbench.
 *
 * Three tiers, because the workbench reaches commands three ways:
 *
 *  1. VISIBLE (palette, every menu, editor context menu, view/editor title bars):
 *     an ALLOWLIST. Anything not listed in PALETTE (or SUBMENUS) is not shown,
 *     so a library upgrade that adds a menu item or palette command adds nothing
 *     visible until someone reviews it. Quick-access prefixes are allowlisted too.
 *  2. KEYBINDINGS: a default keybinding survives only if its command is allowed to be
 *     visible (PALETTE), is a reviewed keyboard-only command (KEYS_ONLY), or is an
 *     internal command with no title (cursor movement, list navigation, ...). The
 *     browser test asserts every surviving internal command matches a reviewed
 *     family in INTERNAL_KEYBINDING_COMMANDS, so a new one fails loudly.
 *  3. EXECUTION: DENIED commands do not run at all, from any source (keybinding,
 *     menu, palette, extension API, page script through the command service). These
 *     are the commands that would open a channel for text to enter the workspace
 *     without a recorded label, or that are dead ends in this product.
 *
 * Hiding is not the boundary for provenance; the sinks are (workspaceFs.ts refuses
 * unexplained file content, userData.ts refuses user snippets/keybindings, dropGuard.ts
 * refuses external drops). Curation keeps the surface small and honest.
 *
 * Install before `initialize()`.
 */
import { MenuId, MenuRegistry, isIMenuItem, isISubmenuItem, type IMenuItem, type ISubmenuItem } from '@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions'
import { CommandsRegistry } from '@codingame/monaco-vscode-api/vscode/vs/platform/commands/common/commands'
import { KeybindingsRegistry } from '@codingame/monaco-vscode-api/vscode/vs/platform/keybinding/common/keybindingsRegistry'
import { EditorExtensionsRegistry } from '@codingame/monaco-vscode-api/vscode/vs/editor/browser/editorExtensions'
import { Registry } from '@codingame/monaco-vscode-api/vscode/vs/platform/registry/common/platform'
import { Extensions as QuickAccessExtensions, type IQuickAccessRegistry } from '@codingame/monaco-vscode-api/vscode/vs/platform/quickinput/common/quickAccess'
import { CommandsQuickAccessProvider } from '@codingame/monaco-vscode-quickaccess-service-override/vscode/vs/workbench/contrib/quickaccess/browser/commandsQuickAccess'

/** Shown in the command palette and in menus (when the menu's own `when` clause also holds). */
export const PALETTE = new Set<string>([
  // Program, and the assignment around it (registered by session/session.ts in an attempt's workspace)
  'drafttrace.run', 'drafttrace.runTests', 'drafttrace.stop',
  'drafttrace.submit', 'drafttrace.instructions', 'drafttrace.pastes',
  // Edit
  'undo', 'redo',
  'editor.action.clipboardCutAction', 'editor.action.clipboardCopyAction', 'editor.action.clipboardPasteAction',
  'editor.action.selectAll',
  'actions.find', 'editor.action.startFindReplaceAction', 'editor.action.nextMatchFindAction', 'editor.action.previousMatchFindAction',
  'editor.action.commentLine', 'editor.action.addCommentLine', 'editor.action.removeCommentLine', 'editor.action.blockComment',
  'editor.action.indentLines', 'editor.action.outdentLines', 'editor.action.reindentlines',
  'editor.action.moveLinesUpAction', 'editor.action.moveLinesDownAction', 'editor.action.copyLinesUpAction', 'editor.action.copyLinesDownAction',
  'editor.action.deleteLines', 'editor.action.insertLineAfter', 'editor.action.insertLineBefore', 'editor.action.joinLines',
  'editor.action.trimTrailingWhitespace',
  'editor.action.formatDocument', 'editor.action.formatSelection', // listed only when a formatter exists (none ships in v1)
  'editor.action.triggerSuggest',
  // Selection and multi-cursor
  'editor.action.insertCursorAbove', 'editor.action.insertCursorBelow', 'editor.action.insertCursorAtEndOfEachLineSelected',
  'editor.action.addSelectionToNextFindMatch', 'editor.action.selectHighlights', 'editor.action.changeAll',
  'editor.action.smartSelect.expand', 'editor.action.smartSelect.shrink',
  'editor.action.jumpToBracket', 'editor.action.selectToBracket',
  // Folding
  'editor.fold', 'editor.unfold', 'editor.foldAll', 'editor.unfoldAll',
  // Files
  'workbench.action.files.save', 'workbench.action.files.saveAll', 'workbench.action.files.revert',
  'explorer.newFile', 'explorer.newFolder', 'workbench.files.action.createFileFromExplorer', 'workbench.files.action.createFolderFromExplorer',
  'renameFile', 'deleteFile', 'moveFileToTrash', 'explorer.download', 'explorer.openToSide',
  'workbench.files.action.collapseExplorerFolders', 'workbench.files.action.showActiveFileInExplorer',
  // Navigation
  'workbench.action.showCommands', 'workbench.action.quickOpen', 'workbench.action.gotoLine',
  'workbench.action.closeActiveEditor', 'workbench.action.closeOtherEditors', 'workbench.action.closeAllEditors',
  'workbench.action.reopenClosedEditor', 'workbench.action.nextEditor', 'workbench.action.previousEditor',
  'workbench.action.splitEditor', 'workbench.action.navigateBack', 'workbench.action.navigateForward',
  // Search across files (results are recorded edits; see the browser test)
  'workbench.action.findInFiles', 'workbench.action.replaceInFiles', 'workbench.view.search',
  'search.action.refreshSearchResults', 'search.action.collapseSearchResults', 'search.action.expandSearchResults', 'search.action.clearSearchResults',
  'search.action.cancel', 'search.action.replace', 'search.action.replaceAll', 'search.action.replaceAllInFile', 'search.action.remove',
  // View
  'workbench.view.explorer', 'workbench.action.toggleSidebarVisibility', 'workbench.action.togglePanel', 'workbench.action.toggleMaximizedPanel',
  'workbench.action.terminal.toggleTerminal', 'workbench.action.terminal.focus', 'workbench.action.terminal.clear',
  'workbench.action.terminal.copySelection', 'workbench.action.terminal.selectAll', 'workbench.action.terminal.paste',
  'editor.action.toggleWordWrap', 'editor.action.fontZoomIn', 'editor.action.fontZoomOut', 'editor.action.fontZoomReset',
  'workbench.action.selectTheme',
  // Accessibility
  'editor.action.accessibilityHelp', 'editor.action.accessibleView', 'editor.action.toggleTabFocusMode',
])

/**
 * Palette-type commands kept on their default keybinding but not listed anywhere:
 * keyboard plumbing (quick-input and list navigation, focus movement, terminal scrolling).
 */
export const KEYS_ONLY = new Set<string>([
  'workbench.action.quickOpenSelectNext', 'workbench.action.quickOpenSelectPrevious',
  'workbench.action.quickOpenNavigateNext', 'workbench.action.quickOpenNavigatePrevious',
  'workbench.action.quickOpenNavigateNextInFilePicker', 'workbench.action.quickOpenNavigatePreviousInFilePicker',
  'workbench.action.quickOpenNavigateNextInEditorPicker', 'workbench.action.quickOpenNavigatePreviousInEditorPicker',
  'workbench.action.focusSideBar', 'workbench.action.focusNextPart', 'workbench.action.focusPreviousPart',
  'workbench.action.focusFirstEditorGroup', 'workbench.action.focusLeftGroup', 'workbench.action.focusRightGroup',
  'workbench.action.focusAboveGroup', 'workbench.action.focusBelowGroup',
  'workbench.action.nextEditorInGroup', 'workbench.action.previousEditorInGroup', 'workbench.action.lastEditorInGroup',
  'workbench.action.navigateToLastEditLocation',
  'search.action.focusNextSearchResult', 'search.action.focusPreviousSearchResult',
  'workbench.action.terminal.scrollDown', 'workbench.action.terminal.scrollUp', 'workbench.action.terminal.scrollDownPage',
  'workbench.action.terminal.scrollUpPage', 'workbench.action.terminal.scrollToBottom', 'workbench.action.terminal.scrollToTop',
  'workbench.action.terminal.clearSelection', 'workbench.action.terminal.focusFind', 'workbench.action.terminal.hideFind',
  'workbench.action.terminal.findNext', 'workbench.action.terminal.findPrevious',
  'workbench.action.terminal.sendSequence', // default bindings send control sequences (e.g. Ctrl+Backspace) to the program
  'editor.action.nextSelectionMatchFindAction', 'editor.action.previousSelectionMatchFindAction',
  'editor.action.moveSelectionToNextFindMatch', 'editor.action.selectAllMatches',
  'editor.action.replaceAll', 'editor.action.replaceOne',
  'editor.toggleFold', 'editor.foldRecursively', 'editor.unfoldRecursively',
  'editor.action.triggerParameterHints', 'editor.action.showHover',
])

/** Submenus that may appear inside allowed menus. */
export const SUBMENUS = new Set<string>([])

/** Quick-access prefixes: files (''), commands ('>'), go to line (':'), and help ('?', lists the others). */
export const QUICK_ACCESS_PREFIXES = new Set(['', '>', ':', '?'])

/**
 * Commands that never run. Each is a route for text to reach the workspace or the
 * editor's behaviour without a recorded label, or a dead end in this product.
 */
export const DENIED = new Set<string>([
  // Text with no recorded origin
  'workbench.action.files.newUntitledFile', 'openEditors.newUntitledFile', 'workbench.action.files.saveAs',
  'workbench.files.action.compareNewUntitledTextFiles', 'workbench.files.action.compareWithClipboard',
  'filesExplorer.copy', 'filesExplorer.cut', 'filesExplorer.paste', '^filesExplorer.paste', 'explorer.upload',
  'workbench.action.files.openFile', 'workbench.action.files.openFileFolder', 'workbench.action.files.openFolder',
  'workbench.action.files.openFolderViaWorkspace', 'workbench.action.openWorkspace', 'workbench.action.openRecent',
  'workbench.action.addRootFolder', 'workbench.action.removeRootFolder', 'addRootFolder', 'removeRootFolder',
  'workbench.action.saveWorkspaceAs', 'workbench.action.duplicateWorkspaceInNewWindow', 'workbench.action.closeFolder',
  'workbench.action.files.showOpenedFileInNewWindow',
  'search.action.openNewEditor', 'search.action.openNewEditorToSide', 'search.action.openEditor', 'search.action.openInEditor',
  'search.action.openNewEditorFromView', 'search.action.searchWithAI',
  'workbench.action.editorDictation.start', 'workbench.action.editorDictation.stop',
  'workbench.action.terminal.startVoice', 'workbench.action.terminal.stopVoice',
  // Copies that write the clipboard without a copy event from the editor: capture cannot link a later
  // paste to them, so text that came from the workspace would be recorded as an external paste.
  'search.action.copyMatch', 'search.action.copyAll', 'search.action.copyPath', 'suggestWidgetCopy',
  'copyFilePath', 'copyRelativeFilePath', 'workbench.action.files.copyPathOfActiveFile',
  'workbench.action.files.copyRelativePathOfActiveFile', 'breadcrumbs.copyPath',
  // User snippets, keybindings, settings files and editors
  'workbench.action.openSnippets', 'workbench.action.populateFileFromSnippet',
  // Byte-level changes the replay cannot see (line endings, encodings)
  'workbench.action.editor.changeEOL', 'workbench.action.editor.changeEncoding',
  // The language picker's other entries open settings editors that do not exist here (dead ends);
  // .py/.js/.ts files get their language from the file name.
  'workbench.action.editor.changeLanguageMode', 'workbench.action.editor.configureLanguageBasedSettings',
  // Windows, reload (loses unsaved work), URLs, marketplace, chat
  'workbench.action.newWindow', 'workbench.action.newEmptyEditorWindow', 'workbench.action.reloadWindow',
  'workbench.action.copyEditorToNewWindow', 'workbench.action.copyEditorGroupToNewWindow', 'workbench.action.moveEditorToNewWindow',
  'workbench.action.moveEditorGroupToNewWindow', 'workbench.action.url.openUrl', 'workbench.action.manageTrustedDomain',
  'workbench.action.browseColorThemesInMarketplace', 'workbench.action.askVScode',
  // Terminals other than the program terminal (there is no shell), and feeding file text into it
  'workbench.action.terminal.new', 'workbench.action.terminal.newInActiveWorkspace', 'workbench.action.terminal.newWithCwd',
  'workbench.action.terminal.newWithProfile', 'workbench.action.terminal.newInNewWindow', 'workbench.action.terminal.split',
  'workbench.action.terminal.splitInActiveWorkspace', 'workbench.action.terminal.splitActiveTab', 'workbench.action.createTerminalEditor',
  'workbench.action.createTerminalEditorSide', 'workbench.action.createTerminalEditorSameGroup', 'workbench.action.terminal.moveToEditor',
  'workbench.action.terminal.moveIntoNewWindow', 'workbench.action.terminal.runActiveFile', 'workbench.action.terminal.runSelectedText',
  'workbench.action.terminal.writeDataToTerminal', 'workbench.action.terminal.relaunch', 'workbench.action.terminal.attachToSession',
  'workbench.action.terminal.openSettings', 'workbench.action.terminal.selectDefaultShell',
  // Developer tools that are editor actions (not in the Developer category registry)
  'editor.action.forceRetokenize', 'editor.action.inspectTMScopes', 'editor.action.debugEditorGpuRenderer',
  'editor.action.measureExtHostLatency', 'workbench.extensions.action.openInstalledWebExtensionsResource',
  'workbench.action.generateColorTheme', 'workbench.action.toggleScreencastMode', 'workbench.action.toggleKeybindingsLog',
  'workbench.action.inspectContextKeys', 'workbench.action.inspectKeyMappings', 'workbench.action.inspectKeyMappingsJSON',
])

/** Families of commands denied by pattern (settings/keybinding editors, extensions, chat, bisect, merge-editor dev tools). */
export const DENIED_PATTERNS: readonly RegExp[] = [
  /^workbench\.action\.open\w*(Settings|Keybindings)\w*$/,
  /^workbench\.action\.(openDefaultKeybindingsFile|openRawDefaultSettings|configureLanguageBasedSettings|openApplicationSettingsJson)$/,
  /^workbench\.extensions\./, /^extension\.bisect\./, /^merge\.dev\./,
  /(^|\.)(chat|inlineChat|copilot)(\.|$)/i,
]

/** Categories whose commands are denied wholesale. */
const DENIED_CATEGORIES = new Set(['Developer'])

/**
 * Commands with a default keybinding and no title, reviewed as internal editor/workbench
 * plumbing (they move the cursor, navigate lists and widgets, or apply edits capture
 * labels by command id). The test fails if a bound command matches none of these.
 */
export const INTERNAL_KEYBINDING_COMMANDS: readonly RegExp[] = [
  /^cursor\w*$/, /^(deleteLeft|deleteRight|deleteWordLeft|deleteWordRight|deleteWordPartLeft|deleteWordPartRight|deleteAllLeft|deleteAllRight)$/,
  /^(tab|outdent|lineBreakInsert|expandLineSelection|cancelSelection|removeSecondaryCursors|scroll(Line|Page)(Up|Down))$/,
  /^(acceptSelectedSuggestion|acceptAlternativeSelectedSuggestion|hideSuggestWidget|selectNextSuggestion|selectPrevSuggestion|selectNextPageSuggestion|selectPrevPageSuggestion|insertBestCompletion|insertNextSuggestion|insertPrevSuggestion|focusSuggestion|toggleSuggestionDetails|toggleSuggestionFocus|toggleExplainMode|suggestWidgetCopy)$/,
  /^(jumpToNextSnippetPlaceholder|jumpToPrevSnippetPlaceholder|leaveSnippet|insertSnippet)$/,
  /^(closeFindWidget|toggleFind\w+|togglePreserveCase|actions\.find\w*|editor\.action\.(startFindReplaceAction|nextMatchFindAction|previousMatchFindAction|replaceAll|replaceOne|selectAllMatches))$/,
  /^(closeParameterHints|showNextParameterHint|showPrevParameterHint|closeMarkersNavigation|closeReferenceSearch|leaveEditorMessage|editor\.cancelOperation)$/,
  /^editor\.action\.(\w+Hover|showContextMenu|setSelectionAnchor|selectFromAnchorToCursor|cancelSelectionAnchor|wordHighlight\.(next|prev))$/,
  /^editor\.action\.(accessib\w+|hideColorPicker)$/, /^(acceptRenameInput\w*|cancelRenameInput|focus(Next|Previous)RenameSuggestion|cancelLinkedEditingInput)$/,
  /^(hideCodeActionWidget|selectNextCodeAction|selectPrevCodeAction|acceptSelectedCodeAction|previewSelectedCodeAction|clearFilterCodeActionWidget|toggleSectionCodeAction|expandSectionCodeAction|collapseSectionCodeAction)$/,
  /^editor\.(hidePasteWidget|hideDropWidget|changePasteType|changeDropType)$/,
  /^list\.[\w.]+$/, /^quickInput\.\w+$/, /^widgetNavigation\.\w+$/, /^history\.show(Next|Previous)$/, /^breadcrumbs\.\w+$/,
  /^(first|last|next|previous)CompressedFolder$/, /^(explorer\.openAndPassFocus|filesExplorer\.openFilePreserveFocus|filesExplorer\.cancelCut)$/,
  /^search\.focus\.(next|previous)InputBox$/,
  /^search\.action\.(focusSearchFromResults|openResult|openResultToSide|remove|replace|replaceAll|replaceAllInFile|replaceAllInFolder|restrictSearchToFolder)$/, /^(toggleSearch\w+|closeReplaceInFilesWidget)$/, /^workbench\.action\.search\.toggleQueryDetails$/,
  /^workbench\.action\.(closeQuickOpen|quickInputBack|openEditorAtIndex\d|focus\w+EditorGroup|quickOpenNavigate\w+|quickOpenView|showHover)$/,
  /^workbench\.(statusBar|banner)\.\w+$/, /^workbench\.actions\.workbench\.panel\.output\.clearFilterText$/,
  /^workbench\.action\.terminal\.(\w*[sS]uggest\w*|focusAccessibleBuffer|hideSuggestWidgetAndNavigateHistory|killActiveTab|renameActiveTab)$/,
  /^(terminalSuggestToggleExplainMode|editor\.action\.inlineSuggest\.\w+|views\.moveView\w+|togglePeekWidgetFocus|goTo(Next|Previous)Reference|revealReference|openReferenceToSide)$/,
  /^(diffEditor\.exitCompareMove|editor\.closeCallHierarchy|editor\.closeTypeHierarchy|editor\.refocus\w+|editor\.gotoNextSymbolFromResult(\.cancel)?|refactorPreview\.\w+|remote\.tunnel\.\w+|comments\w+)$/,
  /^editor\.show(IncomingCalls|OutgoingCalls|Subtypes|Supertypes)$/, /^addCursorsAtSearchResults$/,
  /^editor\.action\.(webvieweditor\.\w+|goToFocusedStickyScrollLine|selectNextStickyScrollLine|selectPreviousStickyScrollLine|selectEditor)$/,
  /^(workbench\.action\.(closeGroup|exitZenMode|navigateModalEditor\w+)|saveAll|renameFile|deleteFile|moveFileToTrash|filesExplorer\.findInFolder|explorer\.openToSide)$/,
]

const originalGetCommand = CommandsRegistry.getCommand.bind(CommandsRegistry)
const originalGetMenuItems = MenuRegistry.getMenuItems.bind(MenuRegistry)

const deniedCache = new Map<string, boolean>()
export function isDenied(id: string): boolean {
  let denied = deniedCache.get(id)
  if (denied === undefined) {
    const category = MenuRegistry.getCommand(id)?.category
    const categoryName = typeof category === 'string' ? category : category?.original
    denied = DENIED.has(id) || DENIED_PATTERNS.some(p => p.test(id)) || (!!categoryName && DENIED_CATEGORIES.has(categoryName))
    // Categories can be registered after the first lookup; only cache positive answers and known ids.
    if (denied || originalGetCommand(id)) deniedCache.set(id, denied)
  }
  return denied
}

export function isCommandAllowedInMenus(id: string): boolean {
  return PALETTE.has(id) && !isDenied(id)
}

/** Default keybinding policy: see tier 2 above. `palette` = ids that are palette-type (titled). */
function isKeybindingAllowed(id: string, paletteType: (id: string) => boolean): boolean {
  if (isDenied(id)) return false
  if (PALETTE.has(id) || KEYS_ONLY.has(id)) return true
  return !paletteType(id)
}

/** Whether a command is registered at all, ignoring the denial (for the test's stale-entry report). */
export function commandExists(id: string): boolean {
  return !!originalGetCommand(id)
}

export function blockedCommandIds(): string[] {
  return [...DENIED]
}

let installed = false

/**
 * Ids that are palette-type, unfiltered: menu-based palette commands (explicit or implicit)
 * plus editor actions, which the palette lists from the active editor rather than from menus.
 */
function paletteTypeIds(): Set<string> {
  const ids = new Set<string>()
  for (const item of originalGetMenuItems(MenuId.CommandPalette)) if (isIMenuItem(item)) ids.add(item.command.id)
  for (const action of EditorExtensionsRegistry.getEditorActions()) ids.add(action.id)
  return ids
}

export function installCuration(): void {
  if (installed) return
  installed = true

  // Tier 3: denied commands do not exist for the command service.
  CommandsRegistry.getCommand = (id: string) => isDenied(id) ? undefined : originalGetCommand(id)

  // Tier 1: menus and the palette's menu-based commands.
  MenuRegistry.getMenuItems = (loc: MenuId) => originalGetMenuItems(loc).filter((item: IMenuItem | ISubmenuItem) => {
    // The application menu's top level (File, Edit, ...) is structure the menubar cannot boot
    // without; the menubar is hidden by default and every entry inside it is filtered.
    if (loc === MenuId.MenubarMainMenu) return isISubmenuItem(item)
    if (isIMenuItem(item)) return isCommandAllowedInMenus(item.command.id) && (!item.alt || isCommandAllowedInMenus(item.alt.id))
    if (isISubmenuItem(item)) return SUBMENUS.has(item.submenu.id)
    return false
  })

  // Tier 1: the palette also lists the active editor's own actions, which are not menu items.
  const proto = CommandsQuickAccessProvider.prototype as unknown as { getCommandPicks(token: unknown): Promise<Array<{ commandId: string; buttons?: unknown; trigger?: unknown }>> }
  const getCommandPicks = proto.getCommandPicks
  proto.getCommandPicks = async function (this: unknown, token: unknown) {
    const picks = await getCommandPicks.call(this, token)
    // Drop the per-row "Configure Keybinding" button: it opens the keybindings editor.
    return picks.filter(p => isCommandAllowedInMenus(p.commandId)).map(({ buttons: _b, trigger: _t, ...rest }) => rest)
  }

  // Tier 1: quick-access providers.
  const quickAccess = Registry.as<IQuickAccessRegistry>(QuickAccessExtensions.Quickaccess)
  const getProviders = quickAccess.getQuickAccessProviders.bind(quickAccess)
  const getProvider = quickAccess.getQuickAccessProvider.bind(quickAccess)
  quickAccess.getQuickAccessProviders = ctx => getProviders(ctx).filter(p => QUICK_ACCESS_PREFIXES.has(p.prefix))
  quickAccess.getQuickAccessProvider = (prefix, ctx) => {
    const provider = getProvider(prefix, ctx)
    return provider && QUICK_ACCESS_PREFIXES.has(provider.prefix) ? provider : getProvider('', ctx)
  }

  // Tier 2: default keybindings.
  const getDefaultKeybindings = KeybindingsRegistry.getDefaultKeybindings.bind(KeybindingsRegistry)
  let paletteIds: Set<string> | undefined
  MenuRegistry.onDidChangeMenu(() => { paletteIds = undefined })
  KeybindingsRegistry.getDefaultKeybindings = () => {
    paletteIds ??= paletteTypeIds()
    const ids = paletteIds
    return getDefaultKeybindings().filter(k => !k.command || isKeybindingAllowed(k.command, id => ids.has(id) || !!MenuRegistry.getCommand(id)))
  }
}

/** For the browser test: the unfiltered palette-type ids, so it can check the keybinding policy. */
export function paletteTypeCommandIds(): string[] {
  return [...paletteTypeIds()]
}

/**
 * Editor settings. LOCKED settings are applied as defaults and as user settings,
 * and written back whenever the user configuration changes (for example through
 * "Open User Settings (JSON)"). Workspace-level settings files are refused by the
 * workspace file system (see BLOCKED_WORKSPACE_PATHS), so the user layer is the
 * only place a student could override them.
 *
 * This raises the bar; it is not a security boundary. The page runs in the
 * student's browser and devtools can change anything. Every configuration change
 * is also reported by capture as a `config.change` event.
 */
import { IConfigurationService, getService } from '@codingame/monaco-vscode-api'
import { getUserConfiguration, updateUserConfiguration } from '@codingame/monaco-vscode-configuration-service-override'
import { parse } from '@codingame/monaco-vscode-api/vscode/vs/base/common/json'
import { THEME_IDS } from './themes.js'

export type ThemeKind = 'light' | 'dark'
export const THEMES: Record<ThemeKind, string> = THEME_IDS

/** Settings a student must not change: they keep capture meaningful and the product neutral. */
export const LOCKED_SETTINGS: Record<string, unknown> = {
  'chat.disableAIFeatures': true,
  'editor.inlineSuggest.enabled': false,
  'editor.pasteAs.enabled': true,
  // Dropping into the editor would insert text or paths; external drops are refused (dropGuard.ts)
  // and a file dragged from the explorer then just opens.
  'editor.dropIntoEditor.enabled': false,
  'telemetry.telemetryLevel': 'off',
  'workbench.enableExperiments': false,
  'extensions.autoCheckUpdates': false,
  'extensions.autoUpdate': false,
  'security.workspace.trust.enabled': false,
  // Files stay LF (seeds are LF-normalised by the server); the EOL switch is removed.
  'files.eol': '\n',
  // Bytes stay UTF-8 so saved bytes equal the replayed text.
  'files.encoding': 'utf8',
  'files.autoGuessEncoding': false,
  'files.trimTrailingWhitespace': false,
  'files.insertFinalNewline': false,
  'files.trimFinalNewlines': false,
  // Tokenize on the page, not in the TextMate worker. The worker path has a race: an edit that
  // reaches a just-created document before the worker's first result makes the page apply a
  // missing tokenizer state ("Cannot set null/undefined state", a BugIndicatingError thrown from
  // textMateWorkerTokenizerController.setTokensAndStates). Measured: 6 errors in 30 new files
  // typed into immediately with the worker, 0 in 40 without. Student files are small, so
  // page-side tokenization (which also runs in idle time) costs nothing noticeable.
  'editor.experimental.asyncTokenization': false,
}

/** Defaults a student may change. Chosen for a first-time student in an intro course. */
export const DEFAULT_SETTINGS: Record<string, unknown> = {
  // Layout: the host page owns the top bar (assignment, Run, Submit, save status), so the
  // workbench draws no title bar, menu bar, command center or layout controls of its own.
  // (An activity bar at the top would bring the title bar back; it stays on the left.)
  'window.menuBarVisibility': 'hidden',
  'window.commandCenter': false,
  'workbench.layoutControl.enabled': false,
  'workbench.navigationControl.enabled': false,
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
  'workbench.startupEditor': 'none',
  'workbench.tips.enabled': false,
  'workbench.editor.empty.hint': 'hidden',
  'workbench.tree.indent': 14,
  'workbench.tree.renderIndentGuides': 'onHover',
  'explorer.compactFolders': false,
  'explorer.openEditors.visible': 0,
  'explorer.confirmDragAndDrop': false,
  'breadcrumbs.enabled': false,
  'window.autoDetectHighContrast': false,
  'workbench.preferredLightColorTheme': THEME_IDS.light,
  'workbench.preferredDarkColorTheme': THEME_IDS.dark,
  // Saving
  'files.autoSave': 'afterDelay',
  'files.autoSaveDelay': 1000,
  // Editor
  'editor.fontSize': 14,
  'editor.lineHeight': 22,
  'editor.fontFamily': "ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
  'editor.padding.top': 12,
  'editor.minimap.enabled': false,
  'editor.renderLineHighlight': 'line',
  'editor.overviewRulerBorder': false,
  'editor.hideCursorInOverviewRuler': true,
  'editor.scrollbar.verticalScrollbarSize': 10,
  'editor.scrollbar.horizontalScrollbarSize': 10,
  'editor.cursorBlinking': 'smooth',
  'editor.lightbulb.enabled': 'off',
  'editor.stickyScroll.enabled': false,
  'editor.guides.bracketPairs': false,
  'editor.wordBasedSuggestions': 'currentDocument',
  // Enter always inserts a line break; Tab accepts a suggestion. With Enter accepting, a student
  // ending a line on a word that matches a suggestion got the suggestion instead of a newline
  // (seen in the browser test's plain student session), and their typing was recorded as completion.
  'editor.acceptSuggestionOnEnter': 'off',
  'terminal.integrated.fontSize': 13,
  'terminal.integrated.lineHeight': 1.3,
}

/** Languages whose scoped settings are checked for locked keys. */
const LANGUAGES = ['python', 'javascript', 'typescript', 'plaintext']

/** Workspace paths the file system refuses, so workspace-scoped settings, tasks and launch configs cannot be created. */
export const BLOCKED_WORKSPACE_PATHS = /^\.vscode(\/|$)/

/** Defaults registered with the workbench itself (beneath user settings). */
export function configurationDefaults(theme: ThemeKind): Record<string, unknown> {
  return { ...DEFAULT_SETTINGS, 'workbench.colorTheme': THEMES[theme], ...LOCKED_SETTINGS }
}

export function initialUserSettings(theme: ThemeKind): string {
  return JSON.stringify({ ...DEFAULT_SETTINGS, 'workbench.colorTheme': THEMES[theme], ...LOCKED_SETTINGS }, null, 2)
}

async function readUserSettings(): Promise<Record<string, unknown>> {
  const parsed: unknown = parse(await getUserConfiguration())
  return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
}

/** Re-applies LOCKED_SETTINGS whenever the user configuration drifts from them. */
export async function enforceLockedSettings(): Promise<{ dispose(): void }> {
  const config = await getService(IConfigurationService)
  let restoring = false
  const check = async () => {
    if (restoring) return
    // Language-scoped overrides ("[python]": { ... }) count as drift too.
    const drifted = Object.entries(LOCKED_SETTINGS).filter(([key, value]) =>
      [undefined, ...LANGUAGES].some(language => JSON.stringify(config.getValue(key, language ? { overrideIdentifier: language } : {})) !== JSON.stringify(value)))
    if (!drifted.length) return
    restoring = true
    try {
      const current = await readUserSettings()
      // Any language-scoped block ("[python]", "[python][javascript]", ...) loses the locked keys.
      for (const [blockKey, scoped] of Object.entries(current)) {
        if (/^\[.+\]$/.test(blockKey) && scoped && typeof scoped === 'object') for (const key of Object.keys(LOCKED_SETTINGS)) delete (scoped as Record<string, unknown>)[key]
      }
      await updateUserConfiguration(JSON.stringify({ ...current, ...LOCKED_SETTINGS }, null, 2))
    } finally {
      restoring = false
    }
  }
  // React to the effective configuration, not the settings file: the file-change callback
  // fires before the configuration service has re-read the file.
  const sub = config.onDidChangeConfiguration(e => {
    if (Object.keys(LOCKED_SETTINGS).some(key => e.affectsConfiguration(key) || LANGUAGES.some(l => e.affectsConfiguration(key, { overrideIdentifier: l })))) void check()
  })
  await check()
  return sub
}

export async function setTheme(theme: ThemeKind): Promise<void> {
  document.documentElement.dataset.ideTheme = theme
  await updateUserConfiguration(JSON.stringify({ ...(await readUserSettings()), 'workbench.colorTheme': THEMES[theme] }, null, 2))
}

/**
 * Boots the workbench into a container element. Knows nothing about capture.
 *
 * `initialize()` can run only once per page and cannot be torn down, so this
 * page is a standalone, full-page entry: to switch workspace, navigate.
 */
import { initialize, getService, ICommandService, IEditorService } from '@codingame/monaco-vscode-api'
import getConfigurationServiceOverride, { initUserConfiguration } from '@codingame/monaco-vscode-configuration-service-override'
import getDialogsServiceOverride from '@codingame/monaco-vscode-dialogs-service-override'
import getExplorerServiceOverride from '@codingame/monaco-vscode-explorer-service-override'
import getExtensionsServiceOverride from '@codingame/monaco-vscode-extensions-service-override'
import getFilesServiceOverride, { registerFileSystemOverlay } from '@codingame/monaco-vscode-files-service-override'
import getKeybindingsServiceOverride from '@codingame/monaco-vscode-keybindings-service-override'
import getLanguagesServiceOverride from '@codingame/monaco-vscode-languages-service-override'
import getModelServiceOverride from '@codingame/monaco-vscode-model-service-override'
import getOutputServiceOverride from '@codingame/monaco-vscode-output-service-override'
import getQuickAccessServiceOverride from '@codingame/monaco-vscode-quickaccess-service-override'
import getSearchServiceOverride from '@codingame/monaco-vscode-search-service-override'
import getSnippetsServiceOverride from '@codingame/monaco-vscode-snippets-service-override'
import getTerminalServiceOverride from '@codingame/monaco-vscode-terminal-service-override'
import getTextmateServiceOverride from '@codingame/monaco-vscode-textmate-service-override'
import getThemeServiceOverride from '@codingame/monaco-vscode-theme-service-override'
import getWorkbenchServiceOverride from '@codingame/monaco-vscode-workbench-service-override'
import { URI } from '@codingame/monaco-vscode-api/vscode/vs/base/common/uri'
import 'vscode/localExtensionHost'

// Curated built-in extensions: grammars, language configuration, snippets, themes, file icons.
import '@codingame/monaco-vscode-python-default-extension'
import '@codingame/monaco-vscode-javascript-default-extension'
import '@codingame/monaco-vscode-typescript-basics-default-extension'
import '@codingame/monaco-vscode-theme-seti-default-extension'

import { installCuration } from './curation.js'
import { installDropGuard, installExplorerEnterGuard } from './dropGuard.js'
import { registerUserDataProvider } from './userData.js'
import { refuseUntitledEditors } from './untitledGuard.js'
import { installWorkers } from './workers.js'
import { BLOCKED_WORKSPACE_PATHS, configurationDefaults, enforceLockedSettings, initialUserSettings, type ThemeKind } from './settings.js'
import { registerThemes } from './themes.js'
import { applyStudentLayout, contributeGearMenu } from './chrome.js'
import { WorkspaceFileSystem } from './workspaceFs.js'

export const PRODUCT_NAME = 'DraftTrace Code'

export interface WorkbenchOptions {
  container: HTMLElement
  /** Workspace-relative path -> UTF-8 text. */
  files: Record<string, string>
  /** File to open after boot. */
  open?: string
  theme?: ThemeKind
  /** Absolute path of the workspace folder. Default `/workspace`. */
  root?: string
}

export interface Workbench {
  fs: WorkspaceFileSystem
  root: string
  /** Opens a workspace file in the editor. */
  open(path: string): Promise<void>
}

/** Creates the workspace file system. Mount it before `bootWorkbench` so capture can subscribe first. */
export function createWorkspace(files: Record<string, string>, root = '/workspace'): WorkspaceFileSystem {
  const fs = new WorkspaceFileSystem(root, BLOCKED_WORKSPACE_PATHS)
  fs.seed(files)
  registerFileSystemOverlay(1, fs)
  return fs
}

export async function bootWorkbench(fs: WorkspaceFileSystem, options: Omit<WorkbenchOptions, 'files'>): Promise<Workbench> {
  installWorkers()
  registerThemes()
  installCuration()
  contributeGearMenu()
  installDropGuard()
  installExplorerEnterGuard()
  registerUserDataProvider()
  await initUserConfiguration(initialUserSettings(options.theme ?? 'light'))

  await initialize({
    ...getConfigurationServiceOverride(),
    ...getKeybindingsServiceOverride(),
    ...getModelServiceOverride(),
    ...getFilesServiceOverride(),
    ...getExtensionsServiceOverride({ enableWorkerExtensionHost: false }),
    ...getTextmateServiceOverride(),
    ...getThemeServiceOverride(),
    ...getLanguagesServiceOverride(),
    ...getSnippetsServiceOverride(),
    ...getTerminalServiceOverride(),
    ...getDialogsServiceOverride(),
    ...getExplorerServiceOverride(),
    ...getSearchServiceOverride(),
    ...getOutputServiceOverride(),
    ...getQuickAccessServiceOverride({ isKeybindingConfigurationVisible: () => false, shouldUseGlobalPicker: () => true }),
    ...getWorkbenchServiceOverride(),
  }, options.container, {
    workspaceProvider: { trusted: true, workspace: { folderUri: URI.file(fs.root) }, open: async () => false },
    configurationDefaults: configurationDefaults(options.theme ?? 'light'),
    productConfiguration: {
      nameShort: PRODUCT_NAME,
      nameLong: PRODUCT_NAME,
      applicationName: 'drafttrace-code',
      dataFolderName: '.drafttrace-code',
      // No extensionsGallery: no marketplace, students get the built-in set only.
    },
    windowIndicator: { label: PRODUCT_NAME, tooltip: '', command: '' },
  }, { userHome: URI.file('/') })

  await refuseUntitledEditors()
  await applyStudentLayout()
  await enforceLockedSettings()
  await (await getService(ICommandService)).executeCommand('workbench.view.explorer')

  const editors = await getService(IEditorService)
  const open = async (path: string) => { await editors.openEditor({ resource: fs.uri(path), options: { pinned: true } }) }
  if (options.open) await open(options.open)
  return { fs, root: fs.root, open }
}

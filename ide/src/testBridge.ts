/**
 * Test-only bridge: `window.drafttraceIde`. Compiled ONLY into the test build
 * (`vite build --mode test`, output `dist-test/`). main.ts imports this module behind
 * `import.meta.env.MODE === 'test'`, which Vite replaces with a constant, so the
 * production bundle contains neither the bridge nor the debug hooks. The browser test
 * checks that the production build has no `drafttraceIde` global.
 */
import { replay } from './capture/replay.js'
import { copySourceOf } from './capture/capture.js'
import { EditorOption } from '@codingame/monaco-vscode-api/vscode/vs/editor/common/config/editorOptions'
import type { CaptureEvent } from './capture/types.js'
import type { RuntimeHandle } from './workbench/runtime.js'
import { setTheme } from './workbench/settings.js'
import type { Workbench } from './workbench/setup.js'
import { getService, ICodeEditorService, ICommandService, IConfigurationService, IFileService } from '@codingame/monaco-vscode-api'
import { URI } from '@codingame/monaco-vscode-api/vscode/vs/base/common/uri'
import { VSBuffer } from '@codingame/monaco-vscode-api/vscode/vs/base/common/buffer'
import { ExtensionHostKind, registerExtension } from '@codingame/monaco-vscode-api/extensions'
import { getUserConfiguration, updateUserConfiguration } from '@codingame/monaco-vscode-configuration-service-override'
import { updateUserKeybindings } from '@codingame/monaco-vscode-keybindings-service-override'
import { parse } from '@codingame/monaco-vscode-api/vscode/vs/base/common/json'
import { MenuId, MenuRegistry, isIMenuItem, isISubmenuItem } from '@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions'
import { CommandsRegistry } from '@codingame/monaco-vscode-api/vscode/vs/platform/commands/common/commands'
import { KeybindingsRegistry } from '@codingame/monaco-vscode-api/vscode/vs/platform/keybinding/common/keybindingsRegistry'
import { Registry } from '@codingame/monaco-vscode-api/vscode/vs/platform/registry/common/platform'
import { Extensions as QuickAccessExtensions } from '@codingame/monaco-vscode-api/vscode/vs/platform/quickinput/common/quickAccess'
import { Extensions as ConfigurationExtensions } from '@codingame/monaco-vscode-api/vscode/vs/platform/configuration/common/configurationRegistry'
import { dropGuardStats } from './workbench/dropGuard.js'
import { blockedCommandIds, commandExists, INTERNAL_KEYBINDING_COMMANDS, isCommandAllowedInMenus, isDenied, KEYS_ONLY, PALETTE, paletteTypeCommandIds, SUBMENUS } from './workbench/curation.js'

export interface TestBridgeOptions {
  seed: Record<string, string>
  events: CaptureEvent[]
  bootMs: number
  workbench: Workbench
  runtime: RuntimeHandle
  runRequests: Array<{ path?: string }>
  terminalInput: string[]
  debugHooks: boolean
}

export async function installTestBridge(o: TestBridgeOptions): Promise<void> {
  const commands = await getService(ICommandService)
  const fs = o.workbench.fs
  ;(window as unknown as { drafttraceIde: unknown }).drafttraceIde = {
    ready: true,
    bootMs: o.bootMs,
    events: o.events,
    seed: o.seed,
    readFiles: () => fs.readAll(),
    /** Saved bytes as base64, for byte-exact comparison outside the page. */
    readFilesBase64: () => Object.fromEntries(Object.entries(fs.readAllBytes()).map(([p, b]) => [p, btoa(Array.from(b, c => String.fromCharCode(c)).join(''))])),
    replay: () => replay(o.seed, o.events),
    open: (path: string) => o.workbench.open(path),
    saveAll: () => commands.executeCommand('workbench.action.files.saveAll'),
    runCommand: (id: string, ...args: unknown[]) => commands.executeCommand(id, ...args),
    setTheme,
    dropGuard: dropGuardStats,
    /** Vite's PROD flag in this build: the test build must be a production build plus the bridge. */
    envProd: import.meta.env.PROD,
    run: { requests: o.runRequests, terminalInput: o.terminalInput, output: o.runtime.output, terminal: o.runtime.terminal() },
    debug: o.debugHooks ? await debugHooks() : undefined,
  }
}

/** What a page script with access to the editor object could do. Test-only. */
async function debugHooks() {
  const editors = await getService(ICodeEditorService)
  const configuration = await getService(IConfigurationService)
  // No built-in formatter exists for the v1 languages. This stand-in shows how any
  // formatter's edits are labelled: it puts spaces around '=' in Python files.
  const { getApi } = registerExtension({ name: 'test-formatter', publisher: 'drafttrace', version: '0.0.1', engines: { vscode: '*' } }, ExtensionHostKind.LocalProcess, { system: true })
  const vscode = await getApi()
  vscode.languages.registerDocumentFormattingEditProvider('python', {
    provideDocumentFormattingEdits(document) {
      const edits = []
      for (let line = 0; line < document.lineCount; line++) {
        const text = document.lineAt(line).text
        const formatted = text.replace(/\s*(?<![=!<>])=(?!=)\s*/g, ' = ')
        if (formatted !== text) edits.push(vscode.TextEdit.replace(document.lineAt(line).range, formatted))
      }
      return edits
    },
  })
  const active = () => {
    const editor = editors.getFocusedCodeEditor() ?? editors.getActiveCodeEditor()
    const model = editor?.getModel()
    if (!editor || !model) throw new Error('no active editor')
    return { editor, model }
  }
  return {
    executeEdits(text: string, source = 'page-script') {
      const { editor } = active()
      const sel = editor.getSelection()!
      editor.executeEdits(source, [{ range: sel, text }])
    },
    applyEdits(text: string) {
      const { editor, model } = active()
      model.applyEdits([{ range: editor.getSelection()!, text }])
    },
    pushEditOperations(text: string) {
      const { editor, model } = active()
      model.pushEditOperations([], [{ range: editor.getSelection()!, text }], () => null)
    },
    setValue(text: string) { active().model.setValue(text) },
    setEol(eol: 'LF' | 'CRLF') { active().model.pushEOL(eol === 'CRLF' ? 1 : 0) },
    trigger(handlerId: string, payload?: unknown) { active().editor.trigger('page-script', handlerId, payload) },
    value() { return active().model.getValue() },
    /** Selections of the active editor as [startOffset, endOffset] pairs, in the editor's order. */
    selectionOffsets() {
      const { editor, model } = active()
      return (editor.getSelections() ?? []).map(s => [model.getOffsetAt(s.getStartPosition()), model.getOffsetAt(s.getEndPosition())])
    },
    getSetting(key: string, language?: string) { return configuration.getValue(key, language ? { overrideIdentifier: language } : {}) },
    /**
     * Cross-checks capture's rebuild of copied text against the editor's own code for both line-break
     * modes (forceCRLF is what the editor does on Windows), for the active editor's selections.
     */
    copyMirror() {
      const { editor, model } = active()
      const selections = editor.getSelections() ?? []
      const viewModel = (editor as unknown as { _getViewModel(): { getPlainTextToCopy(r: unknown[], e: boolean, crlf: boolean): { sourceText: string | string[] } } })._getViewModel()
      const emptySelectionClipboard = editor.getOption(EditorOption.emptySelectionClipboard)
      return [false, true].map(crlf => {
        const { sourceText } = viewModel.getPlainTextToCopy(selections, emptySelectionClipboard, crlf)
        const editorText = Array.isArray(sourceText) ? sourceText.join(model.getEOL()) : sourceText
        const mirror = copySourceOf(model, selections, emptySelectionClipboard, crlf)
        return { crlf, editorText, captureText: mirror?.text ?? null, flag: mirror?.crlf ?? null }
      })
    },
    /** Tries to write a file outside the workspace folder, as "Save As" to another folder would. */
    async writeOutsideWorkspace(path: string) {
      const files = await getService(IFileService)
      return files.writeFile(URI.file(path), VSBuffer.fromString('outside')).then(() => 'written', (e: Error) => `refused: ${e.message}`)
    },
    /** Tries to write any URI through the file service (e.g. user-data snippets). */
    async writeUri(uri: string, text: string) {
      const files = await getService(IFileService)
      return files.writeFile(URI.parse(uri), VSBuffer.fromString(text)).then(() => 'written', (e: Error) => `refused: ${e.message}`)
    },
    /** Tries to rename (move) a file or folder through the file service, as the explorer does. */
    async renameUri(from: string, to: string) {
      const files = await getService(IFileService)
      return files.move(URI.parse(from), URI.parse(to)).then(() => 'renamed', (e: Error) => `refused: ${e.message}`)
    },
    /** Simulates a student editing their user settings JSON. */
    async setUserSetting(key: string, value: unknown) {
      const current = parse(await getUserConfiguration()) as Record<string, unknown>
      await updateUserConfiguration(JSON.stringify({ ...current, [key]: value }, null, 2))
    },
    /** Simulates a student writing keybindings.json directly. */
    async setUserKeybindings(json: string) {
      return updateUserKeybindings(json).then(() => 'written', (e: Error) => `refused: ${e.message}`)
    },
    /** Surface inventory, for the curation checks. */
    inventory() {
      const menus: Record<string, string[]> = {}
      /** Menu entries outside the allowlist (must be empty). */
      const menuViolations: string[] = []
      for (const key of Object.keys(MenuId) as Array<keyof typeof MenuId>) {
        const id = MenuId[key]
        if (!(id instanceof MenuId)) continue
        const items = MenuRegistry.getMenuItems(id)
        const ids = items.map(i => isIMenuItem(i) ? i.command.id : isISubmenuItem(i) ? `submenu:${i.submenu.id}` : '?')
        if (ids.length) menus[id.id] = ids
        for (const item of ids) {
          const ok = item.startsWith('submenu:') ? id === MenuId.MenubarMainMenu || SUBMENUS.has(item.slice(8)) : isCommandAllowedInMenus(item)
          if (!ok) menuViolations.push(`${id.id}: ${item}`)
        }
      }
      const titled = MenuRegistry.getCommands()
      const bound = [...new Set(KeybindingsRegistry.getDefaultKeybindings().map(k => k.command).filter((c): c is string => !!c))]
      const paletteType = new Set(paletteTypeCommandIds())
      return {
        /** Bound palette-type commands that are neither visible nor reviewed keyboard-only (must be empty). */
        boundPaletteNotAllowed: bound.filter(id => (paletteType.has(id) || titled.has(id)) && !PALETTE.has(id) && !KEYS_ONLY.has(id)),
        /** Bound internal commands that match no reviewed family (must be empty). */
        boundUnreviewed: bound.filter(id => !paletteType.has(id) && !titled.has(id) && !PALETTE.has(id) && !KEYS_ONLY.has(id) && !INTERNAL_KEYBINDING_COMMANDS.some(p => p.test(id))),
        boundDenied: bound.filter(id => isDenied(id)),
        /** Allowlisted ids that do not exist in this build (stale allowlist entries). */
        allowlistedMissing: [...PALETTE, ...KEYS_ONLY].filter(id => !CommandsRegistry.getCommand(id)),
        deniedButMissing: blockedCommandIds().filter(id => !commandExists(id)),
        menus,
        menuViolations,
        palette: [...PALETTE],
        /** Commands with a default keybinding (after curation's filter), split by whether they have a title (palette-type). */
        keybindingCommands: [...new Set(KeybindingsRegistry.getDefaultKeybindings().map(k => k.command).filter((c): c is string => !!c))],
        titledCommands: Object.fromEntries([...titled].map(([id, c]) => [id, typeof c.title === 'string' ? c.title : c.title.value])),
        commands: [...CommandsRegistry.getCommands().keys()],
        blocked: blockedCommandIds(),
        menuAllowed: Object.fromEntries([...titled.keys()].map(id => [id, isCommandAllowedInMenus(id)])),
        quickAccessPrefixes: Registry.as<{ getQuickAccessProviders(c: unknown): Array<{ prefix: string }> }>(QuickAccessExtensions.Quickaccess)
          .getQuickAccessProviders({ contextMatchesRules: () => true }).map(p => p.prefix),
        configKeys: Object.keys(Registry.as<{ getConfigurationProperties(): Record<string, unknown> }>(ConfigurationExtensions.Configuration).getConfigurationProperties()),
      }
    },
  }
}

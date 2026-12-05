/**
 * Untitled ("scratch") editors cannot be opened. Their text has no file, so whatever is
 * copied out of one would reach a workspace file as a paste from an untracked source, and
 * saving one would create a file whose content no recorded edit produced. The commands
 * that create them are denied (curation.ts), but the workbench also opens one directly
 * when the empty tab bar or an empty editor group is double-clicked, so the editor service
 * itself refuses them. Capture still tracks `untitled:` documents, should one ever appear.
 */
import { getService, IEditorService } from '@codingame/monaco-vscode-api'
import { isResourceDiffEditorInput, isResourceMergeEditorInput, isResourceMultiDiffEditorInput, isResourceSideBySideEditorInput, isUntitledResourceEditorInput } from '@codingame/monaco-vscode-api/vscode/vs/workbench/common/editor'
import { Schemas } from '@codingame/monaco-vscode-api/vscode/vs/base/common/network'

function isUntitled(editor: unknown): boolean {
  if (!editor || typeof editor !== 'object') return false
  const resource = (editor as { resource?: { scheme?: string } }).resource
  if (resource?.scheme === Schemas.untitled) return true
  if ('typeId' in editor) {
    // A typed diff or side-by-side input: check its sides.
    const sides = editor as { original?: unknown; modified?: unknown; primary?: unknown; secondary?: unknown }
    return [sides.original, sides.modified, sides.primary, sides.secondary].some(side => side !== undefined && side !== editor && isUntitled(side))
  }
  // Diff, side-by-side, multi-diff and merge inputs have no top-level resource either (the search
  // view's replace preview is a diff); they are not "new untitled editor". Their sides are checked.
  const input = editor as never
  if (isResourceDiffEditorInput(input)) { const d = editor as { original: unknown; modified: unknown }; return isUntitled(d.original) || isUntitled(d.modified) }
  if (isResourceSideBySideEditorInput(input)) { const d = editor as { primary: unknown; secondary: unknown }; return isUntitled(d.primary) || isUntitled(d.secondary) }
  if (isResourceMultiDiffEditorInput(input) || isResourceMergeEditorInput(input)) return false
  // Untyped input with no resource at all means "new untitled editor".
  return isUntitledResourceEditorInput(input)
}

export async function refuseUntitledEditors(): Promise<void> {
  const editors = await getService(IEditorService)
  const service = editors as unknown as {
    openEditor(editor: unknown, ...rest: unknown[]): Promise<unknown>
    openEditors(editors: unknown[], ...rest: unknown[]): Promise<unknown[]>
  }
  const openEditor = service.openEditor.bind(service)
  const openEditors = service.openEditors.bind(service)
  service.openEditor = async (editor, ...rest) => isUntitled(editor) ? undefined : openEditor(editor, ...rest)
  service.openEditors = async (list, ...rest) => {
    const allowed = list.filter(e => !isUntitled((e as { editor?: unknown }).editor ?? e))
    return allowed.length ? openEditors(allowed, ...rest) : []
  }
}

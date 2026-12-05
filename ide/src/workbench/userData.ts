/**
 * The workbench's user-data file system (`vscode-userdata:`), with the files that would
 * let a student change what keys and completions insert refused:
 *
 *  - `keybindings.json`: a user keybinding can bind a key to `type` or `insertSnippet`
 *    with arbitrary text; the result is labelled like typing or a snippet.
 *  - `snippets/`: user snippets are offered as completions and labelled `suggest`.
 *
 * Built-in language snippets still work (they ship with the editor and are labelled
 * with their extension id). `settings.json` stays writable: theme and font size live
 * there, settings.ts re-applies the locked keys, and capture records every change.
 *
 * Must be registered before `initialize()` (it replaces the library's default provider).
 */
import { FileSystemProviderErrorCode, registerCustomProvider } from '@codingame/monaco-vscode-files-service-override'
import { createFileSystemProviderError, type IFileOpenOptions, type IFileOverwriteOptions, type IFileWriteOptions } from '@codingame/monaco-vscode-api/vscode/vs/platform/files/common/files'
import { InMemoryFileSystemProvider } from '@codingame/monaco-vscode-api/vscode/vs/platform/files/common/inMemoryFilesystemProvider'
import { Schemas } from '@codingame/monaco-vscode-api/vscode/vs/base/common/network'
import { URI } from '@codingame/monaco-vscode-api/vscode/vs/base/common/uri'

/** User-data files that may not be created or written (empty folders are harmless and the snippets service creates one). */
export const REFUSED_USER_DATA = /(^|\/)(keybindings\.json$|snippets\/)/i

function refuse(resource: URI): never {
  // Not FileNotFound/NoPermissions: callers treat those as "absent" and may fall back.
  throw createFileSystemProviderError(`${resource.path.split('/').pop()} cannot be changed in this workspace`, FileSystemProviderErrorCode.Unknown)
}

class GuardedUserDataProvider extends InMemoryFileSystemProvider {
  override async writeFile(resource: URI, content: Uint8Array, opts: IFileWriteOptions): Promise<void> {
    if (REFUSED_USER_DATA.test(resource.path)) refuse(resource)
    return super.writeFile(resource, content, opts)
  }
  override async open(resource: URI, opts: IFileOpenOptions): Promise<number> {
    if ('create' in opts && opts.create && REFUSED_USER_DATA.test(resource.path)) refuse(resource)
    return super.open(resource, opts)
  }
  override async rename(from: URI, to: URI, opts: IFileOverwriteOptions): Promise<void> {
    if (REFUSED_USER_DATA.test(to.path)) refuse(to)
    return super.rename(from, to, opts)
  }
}

let registered = false

export function registerUserDataProvider(): void {
  if (registered) return
  registered = true
  const provider = new GuardedUserDataProvider()
  void provider.mkdir(URI.from({ scheme: Schemas.vscodeUserData, path: '/User/' }))
  registerCustomProvider(Schemas.vscodeUserData, provider)
}

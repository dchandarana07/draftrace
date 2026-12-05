/**
 * The student's files. An in-memory file system provider that we own, mounted
 * as the top-priority overlay for `file://`. Every read, write, create, rename
 * and delete the workbench performs on the workspace goes through this class, so
 * the capture layer can observe them and the host page can seed and read files.
 */
import {
  FileChangeType,
  FileSystemProviderCapabilities,
  FileSystemProviderErrorCode,
  FileType,
  type IFileChange,
  type IFileDeleteOptions,
  type IFileOverwriteOptions,
  type IFileSystemProviderWithFileReadWriteCapability,
  type IFileWriteOptions,
  type IStat,
} from '@codingame/monaco-vscode-files-service-override'
import { createFileSystemProviderError } from '@codingame/monaco-vscode-api/vscode/vs/platform/files/common/files'
import { Emitter, type Event } from '@codingame/monaco-vscode-api/vscode/vs/base/common/event'
import type { IDisposable } from '@codingame/monaco-vscode-api/vscode/vs/base/common/lifecycle'
import { URI } from '@codingame/monaco-vscode-api/vscode/vs/base/common/uri'
import { LIMITS, validPath } from '../../../src/lib/code/protocol'
import { showNotice } from './notice.js'

/** A file system operation, reported after it succeeded. Paths are workspace-relative. */
export type FsOperation =
  | { op: 'write'; path: string; created: boolean; content: Uint8Array }
  | { op: 'mkdir'; path: string }
  | { op: 'delete'; path: string; isDirectory: boolean; removedFiles: string[] }
  | { op: 'rename'; from: string; to: string; isDirectory: boolean; movedFiles: Array<[string, string]> }

interface FileEntry { content: Uint8Array; ctime: number; mtime: number }

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function sameBytes(a: Uint8Array | undefined, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false
  return true
}

function dirname(path: string): string {
  const i = path.lastIndexOf('/')
  return i <= 0 ? '/' : path.slice(0, i)
}

export class WorkspaceFileSystem implements IFileSystemProviderWithFileReadWriteCapability {
  readonly capabilities = FileSystemProviderCapabilities.FileReadWrite | FileSystemProviderCapabilities.PathCaseSensitive
  readonly onDidChangeCapabilities: Event<void> = new Emitter<void>().event

  private readonly files = new Map<string, FileEntry>()
  /** Bytes that were at a path before it was deleted or renamed away (absolute path -> bytes). */
  private readonly former = new Map<string, Uint8Array>()
  private readonly dirs = new Map<string, number>()
  private readonly changeEmitter = new Emitter<readonly IFileChange[]>()
  readonly onDidChangeFile = this.changeEmitter.event
  private readonly opEmitter = new Emitter<FsOperation>()
  /** Fires after every successful mutation, synchronously, in the order they happened. */
  readonly onDidOperate = this.opEmitter.event
  private createValidator: ((path: string, text: string) => boolean) | undefined

  /** Lets the capture layer allow a new non-empty file whose text a recorded document already holds. */
  setCreateValidator(validator: (path: string, text: string) => boolean): IDisposable {
    this.createValidator = validator
    return { dispose: () => { if (this.createValidator === validator) this.createValidator = undefined } }
  }

  /**
   * @param root absolute path of the workspace folder, e.g. `/workspace`
   * @param blocked workspace-relative paths that may not be created (writes, mkdir, rename targets)
   */
  constructor(readonly root: string, private readonly blocked?: RegExp) {
    const now = Date.now()
    for (let d = root; ; d = dirname(d)) { this.dirs.set(d, now); if (d === '/') break }
  }

  // ---- host-facing API -------------------------------------------------

  uri(relativePath: string): URI { return URI.file(this.abs(relativePath)) }

  /** Replace the workspace with these files (relative path -> UTF-8 text). Call before the workbench boots. */
  seed(files: Record<string, string>): void {
    this.files.clear()
    this.former.clear()
    for (const d of [...this.dirs.keys()]) if (d.startsWith(this.root + '/')) this.dirs.delete(d)
    const now = Date.now()
    for (const [rel, text] of Object.entries(files)) {
      const abs = this.abs(rel)
      for (let d = dirname(abs); !this.dirs.has(d); d = dirname(d)) this.dirs.set(d, now)
      this.files.set(abs, { content: encoder.encode(text), ctime: now, mtime: now })
    }
  }

  /** Current saved contents of every file, as relative path -> UTF-8 text. */
  readAll(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [abs, f] of [...this.files].sort(([a], [b]) => a.localeCompare(b))) {
      if (abs.startsWith(this.root + '/')) out[this.rel(abs)] = decoder.decode(f.content)
    }
    return out
  }

  /** Exact saved bytes of every file (relative path -> bytes), for byte-level comparisons. */
  readAllBytes(): Record<string, Uint8Array> {
    const out: Record<string, Uint8Array> = {}
    for (const [abs, f] of this.files) if (abs.startsWith(this.root + '/')) out[this.rel(abs)] = f.content.slice()
    return out
  }

  rel(abs: string): string { return abs.startsWith(this.root + '/') ? abs.slice(this.root.length + 1) : abs }
  private abs(rel: string): string { return rel.startsWith('/') ? rel : `${this.root}/${rel}` }

  /**
   * Refuses blocked paths. The error code must not be NoPermissions, FileNotFound or
   * Unavailable: the overlay would then fall through to the library's own in-memory
   * provider underneath and the write would succeed there, unseen.
   */
  private assertAllowed(path: string): void {
    if (!path.startsWith(this.root + '/')) {
      // Outside the workspace (e.g. "Save As" to /scratch.py). Refuse rather than let the
      // write land, unseen, in the library's in-memory provider underneath.
      throw createFileSystemProviderError(`Only files inside the workspace can be written (${path})`, FileSystemProviderErrorCode.Unknown)
    }
    if (this.blocked && this.blocked.test(this.rel(path))) {
      throw createFileSystemProviderError('That name is reserved in this workspace', FileSystemProviderErrorCode.Unknown)
    }
  }

  /** A refused mutation. Never FileNotFound/NoPermissions/Unavailable, for the reason above. */
  private refuse(message: string): never {
    throw createFileSystemProviderError(message, FileSystemProviderErrorCode.Unknown)
  }

  /**
   * The record holds only what the coding record format allows (src/lib/code/protocol.ts):
   * names it can store, so many files, so long a file. What it cannot hold is refused here,
   * where the student sees why, instead of being left out of the record unseen.
   */
  private assertRecordablePath(path: string): void {
    if (!validPath(this.rel(path))) this.refuseLimit(`That name cannot be used here. Names may use letters, digits, spaces, "_", "." and "-", start with a letter, digit or "_", and sit at most ${LIMITS.pathSegments} folders deep (${LIMITS.pathChars} characters in all).`)
  }

  /** A refusal because of what the record can hold: the student is told, not just the caller. */
  private refuseLimit(message: string): never {
    showNotice(message)
    this.refuse(message)
  }

  private assertRecordableText(content: Uint8Array): void {
    // UTF-16 code units, as the record counts them; a byte count is an upper bound.
    if (content.byteLength > LIMITS.fileChars && decoder.decode(content).length > LIMITS.fileChars) {
      this.refuseLimit(`Not saved: the file would be longer than the workspace can hold (${LIMITS.fileChars.toLocaleString('en-US')} characters).`)
    }
  }

  /** UTF-8 bytes of every workspace file together, with `path` holding `content`. */
  private totalBytes(path: string, content: Uint8Array): number {
    let n = content.byteLength
    for (const [p, f] of this.files) if (p !== path && p.startsWith(this.root + '/')) n += f.content.byteLength
    return n
  }

  private fileCount(): number {
    let n = 0
    for (const p of this.files.keys()) if (p.startsWith(this.root + '/')) n++
    return n
  }

  // ---- IFileSystemProvider ----------------------------------------------

  watch(): IDisposable { return { dispose() {} } }

  async stat(resource: URI): Promise<IStat> {
    const path = resource.path
    const file = this.files.get(path)
    if (file) return { type: FileType.File, ctime: file.ctime, mtime: file.mtime, size: file.content.byteLength }
    const dir = this.dirs.get(path)
    if (dir !== undefined) return { type: FileType.Directory, ctime: dir, mtime: dir, size: 0 }
    throw createFileSystemProviderError('File not found', FileSystemProviderErrorCode.FileNotFound)
  }

  async readdir(resource: URI): Promise<[string, FileType][]> {
    const path = resource.path
    if (!this.dirs.has(path)) throw createFileSystemProviderError('Directory not found', FileSystemProviderErrorCode.FileNotFound)
    const prefix = path === '/' ? '/' : path + '/'
    const out: [string, FileType][] = []
    for (const d of this.dirs.keys()) if (d !== path && d.startsWith(prefix) && !d.slice(prefix.length).includes('/')) out.push([d.slice(prefix.length), FileType.Directory])
    for (const f of this.files.keys()) if (f.startsWith(prefix) && !f.slice(prefix.length).includes('/')) out.push([f.slice(prefix.length), FileType.File])
    return out
  }

  async readFile(resource: URI): Promise<Uint8Array> {
    const file = this.files.get(resource.path)
    if (!file) throw createFileSystemProviderError('File not found', FileSystemProviderErrorCode.FileNotFound)
    return file.content
  }

  async writeFile(resource: URI, content: Uint8Array, opts: IFileWriteOptions): Promise<void> {
    const path = resource.path
    this.assertAllowed(path)
    const existing = this.files.get(path)
    if (this.dirs.has(path)) throw createFileSystemProviderError('Is a directory', FileSystemProviderErrorCode.FileIsADirectory)
    if (!existing && !opts.create) this.refuse(`No such file: ${path}`)
    if (existing && opts.create && !opts.overwrite) throw createFileSystemProviderError('File exists', FileSystemProviderErrorCode.FileExists)
    if (!this.dirs.has(dirname(path))) this.refuse(`No such folder for ${path}`)
    if (!existing) {
      this.assertRecordablePath(path)
      if (this.fileCount() >= LIMITS.files) this.refuseLimit(`Not created: a workspace holds at most ${LIMITS.files} files.`)
    }
    this.assertRecordableText(content)
    if (content.byteLength > (existing?.content.byteLength ?? 0) && this.totalBytes(path, content) > LIMITS.workspaceBytes) {
      this.refuseLimit(`Not saved: your files would be larger than the workspace can hold (${(LIMITS.workspaceBytes / 1e6).toLocaleString('en-US')} MB in all).`)
    }
    if (!existing && content.byteLength > 0 && !sameBytes(this.former.get(path), content) && !this.createValidator?.(this.rel(path), decoder.decode(content))) {
      // A new file must start empty and get its text through the editor, where every change
      // is recorded. This one rule closes Save As, saving an untitled file, explorer copy/paste
      // or duplicate, and files uploaded or dropped from the computer, including routes not
      // yet found. Exceptions: it restores exactly what was at this path before a delete or
      // rename (undo in the explorer), or the validator (capture) vouches that the text is what
      // an open, recorded document for this path holds (saving an editor left on a renamed path).
      this.refuse('New files start empty here: create the file, then write or paste into it')
    }
    const now = Date.now()
    this.files.set(path, { content: content.slice(), ctime: existing?.ctime ?? now, mtime: now })
    this.opEmitter.fire({ op: 'write', path: this.rel(path), created: !existing, content: content.slice() })
    this.changeEmitter.fire([{ type: existing ? FileChangeType.UPDATED : FileChangeType.ADDED, resource }])
  }

  async mkdir(resource: URI): Promise<void> {
    const path = resource.path
    this.assertAllowed(path)
    if (this.dirs.has(path) || this.files.has(path)) throw createFileSystemProviderError('File exists', FileSystemProviderErrorCode.FileExists)
    if (!this.dirs.has(dirname(path))) this.refuse(`No such folder for ${path}`)
    this.assertRecordablePath(path)
    this.dirs.set(path, Date.now())
    this.opEmitter.fire({ op: 'mkdir', path: this.rel(path) })
    this.changeEmitter.fire([{ type: FileChangeType.ADDED, resource }])
  }

  async delete(resource: URI, opts: IFileDeleteOptions): Promise<void> {
    const path = resource.path
    const file = this.files.get(path)
    if (file) this.former.set(path, file.content.slice())
    for (const [p, f] of this.files) if (p.startsWith(path + '/')) this.former.set(p, f.content.slice())
    if (this.files.delete(path)) {
      this.opEmitter.fire({ op: 'delete', path: this.rel(path), isDirectory: false, removedFiles: [this.rel(path)] })
    } else if (this.dirs.has(path)) {
      const prefix = path + '/'
      const children = [...this.files.keys(), ...this.dirs.keys()].filter(p => p.startsWith(prefix))
      if (children.length && !opts.recursive) throw createFileSystemProviderError('Directory not empty', FileSystemProviderErrorCode.Unknown)
      const removedFiles = [...this.files.keys()].filter(p => p.startsWith(prefix))
      for (const p of removedFiles) this.files.delete(p)
      for (const p of [...this.dirs.keys()]) if (p === path || p.startsWith(prefix)) this.dirs.delete(p)
      this.opEmitter.fire({ op: 'delete', path: this.rel(path), isDirectory: true, removedFiles: removedFiles.map(p => this.rel(p)) })
    } else {
      this.refuse(`No such file: ${path}`)
    }
    this.changeEmitter.fire([{ type: FileChangeType.DELETED, resource }])
  }

  async rename(from: URI, to: URI, opts: IFileOverwriteOptions): Promise<void> {
    const src = from.path
    const dst = to.path
    this.assertAllowed(dst)
    if (!this.dirs.has(dirname(dst))) this.refuse(`No such folder for ${dst}`)
    if ((this.files.has(dst) || this.dirs.has(dst)) && !opts.overwrite) throw createFileSystemProviderError('File exists', FileSystemProviderErrorCode.FileExists)
    // Every path the rename produces must be one the record can store; checked before anything moves.
    this.assertRecordablePath(dst)
    for (const p of this.files.keys()) if (p.startsWith(src + '/')) this.assertRecordablePath(dst + p.slice(src.length))
    for (const p of this.dirs.keys()) if (p.startsWith(src + '/')) this.assertRecordablePath(dst + p.slice(src.length))
    const file = this.files.get(src)
    if (file) {
      this.former.set(src, file.content.slice())
      this.files.delete(src)
      this.files.set(dst, { ...file, mtime: Date.now() })
      this.opEmitter.fire({ op: 'rename', from: this.rel(src), to: this.rel(dst), isDirectory: false, movedFiles: [[this.rel(src), this.rel(dst)]] })
    } else if (this.dirs.has(src)) {
      const prefix = src + '/'
      const moved: Array<[string, string]> = []
      for (const [p, f] of [...this.files]) if (p.startsWith(prefix)) { this.former.set(p, f.content.slice()); this.files.delete(p); const np = dst + p.slice(src.length); this.files.set(np, f); moved.push([this.rel(p), this.rel(np)]) }
      for (const [p, t] of [...this.dirs]) if (p === src || p.startsWith(prefix)) { this.dirs.delete(p); this.dirs.set(dst + p.slice(src.length), t) }
      this.opEmitter.fire({ op: 'rename', from: this.rel(src), to: this.rel(dst), isDirectory: true, movedFiles: moved })
    } else {
      this.refuse(`No such file: ${src}`)
    }
    this.changeEmitter.fire([{ type: FileChangeType.DELETED, resource: from }, { type: FileChangeType.ADDED, resource: to }])
  }
}

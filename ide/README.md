# DraftTrace code workspace

`ide/` is a standalone page (served by the app at `/ide/`) that runs the
open-source Code-OSS workbench through `@codingame/monaco-vscode-api`, with our
own in-memory file system and a capture module that turns everything the
student does into a JSON event stream. Product name in the UI: "DraftTrace
Code". It is the editor students use for coding assignments; programs run in
the separate sandboxed runner ([runner/README.md](../runner/README.md)). What a
class needs to know is in
[docs/CODING_CLASS_GUIDE.md](../docs/CODING_CLASS_GUIDE.md).

Versions (all exact pins): `@codingame/monaco-vscode-*` **39.0.4** (tracks VS
Code 1.145.2), Vite **8.3.5**, TypeScript 5.9.3, playwright-core 1.61.1.

Languages: Python, JavaScript, TypeScript (grammar, language configuration,
built-in snippets). No language servers, no formatter, no IntelliSense beyond
word-based suggestions and built-in snippets.

## Build and test

```
cd ide
npm ci
npm run build          # tsc --noEmit && vite build -> dist/ (production, what students get)
npm run build:test     # vite build --mode test -> dist-test/ (production build + test bridge)
npm run typecheck
npm run serve          # static server for dist/ on http://127.0.0.1:4180/ide/ (--test serves dist-test/)
npm test               # both builds + real-Chrome test (headless, browser-private clipboard)
npm run test:only      # the Chrome test alone, against existing builds
IDE_TEST_OS_CLIPBOARD=1 npm run test:only   # headed Chrome, external text on the real macOS clipboard via pbcopy
```

From the repository root, `npm run build:code` installs and builds this package
together with `runner/`. The Chrome test needs Google Chrome installed. It
writes `test/output/observations.md` (the raw label table for every editing
action it performs), `test/output/metrics.json`, the recorded test sessions and
a screenshot per failing section. Firefox and WebKit are covered by
`test/capture.cross-browser.mjs`; how to run it is in the root README
("Tests").

## Layout

| Path | Role |
|---|---|
| `src/entry.ts`, `src/main.ts` | page entry and browser checks; wires workspace, workbench, capture and the Run surface, and refuses input until capture is listening |
| `src/session/` | the assignment session around the workbench |
| `src/workbench/setup.ts` | `initialize()` with a curated service set |
| `src/workbench/workspaceFs.ts` | our `FileSystemProvider` for `file://`; refuses writes outside the workspace, under `.vscode/`, and new files with content no recorded edit produced |
| `src/workbench/userData.ts` | `vscode-userdata:` provider that refuses `keybindings.json` and user snippets |
| `src/workbench/curation.ts` | allowlist for palette/menus/quick open, keybinding policy, execution denylist |
| `src/workbench/dropGuard.ts`, `untitledGuard.ts` | refuse drags from outside the page and untitled editors |
| `src/workbench/settings.ts`, `themes.ts`, `chrome.ts` | locked settings (re-applied on drift), the two shipped themes, what a student sees |
| `src/workbench/runtime.ts` | "Run" in the editor title bar, palette and F5; the program terminal |
| `src/capture/capture.ts`, `types.ts` | `startCapture({ fs, onEvent })` and the event wire format |
| `src/capture/replay.ts` | pure function that rebuilds files from the events, runnable on the server |
| `src/testBridge.ts` | `window.drafttraceIde` test hooks, compiled only into `dist-test/` |

## How capture works

* **Edits are taken from the text model, in page, synchronously** (`IModelService` →
  `model.onDidChangeContent`), not from the extension API. The model event carries what the extension
  event drops: undo/redo flags, EOL-change and flush flags, and the editor's edit-source metadata
  (`detailedReasons`, an `@internal` field). Being synchronous lets each edit be tied to the DOM input
  event that is being dispatched at that moment.
* Capture keeps a **private copy of every document** and records, for each change, the exact text it
  removed. After every change the copy is compared with the editor (`verify`, on by default); drift
  is emitted as `capture.integrityError`.
* **Input evidence**: every edit carries the latest trusted input event (`keydown`, `beforeinput`,
  `textupdate`, `paste`, `pointerup`, ...) with its age and `sameTask` (did the edit happen while that
  event was being dispatched). Cursor/type edits also carry `typed`: whether the inserted text agrees
  with that input (`exact`, `auto-close`, `indent`, `mismatch`, `no-input`).
* **Clipboard**: on copy/cut the editor writes a copy handle into the clipboard
  (`application/vnd.code.copymetadata`) whenever a paste provider declares `prepareDocumentPaste`, so
  capture registers a no-op one. A paste is `internal` only when the clipboard carries a handle we
  issued, for a copy from a tracked workspace document, **and** the text still equals what was copied.
* **Files**: every write, mkdir, rename and delete goes through `WorkspaceFileSystem` and is emitted.

Principle: enforce at the sinks, curate the surface on top. `WorkspaceFileSystem`
refuses a *new* file with content, unless it restores exactly the bytes that
were at that path before a delete/rename or capture vouches that a tracked
document for that path holds exactly that text. Every route found that could
overwrite a file outside the editor (explorer upload or paste, drops) is closed,
but the sink rule does not cover overwrites (see Limits).

## Limits

- **Typing is evidenced, not proven.** Per-key synthetic typing (OS auto-typers, CDP
  `dispatchKeyEvent`) is indistinguishable without timing analysis; dictation and IME commits are
  `typed: exact` with `burst`. A browser extension running at `document_start` can patch anything.
  The stream is client-side; replay proves consistency, not authenticity.
- **Typing vs. editor-generated text is not separable from the label alone.** Auto-closed brackets
  and quotes, Enter with auto-indent, overtyping a closing character, and typing into a snippet
  placeholder are all `cursor / type / keyboard`. Capture's `typed` field does the comparison with the
  entered text. `typed: mismatch` can have legitimate causes (IME composition, language-specific
  on-type rules); treat it as a signal to look at, not proof.
- **Edit-source labels come from an `@internal` field** (`detailedReasons`). Capture emits
  `capture.degraded` if it disappears. Pin the version; re-run the test on every upgrade (it also
  fails if an upgrade adds unreviewed keybinding commands).
- **Locked settings are not a security boundary**: devtools can change anything in the page.
- **Writes over an existing file are not checked against the document**, only new files are.
- **Cancelled pastes.** The editor applies a paste asynchronously and drops it if the cursor moves
  within a few milliseconds; the stream then has a `clipboard.paste` with no edit. Consumers must not
  assume every paste event has an edit.
- **Copies from editors capture does not track** (accessible view, Output) and from the find box or
  terminal paste back as `untracked-source`/`external`, which the consumer maps to external. A
  screen-reader user copying from the accessible view is mis-labelled.
- **Palette and context-menu paste** fire no DOM paste event (they read the async clipboard API), so
  they are classified by text only; they rely on the clipboard-read permission, for which students
  get a browser prompt.
- **Windows** clipboard behaviour (CRLF pieces) is mirrored and cross-checked against the editor's own
  code, but no test ran on Windows. IME composition was not tested. EditContext is Chromium-only.
- **Size of the stream.** `fs.write` carries full file text on every save; paste text is verbatim.
- `initialize()` runs once per page and cannot be torn down; this is why the workspace is its own page.

## Data and privacy note

> **Privacy.** Keystroke timing is biometric-adjacent; pasted text can contain anything. Needs notice,
> consent and retention rules.

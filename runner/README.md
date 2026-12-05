# DraftTrace code runner

The sandbox that coding assignments run student code in: Python (Pyodide) and
JavaScript/TypeScript, in the student's own browser, inside an opaque-origin
iframe with one worker per run. The app serves the built bundle at
`/code-runner/` (`server/lib/codeStatic.ts`). What a class needs to know is in
[docs/CODING_CLASS_GUIDE.md](../docs/CODING_CLASS_GUIDE.md).

Pinned versions: pyodide 314.0.8 (CPython 3.14.2), numpy 2.4.6 (Pyodide wheel),
sucrase 3.35.1, esbuild 0.25.12, typescript 5.9.3, helmet 8.2.0 (test server
only), playwright-core 1.61.1 (test only).

The measurements and limits below were taken when the runner was first built,
in Google Chrome 157 on macOS (headless, fresh on-disk profile, localhost), and
were not all re-checked since.

## Build and test

```
cd runner
npm ci
npm run build            # -> dist/, served by the app at /code-runner/
npm run typecheck
npm run test:browser     # builds, then runs test/browser.test.mjs in installed Chrome
node test/browser.test.mjs             # the test alone, against an existing dist/
ONLY='^6' node test/browser.test.mjs   # subset
RUNNER_PY_PACKAGES=numpy,pandas npm run build   # choose bundled packages ("" = core only)
```

From the repository root, `npm run build:code` installs and builds this package
together with `ide/` and writes the brotli copies the server sends
(`scripts/compress-code-static.mjs`).

Package wheels are not in the pyodide npm package. `build.mjs` takes them from
`.cache/pyodide-packages/`, or downloads them once from
`cdn.jsdelivr.net/pyodide/v314.0.8/full/`, and checks each against the sha256 in
`pyodide-lock.json`. The served lock lists only bundled packages, so Pyodide
never asks for a file that is not hosted. The default package list is in
`runner.config.json`. Measurements from the last test run are written to
`test/.build/results.json`.

## Architecture

```
host page (app origin)                 runner frame (opaque origin "null")          run worker (opaque, 1 per run)
src/client.ts                          runner.html + inline src/frame.ts            src/worker-python.ts | worker-js.ts
  creates hidden <iframe sandbox=       supervisor: no student code here            student code runs here
  "allow-scripts" src=runner.html#nonce>  output caps + SHA-256, watchdog,             Pyodide booted from bytes,
  fetches assets same-origin (HTTP      stop/terminate, spare worker,                or sucrase + eval for JS/TS
  cache) and hands them over             asset proxy, crash detection
        <====== MessagePort ======>            <====== worker.postMessage ======>
```

- **The frame and its workers have no network at all.** The CSP has
  `connect-src 'none'`, scripts only from blob: (the worker bundles, loaded from
  bytes), and workers only from data:.
- **Workers are module workers from a `data:` URL.** Module workers from `blob:`
  URLs fail to start in an opaque-origin document (Chrome 157). A worker cannot
  be created from the app URL either, because it is cross-origin to "null". The
  data: bootstrap imports the real worker bundle from a blob it creates itself.
- **One worker per run.** After every run the worker is terminated, and a
  pre-warmed spare takes the next one. Nothing a program does to its realm
  (patched globals, imported modules, files, forged state) survives into the
  next run.
- **`self.origin` is "null" in the frame and in the workers. `location.origin`
  is not.** `location.origin` is derived from the URL, so it is the app origin
  even in a sandboxed document.

| path | role |
|---|---|
| `src/protocol.ts` | message types, limits, validators for every boundary |
| `src/client.ts` | host API: `createCodeRunner({ baseUrl })` → `run()`, `preload()`, `onRuntime()`, `destroy()` |
| `src/frame.ts` | supervisor inlined into runner.html (pinned by CSP hash) |
| `src/worker-common.ts` | output batching, stdin line source, asset requests, changed-file report |
| `src/worker-python.ts`, `src/python_support.py` | Pyodide boot from bytes, input()/sys.stdin/time.sleep via JSPI, tracebacks |
| `src/worker-js.ts`, `src/js-inspect.ts` | JS/TS via sucrase, CommonJS-style loader, console formatting |
| `src/output.ts`, `src/sha256.ts` | head/tail capping and incremental SHA-256 of each stream |
| `headers.mjs` | the response headers the app must send for `/code-runner/` |
| `build.mjs`, `runner.config.json`, `runner.html` | build, package selection, page template |
| `test/server.mjs`, `test/host.ts`, `test/browser.test.mjs` | stand-in app + LMS, test host page, the test |

## HTTP cache

**No CORS headers are needed anywhere.** An opaque-origin frame gets no reuse
from the HTTP cache. A test fetched the same URL 3 times: the opaque frame made
3 server requests, the host page made 1. So the frame never touches the
network. The host fetches every runner asset same-origin, as
`<file>?v=<build>`, where it is cacheable, and transfers the bytes over the
port. With a fresh on-disk profile, a page reload moved 18 KB (runner.html +
manifest) instead of 13.4 MB.

- Incognito-style contexts did not keep the 9.6 MB wasm in their in-memory
  cache.
- Because nothing is fetched by the frame, helmet's
  `Cross-Origin-Resource-Policy: same-origin` can stay on all runner assets.
- The test server (`test/server.mjs`) has a probe-only switch that adds CORS so
  the opaque frame can fetch assets itself; it exists to measure the above and
  is not how the runner is served.

## Required response headers for `/code-runner/`

See `headers.mjs`; the stand-in server uses it verbatim, and the app mirrors it
in `server/lib/codeStatic.ts`. The static directory must be mounted **before**
the SPA catch-all, with `fallthrough: false`. Otherwise a missing file is
answered with index.html and status 200.

- **`runner.html`:**
  - `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' blob: 'unsafe-eval' 'wasm-unsafe-eval'; worker-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' <CANVAS_BASE_URL> https://*.instructure.com`
  - `Cache-Control: no-cache`, `Referrer-Policy: no-referrer`.
  - This must *replace* the app-wide CSP header (`setHeader` after the global middleware), not be added next to it.
  - runner.html also carries a `<meta>` CSP with the same restrictions, plus the inline script's sha256.
    Policies intersect, so the document stays locked down even if the header is lost. But `sandbox` and
    `frame-ancestors` only work in the header.
- **`manifest.json`:** `Cache-Control: no-cache`.
- **Everything else:** `Cache-Control: public, max-age=31536000, immutable`. These files are always requested
  with `?v=<build>`.
  - No CORS headers. helmet's CORP `same-origin` is fine. Never add CORS to `/api`.
- **Compression.** Python's first run is 13.4 MB raw. With gzip -9 the wasm is 3.5 MB; brotli brings the
  whole core to about 5.5 MB. python_stdlib.zip and the wheels are already compressed.

**The CSP is load-bearing.** Without it, the SameSite=None LTI cookie rides
along on requests from the frame. Only the CSRF guard stops POSTs, and that
guard exempts `/api/lti(13)/launch`. GETs go through. Deploy `headers.mjs` and
keep the meta CSP. With only the meta CSP and the iframe sandbox attribute (the
header forgotten), every network probe in the test is still blocked and nothing
reaches the server.

## Host API

```ts
import { createCodeRunner } from '../runner/src/client'
const runner = createCodeRunner({ baseUrl: '/code-runner/' })   // must be same-origin with the page
runner.preload('python')
const run = runner.run({ language: 'python', files: { 'main.py': src, 'data.txt': d }, entry: 'main.py', stdin?: '…', timeoutMs?: 10000, inputIdleMs?: 600000 })
run.on((e) => …)   // started | output{stream,text} | output-truncated | input-request | stdin | done
run.sendInput('42'); run.closeInput(); run.stop()
const result = await run.done   // RunResult; see trust note on the type
```

- Every event has `at`, in ms since `run()` on the host clock.
- Starting a run while one is active ends the first at once, as `stopped`.
- Typed-ahead input is queued, like a terminal.

### Program-facing extras (JavaScript and TypeScript)

- JavaScript programs read input with `await input(prompt?)`, which resolves to `null` at end of input.
- `require('fs')` gives an in-memory workspace fs (`readFileSync`, `writeFileSync`, `appendFileSync`,
  `existsSync`, `readdirSync`, `unlinkSync`).
- `process.stdout.write`, `process.stderr.write`, `process.exit`, `process.argv` and `process.env` exist
  (`src/worker-js.ts`).
- Top-level await works in the entry file only.
- A JS program ends when the main module is done and no timer or `input()` is pending, like Node.
- TypeScript is type-stripped by sucrase, not type-checked.

### Limits the frame enforces

- Output is capped per stream: the first 192 KB is streamed, the last 64 KB is kept, and the SHA-256 and byte
  count cover the whole stream. A run is killed at 32 MB with status `output-limit`.
- Asset requests are served only for `pyodide/*` files listed in the manifest. Each asset is checked against
  the manifest's size and sha256.
- Timing, the watchdog, stop, and crash detection are all done by the frame.
- The `maxInputLineBytes` and `maxStdinBytes` limits are compared as UTF-16 character counts, not bytes.

The message protocol (version 1), its validators and `LIMITS` are in `src/protocol.ts`.

## Browsers and platforms

The runner's own test runs in installed Google Chrome only
(`test/browser.test.mjs`). How each browser behaves for students, including
that Safari cannot run code, is in
[docs/CODING_CLASS_GUIDE.md](../docs/CODING_CLASS_GUIDE.md) ("Browsers");
cross-browser scripts are listed in the root README ("Tests").

### Interactive input needs JSPI

**No JSPI means no interactive Python input.** This covers Safari, iPadOS,
Firefox if JSPI is unavailable there, and Chrome older than 137. The fallback is
batch stdin supplied before the run, reported as `stdinMode: 'batch', jspi:
false`. Interrupts would need SharedArrayBuffer, which needs cross-origin
isolation, which would break the LMS embed; stop works by terminating the worker
instead. Where this list and the guide's "Browsers" section differ (Safari
cannot start the runner at all), the guide is current.

### Out-of-memory in JavaScript

JS out-of-memory kills the frame's renderer process. Chrome 157 on desktop
isolates sandboxed frames into their own process; the host survives, detects it
by a liveness ping and reports the run `crashed`. On devices where Chrome
relaxes site isolation (low-memory Android, some managed Chromebooks), the frame
may share the host's process, and a student's runaway JS could crash the IDE
tab. Python allocations stay inside wasm memory and give MemoryError.

## Known limits

### Results are the program's claims

- `exitCode`, `error`, `files`, `packages`, and the ok/error distinction come from the worker, where student
  code runs. A program can fake any of them, including printing a fake traceback.
- Only the frame-measured fields can be relied on, and only as far as the frame is trusted: timing,
  stop/timeout/limit/crash status, byte counts and hashes of what was printed. This is documented on
  `RunResult`.
- The process record should treat runs as "the student ran this code and saw this output", never as
  evidence of correctness.
- The watchdog trusts `input-request`. A program can post one itself and then keep computing. It is then
  bounded only by `inputIdleMs` (10 min default), after which it ends as `input-timeout`.

### Startup cost

- Every run gets a fresh interpreter: about 1 s of CPU on a recent Mac, likely 3-5 s on a Celeron Chromebook
  (the second figure is an estimate).
- The spare boots in parallel with the running program, so two interpreters are in memory (roughly 50-100 MB each).
- Runs started faster than the boot time wait for it.

### First download

13.4 MB per student uncompressed (about 6 MB compressed), plus 3 MB if numpy is
used. 80 students pressing Run together comes to about 0.5-1 GB from the app
server. It needs compression, long caching (already in the design), and probably
a CDN or a warm-up on page load. This is an estimate, not a measurement.

### JS/TS fidelity

- No npm packages, and no Node built-ins beyond the tiny `fs`/`process` shims. `readline` is not supported.
- Top-level await works only in the entry file.
- Syntax errors that sucrase accepts but V8 rejects (for example a duplicate `let`) have no line number.
- Line-1 columns are shifted by the wrapper, so they are reported as null.
- TypeScript is not type-checked.

### Python fidelity

- The `time.sleep` patch only takes effect for `time.sleep` looked up after the support module runs (it
  does, before student code).
- Chained exceptions (`__cause__`) are not shown in the filtered traceback.
- `sys.stdin.read()` reads until the user sends EOF (`closeInput()`).

### Things that depend on browser behaviour

- Module workers from `data:` URLs work in opaque frames (blob: does not), and the CSP is inherited by data:
  workers. If either changes, the runner fails closed (no network or no worker), not open; the signal is
  this package's test suite.
- Bytes are moved over postMessage instead of relying on HTTP caching inside the frame. Every Pyodide
  upgrade must re-check the internals relied on: the fetch shim, `createPyodideModule`,
  `lockFileContents` + `packageBaseUrl`, and the error/unhandled-rejection shape of fatal errors.
- A script on the embedding page can always deny service to the runner frame; it cannot impersonate the
  runner (the host accepts a frame only by its URL-fragment nonce, window and opaque origin).

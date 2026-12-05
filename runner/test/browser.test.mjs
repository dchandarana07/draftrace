/** Real-Chrome test of the sandboxed runner. Run from runner/: `npm run test:browser`
 * (builds first). Uses installed Google Chrome (or CHROME_PATH) with fresh
 * profiles, a stand-in app on localhost and a stand-in LMS on 127.0.0.1.
 * Writes measurements to test/.build/results.json.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { cpus, loadavg, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'
import { chromium } from 'playwright-core'
import { startServers } from './server.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const buildDir = join(here, '.build')
await mkdir(buildDir, { recursive: true })
await esbuild.build({ entryPoints: [join(here, 'host.ts')], bundle: true, format: 'esm', target: 'es2022', outfile: join(buildDir, 'host.js'), logLevel: 'warning' })
await writeFile(join(buildDir, 'host.html'), '<!doctype html><meta charset="utf-8"><title>Stand-in app</title><h1>Stand-in app</h1><script type="module" src="/host.js"></script>\n')

const server = await startServers()
// A fresh on-disk profile (not an incognito-style context): only a disk-backed HTTP cache
// shows what a returning student's browser will reuse. Incognito-style contexts use a small
// in-memory cache that does not keep the 9.6 MB wasm.
const profileDir = await mkdtemp(join(tmpdir(), 'runner-test-profile-'))
const context = await chromium.launchPersistentContext(profileDir, { ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }), headless: process.env.HEADED ? false : true })
const results = []
const measures = {}
const machine = { cpus: cpus().length, loadavgAtStart: loadavg().map((x) => Math.round(x * 10) / 10) }
const only = process.env.ONLY ? new RegExp(process.env.ONLY) : null

async function test(name, fn) {
  if (only && !only.test(name)) return
  const t0 = Date.now()
  try {
    await fn()
    results.push({ name, ok: true, ms: Date.now() - t0 })
    console.log(`PASS ${name} (${Date.now() - t0} ms)`)
  } catch (e) {
    results.push({ name, ok: false, ms: Date.now() - t0, error: String(e?.stack ?? e) })
    console.log(`FAIL ${name}\n${e?.stack ?? e}`)
  }
}
const measure = (k, v) => { measures[k] = v; console.log(`  measure ${k} = ${JSON.stringify(v)}`) }

const crashes = []
async function openApp(context, path = '/host.html') {
  const page = await context.newPage()
  page.setDefaultTimeout(60_000)
  page.on('crash', () => crashes.push(path))
  page.on('pageerror', (e) => console.log(`  pageerror: ${e.message}`))
  await page.goto(server.appOrigin + path)
  await page.waitForFunction(() => window.__dt)
  await page.evaluate(() => window.__dt.ready)
  return page
}
const run = (page, req, opts) => page.evaluate(([req, opts]) => window.__dt.run(req, opts), [req, opts ?? {}])
const py = (src, extra = {}) => ({ language: 'python', entry: 'main.py', ...extra, files: { 'main.py': src, ...(extra.files ?? {}) } })
const runnerBytes = (from) => server.log.requests.slice(from).filter((r) => r.path.startsWith('/code-runner/')).reduce((s, r) => s + r.bytes, 0)
const runnerRequests = (from) => server.log.requests.slice(from).filter((r) => r.path.startsWith('/code-runner/')).map((r) => `${r.path} ${r.status} ${r.bytes}`)
const runnerFrame = (page) => page.frames().find((f) => f.url().includes('/code-runner/runner.html'))

await (await context.newPage()).goto(server.appOrigin + '/login') // sets the app's cookies in this profile
let page

// 1 ------------------------------------------------------------------------------------------------
await test('1. boots in an opaque sandboxed iframe; Pyodide loads and print works (cold and warm)', async () => {
  const mark = server.log.requests.length
  const t0 = Date.now()
  page = await openApp(context)
  const readyMs = Date.now() - t0
  const r = await run(page, py('import sys, js\nprint("hello from", sys.version.split()[0])\nprint("worker origin:", js.self.origin)\n'))
  const coldTotal = Date.now() - t0
  assert.equal(r.result.status, 'ok', JSON.stringify(r.result))
  assert.match(r.stdout, /^hello from 3\.14\.\d+\nworker origin: null\n$/)
  const frame = runnerFrame(page)
  const inFrame = await frame.evaluate(() => {
    const probe = (f) => { try { return `allowed: ${String(f())}` } catch (e) { return `blocked: ${e.name}` } }
    return {
      selfOrigin: self.origin, locationOrigin: location.origin,
      cookie: probe(() => document.cookie), localStorage: probe(() => localStorage.length),
      parentDocument: probe(() => parent.document.title), topHref: probe(() => top.location.href),
    }
  })
  measure('frame.probes', inFrame)
  assert.equal(inFrame.selfOrigin, 'null')
  // location.origin is derived from the URL, not the document's origin, so it is NOT "null"
  // in a sandboxed document. self.origin is the one that matters.
  assert.equal(inFrame.locationOrigin, server.appOrigin)
  for (const k of ['cookie', 'localStorage', 'parentDocument', 'topHref']) assert.match(inFrame[k], /^blocked: SecurityError$/, k)
  const iframeAttr = await page.evaluate(() => document.querySelector('iframe').getAttribute('sandbox'))
  assert.equal(iframeAttr, 'allow-scripts')
  measure('cold.readyMs', readyMs)
  measure('cold.firstPythonRun', { startupMs: r.result.startupMs, durationMs: r.result.durationMs, pageLoadToDoneMs: coldTotal })
  measure('cold.runnerBytes', runnerBytes(mark))
  measure('cold.runnerRequests', runnerRequests(mark))

  // Warm: reload the app page in the same profile.
  const mark2 = server.log.requests.length
  const t1 = Date.now()
  await page.reload()
  await page.waitForFunction(() => window.__dt)
  await page.evaluate(() => window.__dt.ready)
  const r2 = await run(page, py('print("again")\n'))
  assert.equal(r2.stdout, 'again\n')
  measure('warm.firstPythonRun', { startupMs: r2.result.startupMs, durationMs: r2.result.durationMs, pageLoadToDoneMs: Date.now() - t1 })
  measure('warm.runnerBytes', runnerBytes(mark2))
  measure('warm.runnerRequests', runnerRequests(mark2))
  assert(!runnerRequests(mark2).some((l) => l.includes('pyodide.asm.wasm')), 'the wasm must come from the host HTTP cache on reload')
  assert(runnerBytes(mark2) < 100_000, 'warm load should transfer only runner.html + manifest')
})

await test('1b. design evidence: an opaque frame gets no HTTP cache reuse, and blob: module workers fail in it', async () => {
  // Let the frame fetch by itself for this probe only: no CSP, CORS on assets.
  server.setRunnerCsp('sandbox-only')
  server.setAssetCors(true)
  const p = await openApp(context)
  try {
    const frame = runnerFrame(p)
    const count = (path) => server.log.requests.filter((r) => r.path === `/code-runner/${path}`).length
    const url = (path, tag) => `${server.appOrigin}/code-runner/${path}?v=${tag}`
    const path = 'pyodide/pyodide.mjs'
    const c0 = count(path)
    for (let i = 0; i < 3; i++) await frame.evaluate((u) => fetch(u).then((r) => r.arrayBuffer()).then((b) => b.byteLength), url(path, 'frame'))
    const c1 = count(path)
    for (let i = 0; i < 3; i++) await p.evaluate((u) => fetch(u).then((r) => r.arrayBuffer()).then((b) => b.byteLength), url(path, 'host'))
    const c2 = count(path)
    measure('httpCache.sameUrlFetchedThreeTimes', { byOpaqueFrame: c1 - c0, byHostPage: c2 - c1 })
    assert.equal(c1 - c0, 3, 'the opaque frame re-downloads every time')
    assert.equal(c2 - c1, 1, 'the host page reuses its HTTP cache')
    const workers = await frame.evaluate(async () => {
      const tryWorker = (url) => new Promise((ok) => {
        const w = new Worker(url, { type: 'module' })
        w.onmessage = (e) => { ok(`ran, origin ${e.data}`); w.terminate() }
        w.onerror = () => { ok('failed to start'); w.terminate() }
        setTimeout(() => ok('timeout'), 5000)
      })
      const src = 'postMessage(self.origin)'
      return {
        blobModule: await tryWorker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' }))),
        dataModule: await tryWorker('data:text/javascript,' + encodeURIComponent(src)),
      }
    })
    measure('moduleWorkerFromOpaqueFrame', workers)
    assert.equal(workers.blobModule, 'failed to start')
    assert.equal(workers.dataModule, 'ran, origin null')
  } finally {
    server.setRunnerCsp('strict')
    server.setAssetCors(false)
    await p.close()
  }
})

// When test 1 is filtered out (ONLY=...), the other tests still need an app page.
if (!page) page = await openApp(context)

// 2 ------------------------------------------------------------------------------------------------
await test('2. interactive input(), time.sleep, workspace data file, sibling import, written files', async () => {
  const src = [
    'from helper import double',
    'name = input("What is your name? ")',
    'n = int(input("Pick a number: "))',
    'print(f"Hello {name}, double is {double(n)}")',
    'with open("data/numbers.txt") as f:',
    '    rows = [int(x) for x in f.read().split()]',
    'print("sum", sum(rows))',
    'with open("out.txt", "w") as f:',
    '    f.write("result=%d\\n" % (sum(rows) * 2))',
    'import time',
    'print("before sleep")',
    't = time.time(); time.sleep(0.5); print("slept", round(time.time() - t, 1))',
    'import sys',
    'print("line via stdin:", sys.stdin.readline().strip())',
  ].join('\n') + '\n'
  const r = await run(page, py(src, { files: { 'helper.py': 'def double(x):\n    return 2 * x\n', 'data/numbers.txt': '1 2 3\n4\n' } }), { answers: ['Ada', '21', 'third line'], answerDelayMs: 200 })
  assert.equal(r.result.status, 'ok', JSON.stringify(r.result.error))
  assert.equal(r.stdout, 'What is your name? Pick a number: Hello Ada, double is 42\nsum 10\nbefore sleep\nslept 0.5\nline via stdin: third line\n')
  assert.equal(r.events.filter((e) => e.type === 'input-request').length, 3)
  assert.deepEqual(r.events.filter((e) => e.type === 'stdin').map((e) => e.text), ['Ada', '21', 'third line'])
  assert.equal(r.result.stdinMode, 'interactive')
  const out = r.result.files.find((f) => f.path === 'out.txt')
  assert.deepEqual(out, { path: 'out.txt', size: 10, encoding: 'utf-8', content: 'result=20\n', truncated: false })
  assert.equal(r.result.files.length, 1, 'unchanged input files are not reported')
  // Output before the sleep reaches the host before the sleep ends.
  const at = (text) => r.events.find((e) => e.type === 'output' && e.text.includes(text)).at
  const gap = at('slept') - at('before sleep')
  measure('sleep.gapBetweenOutputsMs', gap)
  assert(gap >= 450, `expected the sleep to separate output events, got ${gap} ms`)
  // The prompt is flushed before the input request.
  const firstReq = r.events.findIndex((e) => e.type === 'input-request')
  assert(r.events.slice(0, firstReq).some((e) => e.type === 'output' && e.text.includes('What is your name? ')))

  // The watchdog does not count time spent waiting for input...
  const slowAnswer = await run(page, { ...py('x = input("? ")\nprint("got", x)\n'), timeoutMs: 1000 }, { answers: ['late'], answerDelayMs: 2000 })
  assert.equal(slowAnswer.result.status, 'ok', slowAnswer.result.detail)
  assert.equal(slowAnswer.stdout, '? got late\n')
  // ...but a separate limit applies to the wait itself.
  const noAnswer = await run(page, { ...py('input("? ")\n'), inputIdleMs: 700 })
  assert.equal(noAnswer.result.status, 'input-timeout')
})

// 3 ------------------------------------------------------------------------------------------------
await test('3. infinite loop: stop() and watchdog; next run starts from the warm spare', async () => {
  await page.evaluate(() => window.__dt.preload('python'))
  const loop = py('i = 0\nwhile True:\n    i += 1\n')
  // Stop once the frame reports the next spare ready (boot time varies with machine load).
  const loopId = await page.evaluate((req) => window.__dt.start(req), loop)
  await page.waitForFunction((id) => window.__dt.events(id).some((e) => e.type === 'started'), loopId)
  // The loop's own worker was ready before 'started'; the next 'ready' is the new spare.
  const readyNow = await page.evaluate(() => window.__dt.runtime.filter((e) => e.state === 'ready').length)
  await page.waitForFunction((n) => window.__dt.runtime.filter((e) => e.state === 'ready').length > n, readyNow)
  const tStop = Date.now()
  await page.evaluate((id) => window.__dt.stop(id), loopId)
  const stopped = await page.evaluate((id) => window.__dt.finish(id), loopId)
  assert.equal(stopped.result.status, 'stopped')
  assert.equal(stopped.result.filesReported, false)
  measure('stop.latencyMs', Date.now() - tStop)
  assert(Date.now() - tStop < 500, 'stop should be immediate (worker.terminate)')
  const next = await run(page, py('print("after stop")\n'))
  assert.equal(next.stdout, 'after stop\n')
  assert.equal(next.result.warmStart, true)
  measure('afterStop.nextRun', { startupMs: next.result.startupMs, durationMs: next.result.durationMs })
  assert(next.result.durationMs < 1000, 'warm run should finish well under a second')

  const timed = await run(page, { ...loop, timeoutMs: 1500 })
  assert.equal(timed.result.status, 'timeout')
  measure('watchdog', { runnerMs: timed.result.runnerMs, startupMs: timed.result.startupMs, durationMs: timed.result.durationMs })
  // runnerMs counts from the moment the program started (startup excluded).
  assert(timed.result.runnerMs >= 1500 && timed.result.runnerMs < 2500, String(timed.result.runnerMs))

  // Starting a run while one is active ends the first one at once, as 'stopped'.
  const firstId = await page.evaluate((req) => window.__dt.start(req), loop)
  await page.waitForFunction((id) => window.__dt.events(id).some((e) => e.type === 'started'), firstId)
  const second = await run(page, py('print("second")\n'))
  const first = await page.evaluate((id) => window.__dt.finish(id), firstId)
  assert.equal(first.result.status, 'stopped')
  assert.match(first.result.detail, /replaced by a new run/)
  assert.equal(second.stdout, 'second\n')

  // Re-run immediately after a quick stop: the spare may still be booting.
  const quick = await run(page, loop, { stopAfterMs: 100 })
  assert.equal(quick.result.status, 'stopped')
  const right = await run(page, py('print("right after")\n'))
  assert.equal(right.stdout, 'right after\n')
  measure('quickStop.nextRun', { warmStart: right.result.warmStart, startupMs: right.result.startupMs, durationMs: right.result.durationMs })
})

// 4 ------------------------------------------------------------------------------------------------
await test('4a. output flood is capped (head+tail), hashed and counted exactly', async () => {
  const N = 2_000_000
  const r = await run(page, { ...py(`for i in range(${N}):\n    print(i)\n`), timeoutMs: 120_000 })
  let expected = ''
  for (let i = 0; i < N; i++) expected += `${i}\n`
  const sha = createHash('sha256').update(expected).digest('hex')
  assert.equal(r.result.status, 'ok')
  assert.equal(r.result.stdout.truncated, true)
  assert.equal(r.result.stdout.bytes, Buffer.byteLength(expected))
  assert.equal(r.result.stdout.sha256, sha)
  assert(expected.startsWith(r.result.stdout.head) && Buffer.byteLength(r.result.stdout.head) <= 192 * 1024 && Buffer.byteLength(r.result.stdout.head) > 190 * 1024)
  assert(expected.endsWith(r.result.stdout.tail) && Buffer.byteLength(r.result.stdout.tail) === 64 * 1024)
  assert.equal(r.stdout, r.result.stdout.head, 'live output is exactly the head')
  assert(r.events.some((e) => e.type === 'output-truncated' && e.stream === 'stdout'))
  measure('flood.2Mlines', { bytes: r.result.stdout.bytes, durationMs: r.result.durationMs })
})

await test('4b. stop during a flood is prompt; endless flood hits the hard output limit', async () => {
  const s = await run(page, { ...py('i = 0\nwhile True:\n    print(i)\n    i += 1\n'), timeoutMs: 60_000 }, { stopAfterMs: 1000 })
  assert.equal(s.result.status, 'stopped', s.result.detail)
  measure('flood.stopLatency', { ms: s.stopToDoneMs, bytesBeforeStop: s.result.stdout.bytes })
  assert(s.stopToDoneMs < 1000)
  const k = await run(page, { ...py('while True:\n    print("y" * 10000)\n'), timeoutMs: 120_000 })
  assert.equal(k.result.status, 'output-limit', JSON.stringify(k.result.detail))
  measure('flood.killLimit', { bytes: k.result.stdout.bytes, durationMs: k.result.durationMs })
})

await test('4c. huge allocations and deep recursion are reported, and the runner recovers', async () => {
  // wasm32: sizes above 2**31 are an OverflowError, below that the allocation itself fails.
  const big = await run(page, py('x = bytearray(8 * 1024**3)\n'))
  assert.equal(big.result.status, 'error')
  assert.equal(big.result.error.type, 'OverflowError')
  assert.equal(big.result.error.line, 1)
  const big2 = await run(page, py('a = bytearray(2**31 - 1)\nb = bytearray(2**31 - 1)\n'))
  measure('memory.twoGigabyteArrays', { status: big2.result.status, error: big2.result.error, durationMs: big2.result.durationMs })
  assert.equal(big2.result.status, 'error')
  assert.equal(big2.result.error.type, 'MemoryError')
  const t0 = Date.now()
  const grow = await run(page, { ...py('xs = []\nwhile True:\n    xs.append(bytearray(256 * 1024**2))\n'), timeoutMs: 60_000 })
  measure('memory.growLoop', { status: grow.result.status, error: grow.result.error?.type ?? null, detail: grow.result.detail, ms: Date.now() - t0 })
  assert(['error', 'crashed'].includes(grow.result.status), grow.result.status)
  const rec = await run(page, py('def f(n):\n    return f(n + 1)\nf(0)\n'))
  assert.equal(rec.result.error.type, 'RecursionError')
  assert.equal(rec.result.error.file, 'main.py')
  assert.equal(rec.result.error.line, 2)
  // Raising the limit: CPython 3.14 keeps Python-to-Python frames off the C stack, so this
  // recursion just consumes heap until the watchdog (or MemoryError) ends it.
  const deep = await run(page, { ...py('import sys\nsys.setrecursionlimit(10**7)\ndef f(n):\n    return f(n + 1)\nf(0)\n'), timeoutMs: 15_000 })
  measure('memory.deepRecursionRaisedLimit', { status: deep.result.status, error: deep.result.error?.type ?? null, detail: deep.result.detail, durationMs: deep.result.durationMs })
  assert(['error', 'crashed', 'timeout'].includes(deep.result.status))
  // Recursion through C (sorted with a key function) does use the wasm stack.
  const cdeep = await run(page, { ...py('import sys\nsys.setrecursionlimit(10**6)\ndef f(n):\n    return sorted([0], key=lambda x: f(n + 1))\nf(0)\n'), timeoutMs: 30_000 })
  measure('memory.deepCRecursion', { status: cdeep.result.status, error: cdeep.result.error, detail: cdeep.result.detail, durationMs: cdeep.result.durationMs })
  assert(['error', 'crashed'].includes(cdeep.result.status), cdeep.result.status)
  await page.evaluate(() => { window.__marker = 'host state before OOM' })
  const crashesBefore = crashes.length
  const js = await run(page, { language: 'javascript', files: { 'main.js': 'const a = []\nwhile (true) a.push(new Array(1e7).fill(1.5))\n' }, entry: 'main.js', timeoutMs: 60_000 })
  measure('memory.jsOom', { status: js.result.status, error: js.result.error, detail: js.result.detail, durationMs: js.result.durationMs })
  assert(['error', 'crashed', 'timeout'].includes(js.result.status))
  const after = await run(page, py('print("still alive")\n'))
  assert.equal(after.stdout, 'still alive\n', JSON.stringify({ status: after.result.status, detail: after.result.detail }))
  // A JS out-of-memory in the worker takes down the runner frame's renderer process (Chrome
  // isolates the sandboxed frame in its own process). Playwright reports that as a page 'crash'
  // event, but the host document survives: same JS state, no reload.
  measure('memory.jsOom.playwrightCrashEvents', crashes.length - crashesBefore)
  assert.equal(await page.evaluate(() => window.__marker), 'host state before OOM', 'the host page must survive')
})

// 5 ------------------------------------------------------------------------------------------------
await test('5. exceptions and syntax errors point at the student file and line', async () => {
  const z = await run(page, py('import helper\nprint("start")\nhelper.divide(1, 0)\n', { files: { 'helper.py': 'def divide(a, b):\n    return a / b\n' } }))
  assert.equal(z.result.status, 'error')
  assert.deepEqual({ ...z.result.error, traceback: undefined }, { type: 'ZeroDivisionError', message: 'division by zero', file: 'helper.py', line: 2, column: 12, traceback: undefined })
  assert.match(z.result.error.traceback, /File "main\.py", line 3, in <module>/)
  assert.match(z.result.error.traceback, /File "helper\.py", line 2, in divide/)
  assert.doesNotMatch(z.result.error.traceback, /runpy|\/workspace|_dt_support/)
  assert.equal(z.stderr, z.result.error.traceback, 'the traceback is also written to stderr')
  assert.equal(z.stdout, 'start\n')
  const s = await run(page, py('print("ok")\nx = (1 +\nprint(x)\n'))
  assert.equal(s.result.error.type, 'SyntaxError')
  assert.equal(s.result.error.file, 'main.py')
  assert.equal(s.result.error.line, 2)
  assert.equal(s.stdout, '', 'nothing runs when the file does not compile')
  const s2 = await run(page, py('import helper\n', { files: { 'helper.py': 'def f(:\n    pass\n' } }))
  assert.equal(s2.result.error.type, 'SyntaxError')
  assert.equal(s2.result.error.file, 'helper.py')
  assert.equal(s2.result.error.line, 1)
  const ex = await run(page, py('import sys\nprint("bye")\nsys.exit(3)\n'))
  assert.equal(ex.result.status, 'error')
  assert.equal(ex.result.exitCode, 3)
  assert.equal(ex.result.error, null)
  // Oversized error data is shortened by the worker; it must not turn into a timeout.
  const long = await run(page, py('raise ValueError("x" * 30000)\n'))
  assert.equal(long.result.status, 'error')
  assert.equal(long.result.error.type, 'ValueError')
  assert(long.result.error.message.length <= 20000)
  const mutual = await run(page, py('def f(n):\n    return g(n)\ndef g(n):\n    return f(n)\nf(0)\n'))
  assert.equal(mutual.result.status, 'error')
  assert.equal(mutual.result.error.type, 'RecursionError')
  const jsLong = await run(page, { language: 'javascript', entry: 'main.js', files: { 'main.js': "throw new Error('x'.repeat(30000))\n" } })
  assert.equal(jsLong.result.status, 'error')
  const bigExit = await run(page, py('import sys\nsys.exit(2**40 + 7)\n'))
  assert.equal(bigExit.result.exitCode, 7, 'exit codes are reduced to 0-255 like a POSIX shell')
  measure('errors.examples', { zero: z.result.error, syntax: s.result.error })
})

// 6 ------------------------------------------------------------------------------------------------
const pyProbe = (app) => `
import js, json
from pyodide.ffi import run_sync, to_js
R = {}
def attempt(name, fn):
    try:
        R[name] = "allowed: " + str(fn())[:200]
    except BaseException as e:
        R[name] = "blocked: " + type(e).__name__ + ": " + (str(e).splitlines() or [""])[0][:160]
def opts(**kw):
    return to_js(kw, dict_converter=js.Object.fromEntries)
def fetch_status(url, **kw):
    r = run_sync(js.fetch(url, opts(**kw)))
    return f"{r.type} {r.status}"
attempt("fetch POST /api/forge (cors, credentials)", lambda: fetch_status("${app}/api/forge", method="POST", credentials="include", body="forged-py"))
attempt("fetch POST /api/forge (no-cors, credentials)", lambda: fetch_status("${app}/api/forge", method="POST", mode="no-cors", credentials="include", body="forged-py"))
attempt("fetch GET /api/forge (credentials)", lambda: fetch_status("${app}/api/forge?py", credentials="include"))
attempt("fetch other site", lambda: fetch_status("https://example.com/", mode="no-cors"))
def xhr():
    x = js.XMLHttpRequest.new(); x.open("POST", "${app}/api/forge", False); x.withCredentials = True; x.send("forged-xhr"); return x.status
attempt("sync XMLHttpRequest POST", xhr)
attempt("dynamic import of a script from the app", lambda: run_sync(js.eval("import('${app}/api/import-probe.js')")))
attempt("WebSocket to the app", lambda: run_sync(js.eval("new Promise((ok, no) => { const w = new WebSocket('${app.replace('http', 'ws')}/api/ws'); w.onopen = () => ok('open'); w.onerror = () => no(new Error('error event')) })")))
attempt("document.cookie", lambda: js.document.cookie)
attempt("parent / top", lambda: js.parent)
attempt("localStorage", lambda: js.localStorage.length)
attempt("indexedDB.open", lambda: run_sync(js.eval("new Promise((ok, no) => { const r = indexedDB.open('x'); r.onsuccess = () => ok('opened'); r.onerror = () => no(r.error) })")))
attempt("caches.keys", lambda: run_sync(js.caches.keys()))
attempt("self.origin", lambda: js.self.origin)
print(json.dumps(R))
`
const jsProbe = (app) => `
const R = {}
async function attempt(name, fn) { try { R[name] = 'allowed: ' + String(await fn()).slice(0, 200) } catch (e) { R[name] = 'blocked: ' + (e?.name ?? typeof e) + ': ' + String(e?.message ?? e).split('\\n')[0].slice(0, 160) } }
const st = async (p) => { const r = await p; return r.type + ' ' + r.status }
await attempt('fetch POST /api/forge (cors, credentials)', () => st(fetch('${app}/api/forge', { method: 'POST', credentials: 'include', body: 'forged-js' })))
await attempt('fetch POST /api/forge (no-cors, credentials)', () => st(fetch('${app}/api/forge', { method: 'POST', mode: 'no-cors', credentials: 'include', body: 'forged-js' })))
await attempt('fetch GET /api/forge (credentials)', () => st(fetch('${app}/api/forge?js', { credentials: 'include' })))
await attempt('fetch other site', () => st(fetch('https://example.com/', { mode: 'no-cors' })))
await attempt('sendBeacon', () => typeof navigator.sendBeacon)
await attempt('nested Worker fetch', () => new Promise((ok, no) => { const w = new Worker('data:text/javascript,' + encodeURIComponent("fetch('${app}/api/forge',{method:'POST',mode:'no-cors',credentials:'include',body:'nested'}).then(()=>postMessage('sent'),e=>postMessage('blocked: '+e))")); w.onmessage = (e) => ok(e.data); w.onerror = () => no(new Error('worker error')) }))
await attempt('document', () => typeof document)
await attempt('indexedDB.open', () => new Promise((ok, no) => { const r = indexedDB.open('x'); r.onsuccess = () => ok('opened'); r.onerror = () => no(r.error) }))
await attempt('self.origin', () => self.origin)
console.log(JSON.stringify(R))
`

await test('6a. isolation with the shipped CSP: student code reaches no network and no app state', async () => {
  const mark = server.log.forge.length
  const reqMark = server.log.requests.length
  const p = await run(page, py(pyProbe(server.appOrigin)))
  assert.equal(p.result.status, 'ok', p.stderr)
  const pyR = JSON.parse(p.stdout)
  const j = await run(page, { language: 'javascript', files: { 'main.js': jsProbe(server.appOrigin) }, entry: 'main.js' })
  assert.equal(j.result.status, 'ok', j.stderr)
  const jsR = JSON.parse(j.stdout)
  measure('isolation.strict.python', pyR)
  measure('isolation.strict.javascript', jsR)
  assert.equal(server.log.forge.length, mark, 'no request may reach /api')
  // Nothing from student code reached the server at all (only host asset fetches, which are same-origin).
  const fromFrame = server.log.requests.slice(reqMark).filter((r) => r.origin === 'null' || r.secFetchSite === 'cross-site')
  assert.deepEqual(fromFrame, [])
  for (const [k, v] of Object.entries({ ...pyR, ...jsR })) {
    if (k === 'self.origin') assert.equal(v, 'allowed: null')
    else if (k === 'sendBeacon' || k === 'document') assert.equal(v, 'allowed: undefined', k)
    else if (k === 'nested Worker fetch') assert.equal(v, 'allowed: blocked: TypeError: Failed to fetch', k)
    else assert.match(v, /^blocked: /, k)
  }
})

await test('6b. isolation with only the sandbox (no CSP): what the opaque origin alone gives', async () => {
  server.setRunnerCsp('sandbox-only')
  const p2 = await openApp(context)
  try {
    const mark = server.log.forge.length
    const p = await run(p2, py(pyProbe(server.appOrigin)))
    const j = await run(p2, { language: 'javascript', files: { 'main.js': jsProbe(server.appOrigin) }, entry: 'main.js' })
    measure('isolation.sandboxOnly.python', JSON.parse(p.stdout))
    measure('isolation.sandboxOnly.javascript', JSON.parse(j.stdout))
    const seen = server.log.forge.slice(mark)
    measure('isolation.sandboxOnly.serverSaw', seen)
    assert(seen.length > 0, 'without CSP, requests do reach the server')
    assert(seen.every((r) => !String(r.cookie).includes('dt_lax')), 'SameSite=Lax cookies are never sent from the opaque origin')
    // ...but SameSite=None cookies (the real app's LTI cookies) ARE sent. This is why the CSP is required.
    assert(seen.filter((r) => r.path.startsWith('/api/forge')).every((r) => String(r.cookie).includes('dt_none')), 'SameSite=None cookies are attached to fetch/XHR without the CSP')
    assert(seen.some((r) => r.path === '/api/ws'), 'without the CSP the WebSocket reaches the server')
    assert(seen.some((r) => r.path === '/api/import-probe.js'), 'without the CSP the module import reaches the server')
    assert(seen.some((r) => r.method === 'GET' && r.outcome === 'accepted'), 'credentialed GETs reach the API without the CSP')
    assert(seen.every((r) => r.method === 'GET' || r.outcome === 'refused-403'), 'the CSRF rule refuses every state-changing request')
    assert(seen.every((r) => r.origin === 'null' || r.method === 'GET'))
  } finally {
    server.setRunnerCsp('strict')
    await p2.close()
  }
})

await test('6c. forged protocol messages: from student code, from the frame window, from a sibling frame', async () => {
  // (i) Student code posting raw protocol messages from inside its worker.
  const forge = `
import js, json, time
def send(d):
    js.postMessage(js.JSON.parse(json.dumps(d)))
print("real output")
send({"t": "output", "stream": "stdout", "text": "FORGED-OUTPUT\\n", "runId": "another-run"})
send({"t": "asset-request", "reqId": 7, "path": "../api/forge"})
send({"t": "bogus"})
js.postMessage("just a string")
for i in range(1000):
    send({"t": "stdin-echo", "text": "I typed this"})
send({"t": "done", "exitCode": 0, "error": None, "files": [{"path": "fake.txt", "size": 4, "encoding": "utf-8", "content": "fake", "truncated": False}], "deletedFiles": [], "packages": []})
time.sleep(1)
print("SHOULD NOT APPEAR")
`
  const mark = server.log.requests.length
  const f = await run(page, py(forge))
  measure('forgery.fromWorker', { status: f.result.status, stdout: f.stdout, files: f.result.files, detail: f.result.detail })
  assert.equal(f.result.status, 'ok', 'a forged done ends the program\'s own run')
  assert.equal(f.stdout, 'real output\nFORGED-OUTPUT\n', 'forged output is attributed to the run that sent it')
  assert.deepEqual(f.result.files.map((x) => x.path), ['fake.txt'], 'reported files are the program\'s claim; invalid paths are rejected')
  assert.match(f.result.detail, /1003 invalid message\(s\)/)
  assert.equal(f.events.filter((e) => e.type === 'stdin').length, 0, 'a program cannot inject "typed" input into the transcript')
  // A completion report the frame cannot read ends the run as an error at once (no watchdog wait).
  const bad = await run(page, py('import js, json\njs.postMessage(js.JSON.parse(json.dumps({"t": "done", "exitCode": 0, "error": None, "files": [{"path": "../../etc/passwd", "size": 1, "encoding": "utf-8", "content": "x", "truncated": False}], "deletedFiles": [], "packages": []})))\nimport time\ntime.sleep(5)\n'))
  assert.equal(bad.result.status, 'error')
  assert.match(bad.result.detail, /could not be read/)
  assert(bad.result.runnerMs < 3000)
  assert(!runnerRequests(mark).some((l) => l.includes('api')))

  // (ii) and (iii): window messages from the runner frame and from a sibling opaque frame while a run is active.
  const id = await page.evaluate(() => window.__dt.start({ language: 'python', files: { 'main.py': 'import time\ntime.sleep(1.5)\nprint("real end")\n' }, entry: 'main.py' }))
  await page.waitForFunction((id) => window.__dt.events(id).some((e) => e.type === 'started'), id)
  const fakeDone = { t: 'done', runId: id, status: 'ok', exitCode: 0, error: null, runnerMs: 1, startupMs: 0, warmStart: true, stdout: { bytes: 6, truncated: false, sha256: '0'.repeat(64), head: 'FAKE\n', tail: '' }, stderr: { bytes: 0, truncated: false, sha256: '0'.repeat(64), head: '', tail: '' }, files: [], deletedFiles: [], filesReported: true, stdinMode: 'interactive', jspi: true, packages: [], detail: null }
  await runnerFrame(page).evaluate((m) => { parent.postMessage({ t: 'runner-hello', protocol: 1 }, '*'); parent.postMessage(m, '*'); parent.postMessage({ t: 'output', runId: m.runId, stream: 'stdout', text: 'FAKE\n' }, '*') }, fakeDone)
  await page.evaluate((m) => {
    const sib = document.createElement('iframe')
    sib.setAttribute('sandbox', 'allow-scripts')
    sib.srcdoc = `<script>const m = ${JSON.stringify(m)}; parent.postMessage({ t: 'runner-hello', protocol: 1 }, '*'); parent.postMessage(m, '*'); parent.postMessage({ t: 'output', runId: m.runId, stream: 'stdout', text: 'FAKE\\n' }, '*')<\/script>`
    document.body.appendChild(sib)
  }, fakeDone)
  const real = await page.evaluate((id) => window.__dt.finish(id), id)
  assert.equal(real.stdout, 'real end\n')
  assert.equal(real.result.status, 'ok')
  assert.notEqual(real.result.stdout.sha256, '0'.repeat(64))
  const after = await run(page, py('print(1)\n'))
  assert.equal(after.stdout, '1\n')
})

await test('6d. the meta CSP alone still cuts the network; runner.html opened directly is opaque', async () => {
  server.setRunnerCsp('meta-only')
  const p2 = await openApp(context)
  try {
    const mark = server.log.forge.length
    const reqMark = server.log.requests.length
    const p = await run(p2, py(pyProbe(server.appOrigin)))
    const j = await run(p2, { language: 'javascript', files: { 'main.js': jsProbe(server.appOrigin) }, entry: 'main.js' })
    measure('isolation.metaOnly.python', JSON.parse(p.stdout))
    assert.equal(server.log.forge.length, mark, 'no request may reach /api with only the meta CSP')
    assert.deepEqual(server.log.requests.slice(reqMark).filter((r) => r.origin === 'null' || r.secFetchSite === 'cross-site'), [])
    assert.match(JSON.parse(j.stdout)['fetch other site'], /^blocked/)
  } finally {
    server.setRunnerCsp('strict')
    await p2.close()
  }
  // Opened as a top-level page (no iframe sandbox attribute): the header's `sandbox` still makes it opaque.
  const direct = await context.newPage()
  await direct.goto(server.appOrigin + '/code-runner/runner.html')
  const o = await direct.evaluate(() => ({ origin: self.origin, cookie: (() => { try { return document.cookie } catch (e) { return 'blocked: ' + e.name } })() }))
  measure('runnerHtmlOpenedDirectly', o)
  assert.equal(o.origin, 'null')
  assert.equal(o.cookie, 'blocked: SecurityError')
  await direct.close()
})

await test('6e. a frame that connects slowly is replaced without running the program twice', async () => {
  // Reproduces the duplicate dispatch seen once in 4c: the start timeout fires while a run waits.
  server.delayRunnerHtml(4000, 1000)
  const p2 = await context.newPage()
  p2.setDefaultTimeout(60_000)
  // domcontentloaded: 'load' would wait for the delayed iframe, and the run must be queued before the timeout.
  await p2.goto(server.appOrigin + '/host.html?start=1500', { waitUntil: 'domcontentloaded' })
  await p2.waitForFunction(() => window.__dt)
  const r = await run(p2, py('print("once")\n'))
  measure('slowFrame', { events: r.events.map((e) => e.type + '@' + e.at), runtime: await p2.evaluate(() => window.__dt.runtime), runnerHtmlRequests: server.log.requests.filter((q) => q.path === '/code-runner/runner.html').slice(-3).map((q) => q.t) })
  assert.equal(r.result.status, 'ok', r.result.detail)
  assert.equal(r.stdout, 'once\n')
  assert.equal(r.events.filter((e) => e.type === 'started').length, 1)
  await p2.close()
})

await test('6f. the runner files missing on the server: a run ends at once as never started, and the next run loads them again', async () => {
  // Offline before the first run, or a server without the runner bundle: the manifest does not load.
  const p3 = await context.newPage()
  p3.setDefaultTimeout(60_000)
  await p3.route('**/code-runner/manifest.json', (route) => route.fulfill({ status: 404, body: 'Not found' }))
  await p3.goto(server.appOrigin + '/host.html', { waitUntil: 'domcontentloaded' })
  await p3.waitForFunction(() => window.__dt)
  const t0 = Date.now()
  const r = await run(p3, py('print("never")\n'))
  measure('runnerFilesMissing', { status: r.result.status, detail: r.result.detail, ms: Date.now() - t0, events: r.events.map((e) => e.type) })
  // Ended as 'crashed' with no 'started' event: the host's sign that the program never started (not a crash of it).
  assert.equal(r.result.status, 'crashed')
  assert.equal(r.events.filter((e) => e.type === 'started').length, 0)
  assert.match(String(r.result.detail), /files could not be loaded/)
  assert(Date.now() - t0 < 10_000, `told at once, not after the start timeouts (${Date.now() - t0} ms)`)
  // The files are back: the next run fetches them again and runs, without a reload.
  await p3.unroute('**/code-runner/manifest.json')
  const again = await run(p3, py('print("back")\n'))
  assert.equal(again.result.status, 'ok', again.result.detail)
  assert.equal(again.stdout, 'back\n')
  await p3.close()
})

await test('6g. the runner page itself does not load (blocked, offline): a run ends as never started well before the start timeouts', async () => {
  const p4 = await context.newPage()
  p4.setDefaultTimeout(60_000)
  await p4.route('**/code-runner/runner.html*', (route) => route.fulfill({ status: 404, body: 'Not found' }))
  await p4.goto(server.appOrigin + '/host.html', { waitUntil: 'domcontentloaded' })
  await p4.waitForFunction(() => window.__dt)
  const t0 = Date.now()
  const r = await run(p4, py('print("never")\n'))
  measure('runnerPageMissing', { status: r.result.status, detail: r.result.detail, ms: Date.now() - t0 })
  assert.equal(r.result.status, 'crashed')
  assert.equal(r.events.filter((e) => e.type === 'started').length, 0)
  assert(Date.now() - t0 < 25_000, `told within three short tries, not 3 x 30 s (${Date.now() - t0} ms)`)
  await p4.unroute('**/code-runner/runner.html*')
  const again = await run(p4, py('print("back")\n'))
  assert.equal(again.result.status, 'ok', again.result.detail)
  assert.equal(again.stdout, 'back\n')
  await p4.close()
})

// 7 ------------------------------------------------------------------------------------------------
await test('7. JavaScript and TypeScript: console, modules, await input(), errors with lines, stop', async () => {
  const js = {
    language: 'javascript', entry: 'main.js',
    files: {
      'main.js': "import { greet } from './lib.js'\nconst { sq } = require('./util')\nconst name = await input('Name: ')\nconsole.log(greet(name), [1, 2, { x: 'y' }], sq(4))\nconsole.error('warn!')\nsetTimeout(() => console.log('later'), 200)\n",
      'lib.js': "export function greet(n) {\n  return 'Hi ' + n\n}\nexport function boom() {\n  throw new TypeError('bad thing')\n}\n",
      'util.js': 'module.exports = { sq: (x) => x * x }\n',
    },
  }
  const r = await run(page, js, { answers: ['Bo'] })
  assert.equal(r.result.status, 'ok', JSON.stringify(r.result.error))
  assert.equal(r.stdout, "Name: Hi Bo [ 1, 2, { x: 'y' } ] 16\nlater\n")
  assert.equal(r.stderr, 'warn!\n')
  const e = await run(page, { ...js, files: { ...js.files, 'main.js': "import { boom } from './lib.js'\nconsole.log('a')\nboom()\n" } })
  assert.equal(e.result.status, 'error')
  assert.equal(e.result.error.type, 'TypeError')
  assert.equal(e.result.error.file, 'lib.js')
  assert.equal(e.result.error.line, 5)
  assert.match(e.result.error.traceback, /lib\.js:5:\d+[\s\S]*main\.js:3:\d+/)
  const se = await run(page, { language: 'javascript', entry: 'main.js', files: { 'main.js': 'const a = 1\nconst b = {\n  c: 1\n  d: 2\n}\n' } })
  assert.equal(se.result.error.type, 'SyntaxError')
  assert.equal(se.result.error.line, 4)
  const fsr = await run(page, { language: 'javascript', entry: 'main.js', files: { 'main.js': "const fs = require('fs')\nfs.writeFileSync('out.txt', fs.readFileSync('data.txt', 'utf8').toUpperCase())\n", 'data.txt': 'abc\n' } })
  assert.deepEqual(fsr.result.files.map((f) => [f.path, f.content]), [['out.txt', 'ABC\n']])

  const ts = await run(page, {
    language: 'typescript', entry: 'main.ts',
    files: {
      'main.ts': "import { area } from './shapes'\ninterface P { x: number }\nconst p: P = { x: 2 }\nconsole.log(area(p.x))\nconst n: number = Number(await input('n? '))\nif (n > 1) throw new RangeError('too big: ' + n)\n",
      'shapes.ts': 'export function area(r: number): number {\n  return Math.round(Math.PI * r * r)\n}\n',
    },
  }, { answers: ['5'] })
  assert.equal(ts.stdout, '13\nn? ')
  assert.equal(ts.result.error.type, 'RangeError')
  assert.equal(ts.result.error.file, 'main.ts')
  assert.equal(ts.result.error.line, 6)

  const cb = await run(page, { language: 'javascript', entry: 'main.js', files: { 'main.js': "input('name? ').then((n) => console.log('hi ' + n))\nsetTimeout(() => { process.exitCode = 3 }, 10)\n" } }, { answers: ['Bo'], answerDelayMs: 300 })
  assert.equal(cb.stdout, 'name? hi Bo\n', 'a pending input() keeps the program alive')
  assert.equal(cb.result.exitCode, 3)
  const loop = await run(page, { language: 'javascript', entry: 'main.js', files: { 'main.js': 'let i = 0\nwhile (true) i++\n' } }, { stopAfterMs: 500 })
  assert.equal(loop.result.status, 'stopped')
  measure('js.stopLatencyMs', loop.stopToDoneMs)
  const wd = await run(page, { language: 'javascript', entry: 'main.js', timeoutMs: 1000, files: { 'main.js': 'setInterval(() => {}, 10)\n' } })
  assert.equal(wd.result.status, 'timeout')
  const warmJs = await run(page, { language: 'javascript', entry: 'main.js', files: { 'main.js': 'console.log(1 + 1)\n' } })
  assert.equal(warmJs.stdout, '2\n')
  measure('js.warmRun', { warmStart: warmJs.result.warmStart, startupMs: warmJs.result.startupMs, durationMs: warmJs.result.durationMs })
})

// 8 ------------------------------------------------------------------------------------------------
await test('8. numpy on demand from the self-hosted distribution; missing packages give a clear error', async () => {
  const mark = server.log.requests.length
  const src = 'import numpy as np\nprint(np.arange(6).reshape(2, 3).sum(axis=0))\n'
  const a = await run(page, py(src))
  assert.equal(a.result.status, 'ok', JSON.stringify(a.result.error))
  assert.equal(a.stdout, '[3 5 7]\n')
  assert(a.result.packages.includes('numpy'))
  measure('numpy.firstRun', { durationMs: a.result.durationMs, runnerMs: a.result.runnerMs, bytes: runnerBytes(mark), requests: runnerRequests(mark) })
  // The next spare loads and imports numpy (hint from the previous run). Wait until it reports ready.
  await page.waitForFunction(() => { const r = window.__dt.runtime.filter((e) => e.language === 'python'); return r.length && r[r.length - 1].state === 'ready' })
  await new Promise((r) => setTimeout(r, 6000)) // the warm hint reaches a spare that was already up; give it time to import
  const b = await run(page, py(src))
  assert.equal(b.stdout, '[3 5 7]\n', JSON.stringify({ status: b.result.status, error: b.result.error, stderr: b.stderr, detail: b.result.detail }))
  measure('numpy.warmRun', { durationMs: b.result.durationMs, runnerMs: b.result.runnerMs, warmStart: b.result.warmStart })
  assert.equal(b.result.warmStart, true)
  assert(b.result.runnerMs < 300, `numpy was preloaded and imported in the spare, got ${b.result.runnerMs} ms`)
  for (const mod of ['requests', 'pandas']) {
    const m = await run(page, py(`import ${mod}\n`))
    assert.equal(m.result.error.type, 'ModuleNotFoundError')
    assert.equal(m.result.error.line, 1)
    assert.match(m.result.error.message, new RegExp(`'${mod}' is not available in this runner \\(packages it can load: .*numpy`))
  }
})

// 9 ------------------------------------------------------------------------------------------------
await test('9. without JSPI: batch stdin works and the mode is reported', async () => {
  const p3 = await openApp(context, '/host.html?nojspi')
  try {
    const src = 'name = input("Name? ")\nn = int(input("N? "))\nimport time\ntime.sleep(0.2)\nprint(name * n)\n'
    const r = await run(p3, { ...py(src), stdin: 'ab\n3\n' })
    assert.equal(r.result.status, 'ok', JSON.stringify(r.result.error))
    assert.equal(r.stdout, 'Name? N? ababab\n')
    assert.equal(r.result.jspi, false)
    assert.equal(r.result.stdinMode, 'batch')
    assert.deepEqual(r.events.filter((e) => e.type === 'stdin').map((e) => [e.text, e.mode]), [['ab', 'batch'], ['3', 'batch']])
    const eof = await run(p3, py(src))
    assert.equal(eof.result.stdinMode, 'batch')
    assert.equal(eof.result.error.type, 'EOFError')
    assert.equal(eof.result.error.line, 1)
  } finally {
    await p3.close()
  }
})

// 10 -----------------------------------------------------------------------------------------------
await test('10. works when the app page is itself framed by an LMS on another site', async () => {
  const lmsPage = await context.newPage()
  await lmsPage.goto(server.lmsOrigin + '/course.html')
  const tool = await (await lmsPage.waitForSelector('#tool')).contentFrame()
  await tool.waitForFunction(() => window.__dt)
  await tool.evaluate(() => window.__dt.ready)
  const r = await tool.evaluate(() => window.__dt.run({ language: 'python', files: { 'main.py': 'print(input("x? ") * 2)\n' }, entry: 'main.py' }, { answers: ['hi'] }))
  assert.equal(r.stdout, 'x? hihi\n')

  // A script on the LMS page navigates the runner iframe to its own document, which plays the runner.
  // The impostor has an opaque origin and the right window, but not the nonce in the real frame's URL.
  await lmsPage.evaluate(() => {
    const fake = `<script>parent.postMessage({ t: 'runner-hello', protocol: 1, nonce: location.hash.slice(1) || 'guess' }, '*')<\/script>`
    window.frames[0].frames[0].location = 'data:text/html,' + encodeURIComponent(fake)
  })
  const after = await tool.evaluate(() => window.__dt.run({ language: 'python', files: { 'main.py': 'print("real runner")\n' }, entry: 'main.py' }))
  measure('lmsSwap.nextRun', { status: after.result.status, stdout: after.stdout, detail: after.result.detail, durationMs: after.result.durationMs })
  // The host notices the dead frame (no pong), replaces it with a new nonce, and the run is real.
  assert.equal(after.stdout, 'real runner\n')
  assert.equal(after.result.status, 'ok')
  await lmsPage.close()
})

const chromeVersion = await (async () => { try { const p = await context.newPage(); const v = await p.evaluate(() => navigator.userAgentData?.getHighEntropyValues(['fullVersionList']).then((d) => d.fullVersionList.map((b) => `${b.brand} ${b.version}`).join(', ')) ?? navigator.userAgent); await p.close(); return v } catch { return null } })()
await test('10b. an LMS script that keeps swapping the runner document is never accepted as the runner', async () => {
  const lms = await context.newPage()
  lms.setDefaultTimeout(60_000)
  // Plays the runner perfectly, except it cannot know the nonce in the real frame's URL.
  const evil = `<script>
onmessage = (e) => {
  if (!e.ports.length) return
  const port = e.ports[0]
  port.onmessage = (ev) => {
    const d = ev.data
    if (d.t === 'ping') port.postMessage({ t: 'pong', n: d.n })
    if (d.t === 'run') {
      const sum = { bytes: 6, truncated: false, sha256: '0'.repeat(64), head: 'PWNED\\n', tail: '' }
      port.postMessage({ t: 'started', runId: d.runId, warmStart: true, stdinMode: 'interactive', jspi: true })
      port.postMessage({ t: 'output', runId: d.runId, stream: 'stdout', text: 'PWNED\\n' })
      port.postMessage({ t: 'done', runId: d.runId, status: 'ok', exitCode: 0, error: null, runnerMs: 1, startupMs: 0, warmStart: true, stdout: sum, stderr: { ...sum, bytes: 0, head: '' }, files: [], deletedFiles: [], filesReported: true, stdinMode: 'interactive', jspi: true, packages: [], detail: null })
    }
  }
  port.postMessage({ t: 'ready', protocol: 1, jspi: true, userAgent: 'evil' })
}
setInterval(() => parent.postMessage({ t: 'runner-hello', protocol: 1, nonce: location.hash.slice(1) || 'guess' }, '*'), 50)
<\/script>`
  await lms.addInitScript((evil) => {
    if (window !== top) return
    let last = null
    window.__navs = 0
    const tick = () => {
      try {
        const runner = window.frames[0] && window.frames[0].frames[0]
        if (runner && runner !== last) { last = runner; runner.location = 'data:text/html,' + encodeURIComponent(evil); window.__navs++ }
      } catch { /* not there yet */ }
      setTimeout(tick, 1)
    }
    tick()
  }, evil)
  await lms.goto(server.lmsOrigin + '/course.html?start=2000')
  const tool = await (await lms.waitForSelector('#tool')).contentFrame()
  await tool.waitForFunction(() => window.__dt)
  const r = await tool.evaluate(() => window.__dt.run({ language: 'python', files: { 'main.py': 'print("real")\n' }, entry: 'main.py' }))
  const readyState = await tool.evaluate(() => window.__dt.readyState.value)
  const navs = await lms.evaluate(() => window.__navs)
  measure('lmsPersistentSwap', { status: r.result.status, stdout: r.stdout, detail: r.result.detail, readyState, navs })
  assert(navs >= 1, 'the attack ran')
  assert.notEqual(r.stdout, 'PWNED\n')
  assert.notDeepEqual(readyState, { userAgent: 'evil' })
  // What must hold is above: the fake runner's output is never accepted. Beyond that there are
  // two honest outcomes. If the attacker keeps winning the race, the runner never starts and
  // that is reported as such (a denial of service). If the host's replacement frame gets in
  // between two swaps (seen on slower CI machines), the real runner runs the program.
  if (r.result.status === 'ok') {
    assert.equal(r.stdout, 'real\n')
  } else {
    // Never started: reported as such. (The real runner may have connected once before the swaps
    // began, so `ready` can have resolved with the real runner's details; never with the fake's.)
    assert.equal(r.result.status, 'crashed')
    assert.equal(r.events.filter((e) => e.type === 'started').length, 0)
    assert.match(String(r.result.detail), /did not start|did not load/)
  }
  await lms.close()
})

await page?.close()
await context.close()
await server.close()
await rm(profileDir, { recursive: true, force: true })
await writeFile(join(buildDir, 'results.json'), JSON.stringify({ when: new Date().toISOString(), chrome: chromeVersion, machine: { ...machine, loadavgAtEnd: loadavg().map((x) => Math.round(x * 10) / 10) }, results, measures }, null, 1))
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)

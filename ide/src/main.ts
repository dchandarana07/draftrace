/**
 * The stand-alone workbench: /ide/ without `?attempt=`, in development and
 * test builds only (entry.ts; the production build does not include this
 * module). It wires workspace, workbench, capture and the Run surface together
 * on `window.drafttraceIdeConfig` files (set before this script runs) or a
 * sample, keeps the captured events in memory, records nothing anywhere, and
 * runs no program (Run only echoes). The workbench's own browser test
 * (ide/test/ide.browser.mjs) drives it; the test build (`--mode test`) also
 * exposes `window.drafttraceIde` (see testBridge.ts). A student's workspace is
 * session/session.ts.
 */
import { startCapture } from './capture/capture.js'
import { installEditContextProbe } from './capture/editContextProbe.js'
import type { CaptureEvent } from './capture/types.js'
import { registerRuntime } from './workbench/runtime.js'
import type { ThemeKind } from './workbench/settings.js'
import { bootWorkbench, createWorkspace } from './workbench/setup.js'
import './style.css'

export interface IdeConfig {
  files: Record<string, string>
  open?: string
  theme?: ThemeKind
  /** Name shown at the top of the file list (the workspace folder's name). Default "workspace". */
  folderName?: string
  /** Test build only: exposes direct editor APIs on window.drafttraceIde.debug, for tests that play the part of a script. */
  debugHooks?: boolean
}

const SAMPLE: IdeConfig = {
  files: {
    'main.py': 'from helper import greet\n\n\ndef main():\n    print(greet("world"))\n\n\nif __name__ == "__main__":\n    main()\n',
    'helper.py': 'def greet(name):\n    return "Hello, " + name\n',
  },
  open: 'main.py',
}

declare global {
  interface Window {
    drafttraceIdeConfig?: IdeConfig
  }
}

const config = window.drafttraceIdeConfig ?? SAMPLE
const theme: ThemeKind = config.theme ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
/** Captured events, in memory only: this page records nothing (session/session.ts records). */
const events: CaptureEvent[] = []
const t0 = performance.now()

document.documentElement.dataset.ideTheme = theme
// Nothing the student does may reach a file before capture is listening: input is refused, and
// the loading cover stays over the workbench, until then.
const refuseInput = (e: Event) => { e.preventDefault(); e.stopImmediatePropagation() }
const BLOCKED_UNTIL_READY = ['keydown', 'beforeinput', 'paste', 'drop', 'dragover', 'pointerdown', 'mousedown'] as const
for (const type of BLOCKED_UNTIL_READY) window.addEventListener(type, refuseInput, true)
installEditContextProbe() // before any editor exists, so capture sees EditContext text first
const folder = (config.folderName ?? 'workspace').replace(/[^\w .-]+/g, '-').trim() || 'workspace'
const fs = createWorkspace(config.files, `/${folder}`)
const container = document.getElementById('workbench')!
const workbench = await bootWorkbench(fs, { container, theme })
const bootMs = Math.round(performance.now() - t0)
await startCapture({ fs, onEvent: e => { events.push(e) } })

const runRequests: Array<{ path?: string }> = []
const terminalInput: string[] = []
const runtime = await registerRuntime(fs.root, ({ path, terminal, output }) => {
  runRequests.push({ path })
  output.appendLine(`Run requested for ${path ?? '(no file)'}`)
  terminal.write(`Run requested for ${path ?? '(no file)'}\n`)
})
runtime.terminal().onInput(data => {
  terminalInput.push(data)
  runtime.terminal().write(data === '\r' ? '\n' : data)
})

if (config.open) await workbench.open(config.open)

if (import.meta.env.MODE === 'test') {
  const { installTestBridge } = await import('./testBridge.js')
  await installTestBridge({ seed: config.files, events, bootMs, workbench, runtime, runRequests, terminalInput, debugHooks: !!config.debugHooks })
}

for (const type of BLOCKED_UNTIL_READY) window.removeEventListener(type, refuseInput, true)
// The files live only in this page, so leaving or reloading asks first. (The workbench's own
// "confirm before close" setting needs a host service this page does not load.)
window.addEventListener('beforeunload', e => { e.preventDefault(); e.returnValue = '' })
container.querySelector('.ide-loading')?.remove()
document.documentElement.dataset.ideReadyMs = String(Math.round(performance.now()))
document.documentElement.dataset.ideReady = 'true'

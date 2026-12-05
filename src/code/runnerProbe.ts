/**
 * Can this browser run student programs at all?
 *
 * The runner (runner/src/frame.ts) runs each program in a module worker started
 * from a data: URL inside a sandboxed, opaque-origin frame, and that worker loads
 * its code from a blob: URL it makes itself. WebKit (Safari) refuses to load a
 * blob: URL made in an opaque origin ("Not allowed to load local resource:
 * blob:null/..."), so every run there ends before the program starts. This
 * repeats exactly those steps in a throwaway sandboxed frame and reports
 * whether they work, so the student can be told before starting.
 *
 * One file for both pages that run programs: the workspace (ide/src/entry.ts,
 * which imports it from here at build time) and the record page's instructor
 * test run (TestRunNow.tsx). DOM only, no imports.
 *
 * Resolves true when it works, false when it does not, and true when the
 * probe itself cannot decide in time (the runner reports its own failures).
 */
/**
 * The browsers the coding pages name to students: those that pass the workspace's own checks
 * (the feature check in ide/index.html and this probe). The entry page (src/pages/CodeEntry.tsx)
 * and the workspace (ide/src/entry.ts, and the same words in ide/index.html, which cannot import)
 * use it, so they name the same ones. Typed input to Python programs also needs JSPI, which
 * Chrome and Microsoft Edge have; the workspace says so when a Run lacks it (runModel.ts).
 */
export const RUN_BROWSERS = 'Chrome, Microsoft Edge or Firefox'

const PAGE = `<!doctype html><script>
const boot = 'self.onmessage = async () => { try { const m = await import(URL.createObjectURL(new Blob(["export const ok = 1"], { type: "text/javascript" }))); postMessage(m.ok === 1) } catch (e) { postMessage(false) } }'
try {
  const w = new Worker('data:text/javascript,' + encodeURIComponent(boot), { type: 'module' })
  w.onmessage = (e) => parent.postMessage({ drafttraceRunnerProbe: e.data === true }, '*')
  w.onerror = () => parent.postMessage({ drafttraceRunnerProbe: false }, '*')
  w.postMessage(0)
} catch (e) { parent.postMessage({ drafttraceRunnerProbe: false }, '*') }
<\/script>`

export function canRunPrograms(timeoutMs = 4000): Promise<boolean> {
  return new Promise((resolve) => {
    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-scripts')
    frame.setAttribute('aria-hidden', 'true')
    frame.tabIndex = -1
    frame.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden'
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      removeEventListener('message', onMessage)
      clearTimeout(timer)
      frame.remove()
      resolve(ok)
    }
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frame.contentWindow) return
      const data = e.data as { drafttraceRunnerProbe?: unknown } | null
      if (data && typeof data.drafttraceRunnerProbe === 'boolean') finish(data.drafttraceRunnerProbe)
    }
    const timer = setTimeout(() => finish(true), timeoutMs)
    addEventListener('message', onMessage)
    frame.srcdoc = PAGE
    document.body.append(frame)
  })
}

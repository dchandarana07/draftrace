/** Stand-in app page for the browser test: embeds the runner exactly as the IDE would. */
import { createCodeRunner, type RunEvent, type RunHandle, type RunRequest, type RunResult, type RuntimeEvent } from '../src/client'

const params = new URLSearchParams(location.search)
const runner = createCodeRunner({
  baseUrl: '/code-runner/',
  forceBatchStdin: params.has('nojspi'),
  ...(params.has('start') ? { startTimeoutMs: Number(params.get('start')) } : {}),
})
const readyState: { value: unknown } = { value: 'pending' }
runner.ready.then((i) => { readyState.value = { userAgent: i.userAgent } }, (e: Error) => { readyState.value = `rejected: ${e.message}` })
const runtime: (RuntimeEvent & { t: number })[] = []
runner.onRuntime((e) => runtime.push({ ...e, t: Math.round(performance.now()) }))
const handles = new Map<string, RunHandle>()
const sentAt = new Map<string, number>()

interface RunOptions {
  /** Lines to type, one per input request, after `answerDelayMs`. */
  answers?: string[]
  answerDelayMs?: number
  /** Call stop() this many ms after the 'started' event. */
  stopAfterMs?: number
}

function start(req: RunRequest, opts: RunOptions = {}): string {
  const h = runner.run(req)
  handles.set(h.runId, h)
  sentAt.set(h.runId, performance.now())
  const answers = [...(opts.answers ?? [])]
  h.on((e: RunEvent) => {
    if (e.type === 'input-request' && answers.length) {
      const line = answers.shift() as string
      setTimeout(() => h.sendInput(line), opts.answerDelayMs ?? 50)
    }
    if (e.type === 'started' && opts.stopAfterMs !== undefined) {
      setTimeout(() => { (h as RunHandle & { stopAt?: number }).stopAt = performance.now(); h.stop() }, opts.stopAfterMs)
    }
  })
  return h.runId
}

async function finish(id: string): Promise<{ result: RunResult; events: RunEvent[]; stdout: string; stderr: string; stopToDoneMs: number | null }> {
  const h = handles.get(id) as RunHandle & { stopAt?: number }
  const result = await h.done
  const stopToDoneMs = h.stopAt ? Math.round(performance.now() - h.stopAt) : null
  const text = (s: 'stdout' | 'stderr') => h.events.filter((e) => e.type === 'output' && e.stream === s).map((e) => (e as { text: string }).text).join('')
  return { result, events: [...h.events], stdout: text('stdout'), stderr: text('stderr'), stopToDoneMs }
}

Object.assign(window, {
  __dt: {
    ready: runner.ready.then((i) => ({ jspi: i.jspi, userAgent: i.userAgent, build: i.manifest.build })),
    runtime,
    readyState,
    start,
    finish,
    run: (req: RunRequest, opts?: RunOptions) => finish(start(req, opts)),
    preload: (l: 'python' | 'javascript') => runner.preload(l),
    sendInput: (id: string, line: string) => handles.get(id)?.sendInput(line),
    stop: (id: string) => handles.get(id)?.stop(),
    events: (id: string) => [...(handles.get(id)?.events ?? [])],
  },
})

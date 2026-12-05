/**
 * Web workers the workbench needs. The local class is deliberately named `Worker`:
 * Vite recognises the `new Worker(new URL(..., import.meta.url))` pattern and
 * bundles each worker as its own chunk. We only keep the URL and options and let
 * the workbench create the real worker when it needs one.
 */
class Worker {
  constructor(readonly url: URL, readonly options: WorkerOptions) {}
}

const workers: Record<string, Worker> = {
  editorWorkerService: new Worker(new URL('@codingame/monaco-vscode-api/workers/editor.worker', import.meta.url), { type: 'module' }),
  TextMateWorker: new Worker(new URL('@codingame/monaco-vscode-textmate-service-override/worker', import.meta.url), { type: 'module' }),
  OutputLinkDetectionWorker: new Worker(new URL('@codingame/monaco-vscode-output-service-override/worker', import.meta.url), { type: 'module' }),
  LocalFileSearchWorker: new Worker(new URL('@codingame/monaco-vscode-search-service-override/worker', import.meta.url), { type: 'module' }),
}

export function installWorkers(): void {
  window.MonacoEnvironment = {
    getWorkerUrl: (_moduleId: string, label: string) => {
      const worker = workers[label]
      if (!worker) throw new Error(`No worker registered for "${label}"`)
      return worker.url.toString()
    },
    getWorkerOptions: (_moduleId: string, label: string) => workers[label]?.options,
  }
}

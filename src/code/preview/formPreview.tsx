/**
 * Standalone preview of CodeAssignmentDialog with window.fetch stubbed, for
 * looking at the form without a server. Open /code-form-preview.html on the
 * Vite dev server. ?s= picks the scenario; ?dark=1 starts in dark mode.
 *
 *   create    new assignment; save returns a link
 *   edit      saved assignment, nobody has started
 *   locked    saved assignment, 3 students have started
 *   error     new assignment; the server refuses the save
 *   race      edit; a student starts while the form is open (409, then locked)
 *   missing   edit; the assignment cannot be loaded
 *
 * Every request the dialog makes is kept on window.__previewRequests for
 * browser checks.
 */
import React, { useState } from 'react'
import ReactDOM from 'react-dom/client'
import { IconContext } from '../../ui/icons'
import { CodeAssignmentDialog } from '../CodeAssignmentDialog'
import type { CodeAssignmentRow, CodeConfigRow } from '../types'
import '../../index.css'

type Scenario = 'create' | 'edit' | 'locked' | 'error' | 'race' | 'missing'
const SCENARIOS: Scenario[] = ['create', 'edit', 'locked', 'error', 'race', 'missing']

const params = new URLSearchParams(window.location.search)
const scenario = (SCENARIOS.includes(params.get('s') as Scenario) ? params.get('s') : 'create') as Scenario
if (params.get('dark') === '1') document.documentElement.classList.add('dark')

const ID = '6f1c2a9e-3b7d-4c51-9a0e-2d8f4b6c1e07'

const assignment: CodeAssignmentRow = {
  id: ID,
  title: 'Lab 3: Word frequencies',
  instructions:
    'Read lines of text from standard input until it ends. Print each distinct word with how many times it appears, most frequent first; break ties alphabetically. Treat words case-insensitively and ignore punctuation.',
  published: 'true',
  unlockAt: '2026-11-24T16:00:00.000Z',
  lockAt: '2026-11-24T18:00:00.000Z',
  timeLimitMin: 90,
  entryToken: 'k3Jd8xQp2LmN',
  mode: 'code',
}

const config: CodeConfigRow = {
  assignmentId: ID,
  language: 'python',
  entry: 'main.py',
  starter: {
    'words.py': 'import re\n\n\ndef words(line: str) -> list[str]:\n    """Lower-case words in a line, punctuation removed."""\n    return re.findall(r"[a-z\']+", line.lower())\n',
    'main.py':
      'import sys\n\nfrom words import words\n\n\ndef main() -> None:\n    counts: dict[str, int] = {}\n    for line in sys.stdin:\n        for w in words(line):\n            # Count each word here.\n            pass\n\n    # Print "word count", most frequent first.\n\n\nif __name__ == "__main__":\n    main()\n',
  },
  tests: [
    { name: 'One line', stdin: 'the cat and the hat\n', expected: 'the 2\nand 1\ncat 1\nhat 1\n' },
    { name: 'Case and punctuation', stdin: 'Go, go, GO!\n', expected: 'go 3\n' },
    { name: 'Empty input', stdin: '', expected: '', hidden: true },
    { name: 'Long text', stdin: 'a b a c b a\n'.repeat(4), expected: 'a 12\nb 8\nc 4\n', hidden: true },
  ],
  settings: { runSeconds: 10, reflection: true },
}

declare global {
  interface Window {
    __previewRequests: Array<{ method: string; url: string; body: unknown }>
  }
}
window.__previewRequests = []

const json = (status: number, body: unknown, delay = 350) =>
  new Promise<Response>((resolve) =>
    setTimeout(() => resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })), delay),
  )

let raceStarted = false

window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const method = (init?.method ?? 'GET').toUpperCase()
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
  window.__previewRequests.push({ method, url, body })
  console.info('[preview]', method, url, body ?? '')

  if (method === 'POST' && url === '/api/code/assignments') {
    if (scenario === 'error') {
      return json(400, { error: 'Starter files: file too large or not text.' })
    }
    const b = body as Record<string, unknown>
    return json(200, {
      assignment: { ...assignment, title: b.title, published: b.published ? 'true' : 'false', entryToken: 'Vq7mR2tXbW9e' },
      config: { ...config, ...(b as object) },
    })
  }
  if (url === `/api/code/assignments/${ID}`) {
    if (method === 'GET') {
      if (scenario === 'missing') return json(404, { error: 'not found' })
      const attempts = scenario === 'locked' ? 3 : scenario === 'race' && raceStarted ? 1 : 0
      return json(200, { assignment, config, attempts })
    }
    if (method === 'PATCH') {
      const b = body as Record<string, unknown>
      const touchesWork = ['language', 'starter', 'entry', 'timeLimitMin'].some((k) => k in b)
      if (scenario === 'race' && touchesWork) {
        raceStarted = true
        return json(409, {
          error: 'Students have already started. Language, starter files, the Run file and the time limit can no longer change.',
          code: 'attempts_exist',
        })
      }
      if (scenario === 'locked' && touchesWork) {
        return json(409, { error: 'Students have already started.', code: 'attempts_exist' })
      }
      const published = b.published === undefined ? assignment.published : b.published ? 'true' : 'false'
      return json(200, { assignment: { ...assignment, ...(b as object), published }, config })
    }
  }
  return json(404, { error: 'not found' })
}

function Preview() {
  const [open, setOpen] = useState(true)
  const [log, setLog] = useState<string[]>([])
  const editing = scenario === 'edit' || scenario === 'locked' || scenario === 'race' || scenario === 'missing'
  const go = (s: Scenario) => {
    const q = new URLSearchParams(window.location.search)
    q.set('s', s)
    window.location.search = q.toString()
  }
  const toggleDark = () => {
    const q = new URLSearchParams(window.location.search)
    if (document.documentElement.classList.contains('dark')) q.delete('dark')
    else q.set('dark', '1')
    window.location.search = q.toString()
  }
  return (
    <div className="min-h-full bg-slate-100 p-4 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-2 text-xs">
        <span className="font-medium text-slate-500">Preview:</span>
        {SCENARIOS.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => go(s)}
            className={`rounded-md border px-2 py-1 ${s === scenario ? 'border-indigo-500 bg-white text-indigo-700 dark:bg-slate-900 dark:text-indigo-300' : 'border-slate-300 dark:border-slate-700'}`}
          >
            {s}
          </button>
        ))}
        <button type="button" onClick={toggleDark} className="ml-auto rounded-md border border-slate-300 px-2 py-1 dark:border-slate-700">
          Dark mode
        </button>
        {!open && (
          <button type="button" onClick={() => setOpen(true)} className="rounded-md bg-indigo-600 px-2 py-1 font-medium text-white">
            Open dialog
          </button>
        )}
      </div>
      {log.length > 0 && (
        <pre className="mx-auto mt-3 max-w-3xl whitespace-pre-wrap text-xs text-slate-500">{log.join('\n')}</pre>
      )}
      {open &&
        (editing ? (
          <CodeAssignmentDialog
            mode="edit"
            assignmentId={ID}
            onClose={() => setOpen(false)}
            onSaved={(a) => setLog((l) => [...l, `onSaved: ${a.title}`])}
          />
        ) : (
          <CodeAssignmentDialog
            mode="create"
            onClose={() => setOpen(false)}
            onSaved={(a) => setLog((l) => [...l, `onSaved: ${a.title}`])}
          />
        ))}
    </div>
  )
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <IconContext.Provider value={{ weight: 'bold' }}>
      <Preview />
    </IconContext.Provider>
  </React.StrictMode>,
)

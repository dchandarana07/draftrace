/**
 * Page entry for /ide/. With `?attempt=<id>` this is a student's workspace
 * for that attempt, connected to the server (session/session.ts). Without it:
 * in the production build (what the server serves), a plain page that says to
 * open the workspace from the assignment, since nothing here would be
 * recorded; in a development or test build, the stand-alone workbench in
 * main.ts (`window.drafttraceIdeConfig` files or a sample, events kept in
 * memory), which the workbench's own browser test uses. The production build
 * does not contain main.ts at all (the branch below is decided at build time).
 *
 * Before a student's workspace starts, three things are settled, each with a
 * plain screen instead of a workspace that would seem to work:
 *  1. The browser can record correctly (index.html checks; when it cannot, it
 *     has already said so and set `window.drafttraceUnsupported`).
 *  2. The page is not inside a frame from another site (see framedByAnotherSite).
 *  3. The browser can run programs (src/code/runnerProbe.ts). When it cannot, the
 *     student is told before starting and may continue without running code:
 *     writing, saving and the record are unaffected.
 */
import { RUN_BROWSERS, canRunPrograms } from '../../src/code/runnerProbe'

const w = window as Window & { drafttraceUnsupported?: string; drafttraceEntered?: boolean }
// From here on this script reports its own failures (index.html's parse-error watchdog stands down).
w.drafttraceEntered = true
const BROWSERS = RUN_BROWSERS

type GateAction = { label: string; primary?: boolean; href?: string; run?: () => void }

/** A full-page message in place of the workspace (styles in index.html). */
function showGate(title: string, paragraphs: string[], actions: GateAction[] = [], detail?: string): () => void {
  const gate = document.createElement('div')
  gate.className = 'dt-gate'
  const card = document.createElement('div')
  card.className = 'dt-gate-card'
  card.setAttribute('role', 'alertdialog')
  card.setAttribute('aria-labelledby', 'dt-gate-title')
  const h = document.createElement('h1')
  h.id = 'dt-gate-title'
  h.tabIndex = -1
  h.textContent = title
  card.append(h)
  for (const text of paragraphs) {
    const p = document.createElement('p')
    p.textContent = text
    card.append(p)
  }
  const row = document.createElement('p')
  for (const a of actions) {
    const el = a.href ? document.createElement('a') : document.createElement('button')
    el.className = a.primary ? 'dt-gate-button' : 'dt-gate-button dt-gate-secondary'
    el.textContent = a.label
    if (el instanceof HTMLAnchorElement && a.href) { el.href = a.href; el.target = '_blank'; el.rel = 'noopener' }
    if (el instanceof HTMLButtonElement) el.type = 'button'
    if (a.run) el.addEventListener('click', a.run)
    row.append(el, ' ')
  }
  if (actions.length) card.append(row)
  if (detail) {
    const d = document.createElement('p')
    d.className = 'dt-gate-detail'
    d.textContent = detail
    card.append(d)
  }
  gate.append(card)
  document.body.append(gate)
  document.getElementById('workbench')?.setAttribute('inert', '')
  h.focus()
  return () => {
    gate.remove()
    document.getElementById('workbench')?.removeAttribute('inert')
  }
}

/**
 * Inside a frame from another site (a course page embedding the link) the browser keeps this
 * page's storage, sign-in cookie and tab lock apart from the same page in its own tab, and Safari
 * and Firefox block or partition the cookie, so saving and the one-tab rule would depend on the
 * browser and its settings. In its own tab they do not.
 */
function framedByAnotherSite(): boolean {
  if (window.top === window.self) return false
  try {
    return window.top?.location.origin !== location.origin
  } catch {
    return true
  }
}

const attempt = new URLSearchParams(location.search).get('attempt')
if (w.drafttraceUnsupported !== undefined) {
  // index.html has already told the student which browsers to use.
} else if (attempt !== null && framedByAnotherSite()) {
  document.documentElement.dataset.ideGate = 'framed'
  showGate('Open this assignment in its own tab', [
    'Your course page shows the workspace inside a frame, where your browser limits what it can save. The workspace works in its own tab, where your work is saved and recorded as you go.',
    'The workspace did not open in this frame, so nothing was recorded here.',
  ], [{ label: 'Open in a new tab', primary: true, href: location.href }])
} else if (attempt !== null) {
  const loading = import('./session/session.js').then((m) => m, (error: unknown) => ({ error }))
  const canRun = await canRunPrograms()
  if (!canRun) {
    document.documentElement.dataset.ideGate = 'no-runner'
    await new Promise<void>((resolve) => {
      const close = showGate('Your code can’t run in this browser', [
        'This browser can’t run programs in the workspace, so Run and Run tests will not work here. Everything else does: what you write is saved and recorded, and you can submit.',
        `To run your code, open this assignment in ${BROWSERS} instead. On a Chromebook, use Chrome.`,
      ], [{ label: 'Continue without running code', primary: true, run: () => { close(); resolve() } }], navigator.userAgent)
    })
    delete document.documentElement.dataset.ideGate
  }
  const session = await loading
  if ('error' in session) {
    // The workspace's code did not load: most often a browser too old to parse it.
    console.error(session.error)
    showGate('The workspace could not open in this browser', [
      'Nothing has been recorded or changed.',
      `Reload the page to try again. If this keeps happening, open the same link in an up-to-date ${BROWSERS}. On a Chromebook, use Chrome.`,
    ], [{ label: 'Reload', primary: true, run: () => location.reload() }], `${String(session.error).slice(0, 300)}. ${navigator.userAgent}`)
  } else {
    await session.startSession(attempt, { canRunPrograms: canRun })
  }
} else if (import.meta.env.MODE === 'production') {
  document.documentElement.dataset.ideGate = 'no-attempt'
  document.querySelector('#workbench .ide-loading')?.remove()
  showGate('Open this from your assignment', [
    'This page is the workspace for a coding assignment. Open it from the assignment link your instructor gave you, or from your course page.',
    'Nothing has been recorded here.',
  ])
} else {
  await import('./main.js')
}

export {}

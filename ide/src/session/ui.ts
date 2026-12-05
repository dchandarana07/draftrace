/**
 * The host page around the workbench: the top bar, notices under it, screens
 * that cover the workbench when it cannot be used, dialogs, side panels and
 * the paste note. Plain DOM; the session (session.ts) decides what to show.
 *
 * Accessibility: the bar is a banner landmark with real buttons; state
 * changes that matter are announced through one polite and one assertive
 * live region; dialogs are modal (focus moves in, Tab stays in, Escape
 * closes, focus returns); the paste note never takes the focus from the
 * editor, it is announced instead and also reachable from the Pastes button.
 */
import type { TimeLeft } from './clock.js'
import type { RunState } from './runs.js'
import { clock } from '../../../src/code/format'

type Child = Node | string | null | undefined | false
type Attrs = Record<string, string | boolean | number | ((e: Event) => void) | undefined>

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue
    if (typeof v === 'function') el.addEventListener(k.replace(/^on/, '').toLowerCase(), v)
    else if (k === 'class') el.className = String(v)
    else if (v === true) el.setAttribute(k, '')
    else el.setAttribute(k, String(v))
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c)
  return el
}

const svg = (path: string) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  s.setAttribute('viewBox', '0 0 16 16')
  s.setAttribute('width', '14')
  s.setAttribute('height', '14')
  s.setAttribute('aria-hidden', 'true')
  s.innerHTML = path
  return s
}
const ICON = {
  play: () => svg('<path d="M4.5 3.2v9.6a.5.5 0 0 0 .76.43l7.7-4.8a.5.5 0 0 0 0-.86l-7.7-4.8a.5.5 0 0 0-.76.43z" fill="currentColor"/>'),
  stop: () => svg('<rect x="4" y="4" width="8" height="8" rx="1.2" fill="currentColor"/>'),
  check: () => svg('<path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>'),
  close: () => svg('<path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'),
}

/* ───────────────────────── live regions ───────────────────────── */

const politeRegion = h('div', { class: 'dt-sr', 'aria-live': 'polite', role: 'status' })
const assertiveRegion = h('div', { class: 'dt-sr', 'aria-live': 'assertive', role: 'alert' })

export function announce(text: string, urgent = false): void {
  const region = urgent ? assertiveRegion : politeRegion
  region.textContent = ''
  // A fresh text node after a tick is announced even when the words repeat.
  setTimeout(() => { region.textContent = text }, 50)
}

/* ───────────────────────── page frame ───────────────────────── */

export type Frame = { bar: HTMLElement; notices: HTMLElement; stage: HTMLElement; workbench: HTMLElement }

/** Puts the bar and a stage around #workbench. Call before the workbench boots. */
export function mountFrame(): Frame {
  const workbench = document.getElementById('workbench') as HTMLElement
  const bar = h('header', { class: 'dt-bar', role: 'banner' })
  const notices = h('div', { class: 'dt-notices' })
  const stage = h('div', { class: 'dt-stage' })
  workbench.before(bar, notices, stage)
  stage.append(workbench)
  document.body.append(politeRegion, assertiveRegion)
  document.body.classList.add('dt-session')
  return { bar, notices, stage, workbench }
}

/* ───────────────────────── top bar ───────────────────────── */

export type SaveView = { tone: 'ok' | 'busy' | 'warn' | 'stop'; text: string; title: string }

export type BarActions = {
  instructions(): void
  pastes(): void
  run(): void
  tests(): void
  stop(): void
  submit(): void
}

export class TopBar {
  private titleEl = h('h1', { class: 'dt-title' })
  private subEl = h('span', { class: 'dt-sub' })
  // Grey until the first real state arrives: a green dot would say "saved" while nothing has loaded.
  private saveEl = h('span', { class: 'dt-save', 'data-tone': 'busy' })
  private saveText = h('span', {}, 'Opening…')
  private timeEl = h('span', { class: 'dt-time', hidden: true })
  private timeShown = h('span', { 'aria-hidden': 'true' })
  private timeSpoken = h('span', { class: 'dt-sr' })
  private runStatus = h('span', { class: 'dt-run-status', role: 'status', 'aria-live': 'polite' })
  readonly buttons: Record<'instructions' | 'pastes' | 'run' | 'tests' | 'stop' | 'submit', HTMLButtonElement>
  private pasteCount = h('span', { class: 'dt-count', hidden: true })

  constructor(root: HTMLElement, actions: BarActions) {
    const btn = (key: keyof BarActions, label: Child[], extra: Attrs = {}) =>
      h('button', { type: 'button', class: 'dt-btn', onclick: () => actions[key](), ...extra }, ...label)
    this.buttons = {
      instructions: btn('instructions', ['Instructions'], { 'aria-haspopup': 'dialog' }),
      pastes: btn('pastes', ['Pastes', this.pasteCount], { 'aria-haspopup': 'dialog', hidden: true }),
      run: btn('run', [ICON.play(), h('span', {}, 'Run')], { class: 'dt-btn dt-run', 'aria-label': 'Run' }),
      tests: btn('tests', [ICON.check(), h('span', {}, 'Run tests')], { hidden: true, 'aria-label': 'Run tests' }),
      stop: btn('stop', [ICON.stop(), h('span', {}, 'Stop')], { disabled: true, 'aria-label': 'Stop the program', title: 'Stop the program (Ctrl+C in the terminal)' }),
      submit: btn('submit', ['Submit'], { class: 'dt-btn dt-primary', 'aria-haspopup': 'dialog' }),
    }
    this.saveEl.append(h('span', { class: 'dt-dot', 'aria-hidden': 'true' }), this.saveText)
    this.timeEl.append(this.timeShown, this.timeSpoken)
    root.append(
      h('div', { class: 'dt-bar-left' }, h('span', { class: 'dt-mark', 'aria-hidden': 'true' }), h('div', { class: 'dt-heading' }, this.titleEl, this.subEl)),
      h('div', { class: 'dt-bar-mid' }, this.saveEl, this.timeEl),
      h('div', { class: 'dt-bar-right', role: 'toolbar', 'aria-label': 'Assignment' },
        this.buttons.instructions, this.buttons.pastes,
        h('span', { class: 'dt-divider', 'aria-hidden': 'true' }),
        this.runStatus, this.buttons.run, this.buttons.tests, this.buttons.stop,
        h('span', { class: 'dt-divider', 'aria-hidden': 'true' }),
        this.buttons.submit),
    )
  }

  setHeading(title: string, sub: string): void {
    this.titleEl.textContent = title
    this.titleEl.title = title
    this.subEl.textContent = sub
    document.title = `${title} · DraftTrace Code`
  }

  setSave(v: SaveView): void {
    this.saveEl.dataset.tone = v.tone
    this.saveText.textContent = v.text
    this.saveEl.title = v.title
  }

  setTime(t: TimeLeft | null): void {
    this.timeEl.hidden = !t
    if (!t) return
    this.timeShown.textContent = t.text
    this.timeSpoken.textContent = t.spoken
    this.timeEl.dataset.tone = t.tone
  }

  setRunEntry(entry: string, hasTests: boolean, testCount: number): void {
    this.buttons.run.title = `Run ${entry} (F5)`
    this.buttons.tests.hidden = !hasTests
    this.buttons.tests.title = `Run ${entry} once for each of the ${testCount} test${testCount === 1 ? '' : 's'} you can see in the instructions`
  }

  setRun(s: RunState, enabled: boolean): void {
    const busy = s.kind !== 'idle'
    this.buttons.run.disabled = busy || !enabled
    this.buttons.tests.disabled = busy || !enabled
    this.buttons.stop.disabled = !busy
    this.runStatus.textContent = s.text
    this.runStatus.dataset.kind = s.kind
  }

  setPastes(total: number, withoutNote: number): void {
    this.buttons.pastes.hidden = total === 0
    this.pasteCount.hidden = withoutNote === 0
    this.pasteCount.textContent = String(withoutNote)
    this.buttons.pastes.setAttribute('aria-label', withoutNote ? `Pastes, ${withoutNote} without a note` : 'Pastes')
  }

  setWorking(enabled: boolean): void {
    for (const k of ['run', 'tests', 'submit'] as const) if (!enabled) this.buttons[k].disabled = true
    if (enabled) this.buttons.submit.disabled = false
  }
}

/* ───────────────────────── notices ───────────────────────── */

export class Notices {
  private items = new Map<string, HTMLElement>()
  constructor(private readonly root: HTMLElement) {}

  show(id: string, text: string, opts: { tone?: 'info' | 'warn'; dismissible?: boolean; action?: { label: string; run: () => void } } = {}): void {
    this.hide(id)
    const el = h('div', { class: 'dt-notice', 'data-tone': opts.tone ?? 'info', role: 'note' },
      h('span', { class: 'dt-notice-text' }, text),
      opts.action ? h('button', { type: 'button', class: 'dt-link', onclick: opts.action.run }, opts.action.label) : null,
      opts.dismissible ? h('button', { type: 'button', class: 'dt-icon-btn', 'aria-label': 'Dismiss', onclick: () => this.hide(id) }, ICON.close()) : null)
    this.items.set(id, el)
    this.root.append(el)
  }

  hide(id: string): void {
    this.items.get(id)?.remove()
    this.items.delete(id)
  }
}

/* ───────────────────────── covering screens ───────────────────────── */

export type ScreenAction = { label: string; run: () => void; primary?: boolean; href?: string }

/** A message over the workbench (which is made inert while it shows). */
export class Cover {
  private el: HTMLElement | null = null
  private pinned = false
  constructor(private readonly stage: HTMLElement, private readonly workbench: HTMLElement) {}

  /** Keeps the current screen: later show() and hide() calls are ignored (a final state, such as
   *  another tab having taken over, must not be replaced by a step of a boot still under way). */
  pin(): void {
    this.pinned = true
  }

  show(title: string, body: Array<string | Node>, actions: ScreenAction[] = [], opts: { busy?: boolean } = {}): void {
    if (this.pinned) return
    this.hide(false)
    this.workbench.inert = true
    const heading = h('h2', { class: 'dt-cover-title', id: 'dt-cover-title', tabindex: '-1' }, title)
    const card = h('div', { class: 'dt-cover-card', role: 'alertdialog', 'aria-labelledby': 'dt-cover-title', 'aria-busy': opts.busy ? 'true' : undefined },
      heading,
      ...body.map((b) => (typeof b === 'string' ? h('p', {}, b) : b)),
      actions.length
        ? h('div', { class: 'dt-actions' }, ...actions.map((a) =>
            a.href
              ? h('a', { class: `dt-btn ${a.primary ? 'dt-primary' : ''}`, href: a.href }, a.label)
              : h('button', { type: 'button', class: `dt-btn ${a.primary ? 'dt-primary' : ''}`, onclick: a.run }, a.label)))
        : null)
    this.el = h('div', { class: 'dt-cover' }, card)
    this.stage.append(this.el)
    heading.focus()
  }

  get showing(): boolean {
    return this.el !== null
  }

  hide(release = true): void {
    if (this.pinned) return
    this.el?.remove()
    this.el = null
    if (release) this.workbench.inert = false
  }
}

/* ───────────────────────── dialogs ───────────────────────── */

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** A modal dialog. Returns a close function. */
export function openDialog(stage: HTMLElement, opts: { title: string; body: Node[]; footer?: Node[]; onClose?: () => void; wide?: boolean; initial?: HTMLElement }): () => void {
  const opener = document.activeElement as HTMLElement | null
  const titleId = `dt-dialog-${Math.random().toString(36).slice(2)}`
  const closeBtn = h('button', { type: 'button', class: 'dt-icon-btn', 'aria-label': 'Close' }, ICON.close())
  const panel = h('div', { class: `dt-dialog ${opts.wide ? 'dt-wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
    h('div', { class: 'dt-dialog-head' }, h('h2', { id: titleId }, opts.title), closeBtn),
    h('div', { class: 'dt-dialog-body' }, ...opts.body),
    opts.footer ? h('div', { class: 'dt-dialog-foot' }, ...opts.footer) : null)
  const backdrop = h('div', { class: 'dt-backdrop' }, panel)
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    backdrop.remove()
    document.removeEventListener('keydown', onKey, true)
    opts.onClose?.()
    if (opener?.isConnected) opener.focus()
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
    } else if (e.key === 'Tab') {
      const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null)
      if (!items.length) return
      const first = items[0]
      const last = items[items.length - 1]
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
    }
  }
  closeBtn.addEventListener('click', close)
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close() })
  document.addEventListener('keydown', onKey, true)
  stage.append(backdrop)
  ;(opts.initial ?? panel.querySelector<HTMLElement>(FOCUSABLE) ?? closeBtn).focus()
  return close
}

/* ───────────────────────── paste notes ───────────────────────── */

export type NoteKind = 'own-earlier' | 'course-material' | 'documentation' | 'ai-tool' | 'classmate' | 'other' | 'skipped'

/** Same words the record page uses (src/code/originMeta.ts NOTE_KIND_LABEL). */
export const NOTE_CHOICES: Array<[NoteKind, string]> = [
  ['own-earlier', 'My own earlier work'],
  ['course-material', 'Course material'],
  ['documentation', 'Documentation'],
  ['ai-tool', 'An AI tool'],
  ['classmate', 'A classmate'],
  ['other', 'Other'],
  ['skipped', 'I’d rather not say'],
]

/** The "where did this come from" form. `onSave` gets the kind and the optional words. */
export function noteForm(opts: { idPrefix: string; onSave: (kind: NoteKind, text: string) => void; onLater?: () => void; laterLabel?: string }): HTMLElement {
  let chosen: NoteKind | null = null
  const save = h('button', { type: 'button', class: 'dt-btn dt-primary', disabled: true }, 'Save note')
  const text = h('input', { type: 'text', class: 'dt-input', maxlength: '2000', id: `${opts.idPrefix}-text`, placeholder: 'For example, the page or the prompt you used' })
  const group = h('div', { class: 'dt-chips', role: 'radiogroup', 'aria-label': 'Where it came from' })
  const radios: HTMLButtonElement[] = []
  const select = (i: number, focus = false) => {
    chosen = NOTE_CHOICES[i][0]
    radios.forEach((r, k) => {
      r.setAttribute('aria-checked', String(k === i))
      r.tabIndex = k === i ? 0 : -1
    })
    if (focus) radios[i].focus()
    save.disabled = false
  }
  NOTE_CHOICES.forEach(([, label], i) => {
    const r = h('button', { type: 'button', class: 'dt-chip', role: 'radio', 'aria-checked': 'false', tabindex: i === 0 ? '0' : '-1', onclick: () => select(i) }, label)
    r.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0
      if (!d) return
      e.preventDefault()
      select((i + d + NOTE_CHOICES.length) % NOTE_CHOICES.length, true)
    })
    radios.push(r)
    group.append(r)
  })
  save.addEventListener('click', () => { if (chosen) opts.onSave(chosen, text.value.trim()) })
  text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && chosen) { e.preventDefault(); opts.onSave(chosen, text.value.trim()) } })
  return h('div', { class: 'dt-note-form' },
    group,
    h('label', { class: 'dt-label', for: `${opts.idPrefix}-text` }, 'Details (optional)'),
    text,
    h('div', { class: 'dt-actions' },
      opts.onLater ? h('button', { type: 'button', class: 'dt-btn', onclick: opts.onLater }, opts.laterLabel ?? 'Later') : null,
      save))
}

/** The note offered right after a paste from outside: bottom right, never takes the focus. */
export class PasteToast {
  private el: HTMLElement | null = null
  constructor(private readonly stage: HTMLElement) {}

  private timer: ReturnType<typeof setTimeout> | null = null

  show(summary: string, onSave: (kind: NoteKind, text: string) => void, onLater: () => void): void {
    this.hide()
    const el = h('section', { class: 'dt-toast', 'aria-label': 'Note about a paste' },
      h('div', { class: 'dt-toast-head' },
        h('p', { class: 'dt-toast-title' }, summary),
        h('button', { type: 'button', class: 'dt-icon-btn', 'aria-label': 'Close', onclick: () => { this.hide(); onLater() } }, ICON.close())),
      h('p', { class: 'dt-muted' }, 'Where did it come from? Your instructor sees your answer next to the paste.'),
      noteForm({ idPrefix: 'dt-toast', onSave: (k, t) => { this.hide(); onSave(k, t) }, onLater: () => { this.hide(); onLater() } }))
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.hide(); onLater() }
    })
    // Shrinks to one line after a while, or when the student goes on typing, so it does not sit over the code.
    const expand = h('button', { type: 'button', class: 'dt-toast-chip', onclick: () => { el.classList.remove('dt-collapsed'); el.querySelector<HTMLElement>('[role=radio]')?.focus() } }, 'Add a note about your paste')
    el.prepend(expand)
    this.el = el
    this.stage.append(el)
    this.timer = setTimeout(() => this.collapse(), 12_000)
  }

  /** Shrinks the note to a single button, unless the student is using it. */
  collapse(): void {
    if (!this.el || this.el.contains(document.activeElement)) return
    this.el.classList.add('dt-collapsed')
  }

  get showing(): boolean {
    return this.el !== null
  }

  hide(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.el?.remove()
    this.el = null
  }
}

/** Visible text for durations like "2:31 PM". */
/** "10:49 PM": the coding pages' one time form (src/code/format.ts). */
export const clockText = (ts: number) => clock(ts)

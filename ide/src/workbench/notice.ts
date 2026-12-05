/**
 * A short message to the student about something the workspace refused (a file the record
 * cannot hold, a paste that would make a file too long). The workbench's own notifications are
 * not shown in this layout, so the workspace shows its own: one line over the bottom of the
 * window, announced to screen readers, gone after a while or when closed.
 */
const SHOW_MS = 9000
let current: { el: HTMLElement; timer: number } | null = null

export function showNotice(text: string): void {
  if (typeof document === 'undefined') return
  if (current) {
    clearTimeout(current.timer)
    current.el.remove()
  }
  const el = document.createElement('div')
  el.className = 'dt-limit-notice'
  el.setAttribute('role', 'alert')
  // The session page's palette (ide/src/session/session.css, light and dark), with the
  // workbench's own colours as the fallback where that page is not around it.
  Object.assign(el.style, {
    position: 'fixed', left: '50%', bottom: '40px', transform: 'translateX(-50%)', zIndex: '3000',
    width: 'max-content', maxWidth: 'min(560px, calc(100vw - 32px))', boxSizing: 'border-box',
    display: 'flex', gap: '12px', alignItems: 'flex-start',
    padding: '10px 12px 10px 14px', borderRadius: '10px',
    font: '400 13px/1.5 var(--dt-font, system-ui, sans-serif)',
    background: 'var(--dt-warn-soft, var(--vscode-notifications-background, #fffbeb))',
    color: 'var(--dt-fg, var(--vscode-notifications-foreground, #1e293b))',
    border: '1px solid var(--dt-warn-border, var(--vscode-notificationToast-border, #fde68a))',
    boxShadow: 'var(--dt-shadow, 0 4px 16px rgba(0, 0, 0, 0.18))',
  } satisfies Partial<CSSStyleDeclaration>)
  // A see-through warning tint needs something solid under it on a dark page.
  el.style.backgroundColor = 'var(--dt-raised, var(--vscode-notifications-background, #fffbeb))'
  el.style.backgroundImage = 'linear-gradient(var(--dt-warn-soft, transparent), var(--dt-warn-soft, transparent))'
  const message = document.createElement('span')
  message.textContent = text
  message.style.flex = '1 1 auto'
  const close = document.createElement('button')
  close.type = 'button'
  close.textContent = '×'
  close.setAttribute('aria-label', 'Close')
  Object.assign(close.style, { background: 'none', border: 'none', color: 'var(--dt-muted, inherit)', font: 'inherit', fontSize: '18px', lineHeight: '1', cursor: 'pointer', padding: '0 2px', marginTop: '-1px' })
  const remove = () => {
    if (current?.el === el) current = null
    el.remove()
  }
  close.addEventListener('click', remove)
  el.append(message, close)
  document.body.append(el)
  current = { el, timer: window.setTimeout(remove, SHOW_MS) }
}

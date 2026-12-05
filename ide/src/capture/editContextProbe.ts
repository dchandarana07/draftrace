/**
 * Lets capture see EditContext text input before the editor acts on it.
 *
 * The editor takes text through the EditContext API where the browser supports it.
 * Text entered without a key event (IME commit, emoji picker, dictation, CDP
 * insertText) reaches the editor only as an EditContext `textupdate`. EditContext
 * is not a DOM node, so there is no capture phase: a listener we add later would
 * run after the editor has already applied the edit. This probe wraps
 * `EditContext.prototype.addEventListener` so that, for every EditContext, our
 * dispatcher is registered ahead of the first listener the editor adds.
 *
 * Install it before the first editor is created (main.ts does so before booting).
 */
type Listener = (event: Event) => void

const listeners = new Set<Listener>()
const probed = new WeakSet<object>()
let installed = false

const PROBED_EVENTS = ['textupdate', 'compositionstart', 'compositionend'] as const

function dispatch(event: Event): void {
  for (const listener of listeners) listener(event)
}

export function installEditContextProbe(): boolean {
  if (installed) return true
  const ctor = (globalThis as { EditContext?: { prototype: EventTarget } }).EditContext
  if (!ctor) return false
  const proto = ctor.prototype
  const original = proto.addEventListener
  proto.addEventListener = function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
    if (!probed.has(this) && (PROBED_EVENTS as readonly string[]).includes(type)) {
      probed.add(this)
      for (const probedType of PROBED_EVENTS) original.call(this, probedType, dispatch)
    }
    return original.call(this, type, listener, options)
  }
  installed = true
  return true
}

/** Receives EditContext input events before the editor's own listeners. */
export function onEditContextInput(listener: Listener): { dispose(): void } {
  listeners.add(listener)
  return { dispose: () => { listeners.delete(listener) } }
}

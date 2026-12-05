/**
 * What the workspace does with events recorded while its own submit is under
 * way, and with work the server never took when the student signs out.
 * DOM-free, so the decisions can be tested without a browser.
 */
import { isAttentionEvent } from '../../../src/lib/code/protocol'
import type { Recorder } from '../../../src/lib/code/recorder'

/**
 * From the moment a submit has sent everything until the server answers, the
 * submit names the last event. Events that are not work (the window losing
 * focus as the screen changes, which file is open; isAttentionEvent) would
 * reach the server after the seal and be counted as work refused after it,
 * so they wait here: recorded if the student goes back to work, dropped once
 * the attempt is sealed.
 *
 * Anything else is sent at once, a file change above all (an open editor
 * reloading a program's write that lands just after the runs stop): either
 * it reaches the server before the seal (the submit then answers `unsent`
 * and is sent again with it) or after (the server records it as work that
 * arrived after the seal). It never just vanishes. Events held before it go
 * first, so the record keeps their order.
 */
export class SubmitHold<E extends { type: string }> {
  private held: E[] | null = null

  get holding(): boolean {
    return this.held !== null
  }

  start(): void {
    this.held ??= []
  }

  /** An event that just happened: the events to record now, in order (none while it is held). */
  pass(ev: E): E[] {
    if (!this.held) return [ev]
    if (isAttentionEvent(ev)) {
      this.held.push(ev)
      return []
    }
    const out = [...this.held, ev]
    this.held.length = 0
    return out
  }

  /** Back to work: everything held, to record now. */
  release(): E[] {
    const list = this.held ?? []
    this.held = null
    return list
  }

  /** The attempt is sealed: what was held is not work and is dropped. */
  drop(): void {
    this.held = null
  }
}

/**
 * After the server sealed the attempt: sends what the recorder still has
 * (events made after the submit's last one), so the server can record them
 * as arriving after the seal. True when nothing is left or the server has
 * answered for them (it refuses them as sealed, after noting them); false
 * when it could not be reached, so the page keeps them on this computer and
 * a later visit delivers them. True as well when staff deleted the attempt:
 * there is nothing left to deliver them to.
 */
export async function deliverAfterSeal(r: Recorder, waitMs = 15_000): Promise<boolean> {
  if (r.unsent === 0) return true
  if (!r.stopped) {
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([r.flush(), new Promise((resolve) => { timer = setTimeout(resolve, waitMs) })])
    clearTimeout(timer)
  }
  // Deleted by staff: nothing more can be delivered anywhere, so nothing is kept for later.
  return r.unsent === 0 || r.state === 'sealed' || r.state === 'deleted'
}

/**
 * What "Sign out of this browser" does with work this computer holds that the
 * server never took (events refused because time was up, or not delivered):
 *   - nothing held, or the attempt is sealed (it can never take more; the
 *     server has noted what it refused): clear it.
 *   - an account (a course launch): keep it. Signing out only ends this
 *     browser's cookie; opening the assignment again from the course brings the
 *     same attempt back, and if the instructor has given more time the kept
 *     events are delivered then (drain.ts). The next person on this computer
 *     cannot open them: the page shows an attempt only to its owner.
 *   - a name typed on the link: after signing out this browser can never open
 *     the attempt again, so the work could never be sent. Ask first, offering
 *     a download; if the student signs out anyway it is cleared, as nothing
 *     could use it and the computer may be shared.
 */
export type SignOutPlan = 'clear' | 'keep' | 'ask'

export function signOutPlan(o: { unsent: number; sealed: boolean; linkIdentity: boolean }): SignOutPlan {
  if (o.unsent === 0 || o.sealed) return 'clear'
  return o.linkIdentity ? 'ask' : 'keep'
}

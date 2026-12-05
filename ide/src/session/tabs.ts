/**
 * One tab per attempt in this browser.
 *
 * Tabs of the same browser share the attempt's store of unsent events. If two
 * tabs recorded at once they would number events the same way and overwrite
 * each other there, so a newly opened tab takes over and the older one steps
 * back before the new one touches anything:
 *
 *  1. The new tab takes the attempt's Web Lock with `steal`. The holder's lock
 *     is revoked at once, which is its signal.
 *  2. The old tab stops taking input, ends a running program, sends what it
 *     has, and says "released" on a BroadcastChannel.
 *  3. The new tab waits for that (or a few seconds, if the old tab is frozen
 *     or gone), then reads the store, delivers leftovers, and claims.
 *
 * Other devices are covered by the server: the claim makes the old writer's
 * next upload fail with `writer_superseded`.
 */

const RELEASE_WAIT_MS = 8_000

export type TabHandle = {
  /** Resolves once this tab may read the store and claim. */
  ready: Promise<void>
  /** Tell a waiting newer tab that this one is done (after its last upload). */
  released(): void
  dispose(): void
}

export function takeAttemptTab(attemptId: string, onTakenOver: () => void): TabHandle {
  const name = `drafttrace-code:${attemptId}`
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(name) : null
  const me = Math.random().toString(36).slice(2)
  let disposed = false
  // A tab that is closing may still have a lock callback or a hello in flight; posting on a closed channel throws.
  const post = (message: unknown) => {
    if (disposed) return
    try { channel?.postMessage(message) } catch { /* closed */ }
  }
  let releaseLock: (() => void) | null = null
  let takenOver = false
  const takeOver = () => {
    if (takenOver || disposed) return
    takenOver = true
    onTakenOver()
  }

  const locks = (navigator as Navigator & { locks?: LockManager }).locks
  const ready = (async () => {
    let someoneHeld = false
    if (locks) {
      try {
        const state = await locks.query()
        someoneHeld = (state.held ?? []).some((l) => l.name === name)
      } catch { /* treat as nobody */ }
      let granted: () => void = () => {}
      const got = new Promise<void>((r) => { granted = r })
      locks.request(name, { steal: true }, () => {
        granted()
        return new Promise<void>((r) => { releaseLock = r })
      }).catch(() => {
        // The lock was stolen: a newer tab has the attempt now.
        takeOver()
      })
      await got
    }
    // Without Web Locks (old browsers) a broadcast does the same job.
    post({ type: 'hello', from: me })
    if (!someoneHeld && locks) return
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, locks ? RELEASE_WAIT_MS : 600)
      channel?.addEventListener('message', function onMsg(e: MessageEvent) {
        const d = e.data as { type?: string; to?: string } | null
        if (d?.type === 'released' && d.to === me) {
          clearTimeout(t)
          channel.removeEventListener('message', onMsg)
          resolve()
        }
      })
    })
  })()

  let newer: string | null = null
  let done = false
  const tellNewer = () => { if (done && newer) post({ type: 'released', from: me, to: newer }) }
  channel?.addEventListener('message', (e: MessageEvent) => {
    const d = e.data as { type?: string; from?: string } | null
    if (d?.type === 'hello' && d.from && d.from !== me) {
      newer = d.from
      // With Web Locks the lock decides who yields (two tabs opened at once must not both step back);
      // the hello only says whom to tell once this tab is done.
      if (!locks) takeOver()
      // The lock may have told this tab first; answer the newer tab whenever its hello arrives.
      tellNewer()
    }
  })

  return {
    ready,
    released() {
      done = true
      tellNewer()
    },
    dispose() {
      disposed = true
      releaseLock?.()
      channel?.close()
    },
  }
}

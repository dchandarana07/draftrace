/**
 * Leaving or reloading the workspace page. Once the workbench is running, the
 * page asks its host service to expect the shutdown, so the workbench's own
 * "leave site?" question does not appear. Before the workbench has started (a
 * submitted attempt opened again, a sign-in or load problem) there is no such
 * service to ask: waiting for it would wait for a workbench that never starts,
 * and the button would seem to do nothing. Then, and whenever the service does
 * not answer promptly, the page navigates at once. DOM-free apart from the
 * navigation it is handed.
 */
export type ShutdownHost = { withExpectedShutdown(run: () => Promise<void>): Promise<unknown> }

export type Navigation = { assign(url: string): void; reload(): void }

/** How long to wait for the workbench's host service before navigating without it. */
export const HOST_WAIT_MS = 1500

export async function leavePage(url: string | null, host: (() => Promise<ShutdownHost>) | null, nav: Navigation, waitMs = HOST_WAIT_MS): Promise<void> {
  const go = () => { if (url) nav.assign(url); else nav.reload() }
  if (!host) return go()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const service = await Promise.race([
      host(),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs) }),
    ])
    if (!service) return go()
    await service.withExpectedShutdown(async () => go())
  } catch {
    go()
  } finally {
    clearTimeout(timer)
  }
}

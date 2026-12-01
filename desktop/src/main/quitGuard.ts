/**
 * D62: pure, Electron-free quit confirmation guard.
 *
 * Holds the single `quitting` flag, deduplicates overlapping quit requests while a dialog is open,
 * bypasses confirmation during an OS shutdown (within a bounded window), and ensures a thrown or
 * rejected dialog never wedges the app.
 */

export interface QuitGuardDeps {
  /** Whether a user-initiated quit should ask for confirmation first. */
  shouldConfirm(): boolean
  /** Ask the user to confirm quitting; resolves `true` to quit, `false` to stay open. */
  confirm(): Promise<boolean>
  /** Called when another quit request arrives while a confirmation dialog is already open. */
  onAlreadyConfirming?: () => void
  /** Hide UI, flush pending writes/syncs, destroy tray, and exit the process. */
  flushAndExit(): void
  /** Clock source for the OS shutdown grace window (injectable for tests). */
  now?: () => number
  /** How long `markShutdown()` bypasses confirmation (default 10 000 ms). */
  shutdownWindowMs?: number
}

export interface QuitGuard {
  /** Single source of truth for whether the app has committed to quitting. */
  isQuitting(): boolean
  /** Record that the OS initiated a shutdown/logout; bypasses confirmation if a dialog is open. */
  markShutdown(): void
  /** Handle a quit request; pass `bypass = true` to skip confirmation unconditionally. */
  requestQuit(bypass?: boolean): void
}

const DEFAULT_SHUTDOWN_WINDOW_MS = 10_000

export function createQuitGuard(deps: QuitGuardDeps): QuitGuard {
  const now = deps.now ?? (() => Date.now())
  const shutdownWindowMs = deps.shutdownWindowMs ?? DEFAULT_SHUTDOWN_WINDOW_MS

  let quitting = false
  let confirming = false
  let shutdownAt: number | null = null

  function inShutdownWindow(): boolean {
    return shutdownAt !== null && now() - shutdownAt <= shutdownWindowMs
  }

  function requestQuit(bypass = false): void {
    if (quitting) return
    if (bypass || inShutdownWindow() || !deps.shouldConfirm()) {
      quitting = true
      deps.flushAndExit()
      return
    }
    if (confirming) {
      deps.onAlreadyConfirming?.()
      return
    }
    confirming = true
    void (async () => {
      let confirmed = false
      try {
        confirmed = await deps.confirm()
      } catch {
        confirmed = false
      } finally {
        confirming = false
      }
      if (confirmed && !quitting) {
        quitting = true
        deps.flushAndExit()
      }
    })()
  }

  function markShutdown(): void {
    shutdownAt = now()
    if (confirming && !quitting) requestQuit(true)
  }

  return {
    isQuitting: () => quitting,
    markShutdown,
    requestQuit,
  }
}

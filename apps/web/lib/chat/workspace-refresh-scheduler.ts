/** A mutation-triggered, coalescing refresh which survives unrelated stream deltas. */
export function createWorkspaceRefreshScheduler(
  refresh: () => Promise<unknown>,
  delayMs = 1_200,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let pending = false;
  let disposed = false;
  function schedule() {
    if (disposed) return;
    pending = true;
    if (timer !== undefined || running) return;
    timer = setTimeout(async () => {
      timer = undefined;
      if (disposed) return;
      pending = false;
      running = true;
      try {
        await refresh();
      } catch {
        // Reconciliation is opportunistic; explicit Refresh remains available.
      } finally {
        running = false;
        if (pending) schedule();
      }
    }, delayMs);
  }
  function dispose() {
    disposed = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }
  return { schedule, dispose };
}

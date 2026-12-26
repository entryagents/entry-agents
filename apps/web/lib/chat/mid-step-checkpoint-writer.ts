/**
 * Coalesce best-effort live snapshots, then close the writer before any
 * authoritative step/final/abort persist. A late in-flight checkpoint must
 * never overwrite the newer message written by the same step.
 */
export function createMidStepCheckpointWriter<T>(options: {
  snapshot: () => T | null;
  persist: (snapshot: T) => Promise<unknown>;
  intervalMs?: number;
}) {
  const intervalMs = options.intervalMs ?? 1_500;
  let lastStartedAt = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  let forced = false;
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  const write = async (snapshot: T) => {
    try {
      await options.persist(snapshot);
    } catch {
      // Live snapshots remain best-effort. The durable step/final persist
      // independently writes the authoritative response.
    }
  };

  function schedule(force = false) {
    if (closed) return;
    pending = true;
    forced ||= force;
    if (inFlight) return;

    const remaining = intervalMs - (Date.now() - lastStartedAt);
    if (!forced && remaining > 0) {
      timer ??= setTimeout(() => {
        timer = undefined;
        schedule();
      }, remaining);
      return;
    }

    clearTimer();
    const snapshot = options.snapshot();
    pending = false;
    forced = false;
    if (snapshot === null) return;
    lastStartedAt = Date.now();
    inFlight = write(snapshot).finally(() => {
      inFlight = undefined;
      if (!closed && pending) schedule();
    });
  }

  function close(): Promise<void> {
    if (closePromise) return closePromise;
    closed = true;
    clearTimer();
    closePromise = (async () => {
      // Drain prior writes, including their read/merge/update transactions,
      // before flushing the last pending snapshot or returning to the caller.
      await inFlight;
      if (pending) {
        pending = false;
        const snapshot = options.snapshot();
        if (snapshot !== null) await write(snapshot);
      }
    })();
    return closePromise;
  }

  return { schedule, close };
}

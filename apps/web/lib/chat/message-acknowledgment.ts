// Receipts refer to exact client-generated user-message IDs. A stream for a
// different/older turn never acknowledges this prompt.
const waiting = new Map<string, Set<() => void>>();

export function acknowledgeUserMessage(id: string) {
  for (const notify of waiting.get(id) ?? []) notify();
}

export function observeUserMessageAcknowledgment(id: string) {
  let notify!: () => void;
  const promise = new Promise<true>((resolve) => {
    notify = () => resolve(true);
  });
  const listeners = waiting.get(id) ?? new Set<() => void>();
  listeners.add(notify);
  waiting.set(id, listeners);
  return {
    promise,
    dispose() {
      listeners.delete(notify);
      if (listeners.size === 0) waiting.delete(id);
    },
  };
}

export async function sendUntilAcknowledged(
  id: string,
  send: () => Promise<unknown>,
  verifyPersisted: () => Promise<boolean>,
): Promise<boolean> {
  const observer = observeUserMessageAcknowledgment(id);
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let probeCount = 0;
  // Normally the receipt arrives immediately. If ingress was temporarily
  // unavailable, the durable workflow retries it; probe a few times for the
  // exact row without waiting hours for a successful generation to end.
  const verify = async () => {
    try {
      return await verifyPersisted();
    } catch {
      return false;
    }
  };
  function scheduleProbe() {
    if (settled || probeCount >= 4) return;
    timer = setTimeout(
      async () => {
        probeCount++;
        if (settled) return;
        if (await verify()) acknowledgeUserMessage(id);
        else scheduleProbe();
      },
      1_500 * 2 ** probeCount,
    );
  }
  scheduleProbe();
  // Observe rejection even after the receipt so the long-running background
  // stream cannot produce an unhandled rejection.
  const completed = Promise.resolve()
    .then(send)
    .catch(() => undefined)
    .then(async () => {
      if (settled) return true;
      return verify();
    });
  try {
    return await Promise.race([observer.promise, completed]);
  } finally {
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    observer.dispose();
  }
}

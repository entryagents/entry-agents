/**
 * Bound the caller's wait, not the underlying operation. An elapsed deadline
 * is not evidence that a remote operation failed or was cancelled.
 * Observe late rejections and release every timer/listener on every outcome.
 */
function runDeadline<T>(
  operation: (() => Promise<T>) | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      cleanup();
      resolve(undefined);
    };
    timer = setTimeout(onAbort, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (!operation) return;
    Promise.resolve()
      .then(() => (settled ? undefined : operation()))
      .then((value) => {
        if (settled) return;
        cleanup();
        resolve(value);
      })
      .catch((error: unknown) => {
        if (settled) return;
        cleanup();
        reject(error);
      });
  });
}

export function waitWithinDeadline<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T | undefined> {
  return runDeadline(operation, timeoutMs, signal);
}

export async function delayUntilAbort(
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  await runDeadline(undefined, timeoutMs, signal);
}

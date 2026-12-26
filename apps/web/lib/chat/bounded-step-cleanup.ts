/**
 * Remote connection shutdown is best effort after a model step has already
 * settled. A wedged MCP transport must not hold the durable retry/result for
 * minutes. The late promise is observed so rejection never leaks.
 */
export async function settleBestEffortWithin(
  operation: () => Promise<unknown>,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve()
        .then(operation)
        .catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

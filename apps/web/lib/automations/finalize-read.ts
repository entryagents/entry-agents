// A disconnected read can be repeated, unlike publication or a database write.
// Keep this allowlist narrow: no retry for permissions, constraints, cancellation,
// unknown failures, or errors encountered after an external effect.
const transientConnectionCodes = new Set([
  "08003",
  "08006",
  "57P01",
  "CONNECTION_CLOSED",
  "CONNECT_TIMEOUT",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
]);

function isTransientConnectionError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 4; depth++) {
    if (typeof current !== "object" || current === null) return false;
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === "string") {
      return transientConnectionCodes.has(candidate.code);
    }
    current = candidate.cause;
  }
  return false;
}

/** Use only for the initial, read-only managed-run lookup. Never wrap a
 * finalization transaction, publication, notification, or scheduler dispatch.
 */
export async function retryManagedRunLookup<T>(
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!isTransientConnectionError(error)) throw error;
    return await read();
  }
}

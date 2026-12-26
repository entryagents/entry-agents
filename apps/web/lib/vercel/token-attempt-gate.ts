export const VERCEL_TOKEN_FAILURE_COOLDOWN_MS = 60_000;
const MAX_FAILURE_KEYS = 1024;

type TokenOperation = "get" | "refresh";

/** Coalesce in-flight token operations and suppress repeat failures for the
 * same account version on a warm worker. Never cache successful credentials.
 * An account relink/update changes the key and immediately permits recovery.
 */
export function createVercelTokenAttemptGate<T>(
  options: {
    now?: () => number;
    cooldownMs?: number;
    onFailure?: () => void;
  } = {},
) {
  const now = options.now ?? Date.now;
  const cooldownMs = options.cooldownMs ?? VERCEL_TOKEN_FAILURE_COOLDOWN_MS;
  const failures = new Map<string, number>();
  const inflight = new Map<
    string,
    { operation: TokenOperation; promise: Promise<T | null> }
  >();

  function isCooling(key: string): boolean {
    const until = failures.get(key);
    if (until !== undefined && until > now()) return true;
    if (until !== undefined) failures.delete(key);
    return false;
  }

  async function run(
    accountVersion: string,
    operation: TokenOperation,
    attempt: () => Promise<T | null>,
  ): Promise<T | null> {
    const key = `${accountVersion}:${operation}`;
    // Failed getAccessToken already tried proactive refresh when appropriate.
    // A failed forced refresh must not suppress reads of another still-valid
    // credential (e.g. a resource-specific permission error).
    if (
      isCooling(key) ||
      (operation === "refresh" && isCooling(`${accountVersion}:get`))
    )
      return null;

    const active = inflight.get(accountVersion);
    if (active) {
      const result = await active.promise;
      // A get can consume a successful refresh result. A force refresh
      // requested alongside a successful get still needs its own attempt.
      if (
        (operation === "refresh" &&
          active.operation === "get" &&
          result !== null) ||
        (operation === "get" &&
          active.operation === "refresh" &&
          result === null)
      )
        return run(accountVersion, operation, attempt);
      return result;
    }

    const promise: Promise<T | null> = Promise.resolve()
      .then(attempt)
      .catch(() => null)
      .then((result) => {
        if (result === null) {
          if (failures.size >= MAX_FAILURE_KEYS) {
            for (const [oldKey, until] of failures) {
              if (until <= now()) failures.delete(oldKey);
            }
            while (failures.size >= MAX_FAILURE_KEYS) {
              const oldest = failures.keys().next().value;
              if (oldest === undefined) break;
              failures.delete(oldest);
            }
          }
          failures.set(key, now() + cooldownMs);
          options.onFailure?.();
        } else {
          failures.delete(key);
        }
        return result;
      })
      .finally(() => {
        if (inflight.get(accountVersion)?.promise === promise) {
          inflight.delete(accountVersion);
        }
      });
    inflight.set(accountVersion, { operation, promise });
    return promise;
  }

  return { run };
}

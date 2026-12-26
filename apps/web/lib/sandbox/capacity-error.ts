/** A temporary physical workspace capacity limit, not a payment failure or
 * evidence that any existing workspace is safe to stop. */
export const SANDBOX_CAPACITY_ERROR_CODE = "SANDBOX_CONCURRENCY_LIMIT_REACHED";

export class SandboxCapacityUnavailableError extends Error {
  readonly code = SANDBOX_CAPACITY_ERROR_CODE;

  constructor(message: string) {
    super(`${SANDBOX_CAPACITY_ERROR_CODE}: ${message}`);
    this.name = "SandboxCapacityUnavailableError";
  }
}

export function isSandboxCapacityUnavailableMessage(
  message: string | null | undefined,
): boolean {
  return Boolean(message?.startsWith(`${SANDBOX_CAPACITY_ERROR_CODE}:`));
}

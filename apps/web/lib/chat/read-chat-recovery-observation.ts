import { waitWithinDeadline } from "./monitor-deadline";

/** Recovery GETs observe work; they never stop a server-side run. A stalled
 * browser request must not own the only viewer recovery slot indefinitely. */
export const CHAT_RECOVERY_READ_DEADLINE_MS = 10_000;

export async function readChatRecoveryObservation(
  url: string,
  isCurrent: () => boolean,
  timeoutMs = CHAT_RECOVERY_READ_DEADLINE_MS,
): Promise<unknown> {
  const controller = new AbortController();
  try {
    return await waitWithinDeadline(async () => {
      if (!isCurrent()) return undefined;
      const response = await fetch(url, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (controller.signal.aborted || !response.ok || !isCurrent())
        return undefined;
      const payload: unknown = await response.json();
      return !controller.signal.aborted && isCurrent() ? payload : undefined;
    }, timeoutMs);
  } finally {
    // Release the underlying read if possible. Even a transport that ignores
    // abort cannot return a late payload through the settled deadline promise.
    controller.abort();
  }
}

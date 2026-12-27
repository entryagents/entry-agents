import "server-only";
import { getRun } from "workflow/api";

const STATUS_DEADLINE_MS = 3_000;
type Observation = "live" | "terminal" | "unknown";

/** Read only the bound run status. Terminal and unknown runs retain their
 * claim: completion, failure, missing metadata and attempt counters cannot
 * prove that a previous invocation did not dispatch a provider allocation. */
export async function observeProvisioningRun(
  runId: string,
): Promise<Observation> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = (async (): Promise<Observation> => {
      try {
        const status = await getRun(runId).status;
        if (status === "pending" || status === "running") return "live";
        if (
          status === "completed" ||
          status === "failed" ||
          status === "cancelled"
        )
          return "terminal";
      } catch {
        // Missing, expired, or transport failure: not a safe retry signal.
      }
      return "unknown";
    })();
    return await Promise.race([
      read,
      new Promise<Observation>((resolve) => {
        timer = setTimeout(() => resolve("unknown"), STATUS_DEADLINE_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

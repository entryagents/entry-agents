import { getRun } from "workflow/api";

/**
 * Classify failures thrown while looking up a Workflow SDK run.
 *
 * `getRun(id)` returns a handle for any id -- the platform call happens on
 * `.status` / `.getReadable()`. Only two outcomes prove a stored run id is
 * dead: the run does not exist, or it aged out of retention. The SDK
 * signals both with dedicated error classes exported from `workflow/errors`
 * (`WorkflowRunNotFoundError`, `RunExpiredError`).
 *
 * Everything else -- `WorkflowWorldError`, `ThrottleError`, network
 * failures, deployment mismatches, plain `Error`s -- is transient: the run
 * may well be alive and mid-stream. Clearing a live run's `activeStreamId`
 * orphans it, and the next submit then starts a *second* workflow for the
 * same chat, duplicating the response and the billing. Callers must treat
 * an unknown failure as "cannot determine", never as "gone".
 *
 * Matched by error name (and `code`) so a wrapped or re-thrown error still
 * classifies correctly.
 */

const DEFINITELY_GONE_RUN_ERROR_NAMES: ReadonlySet<string> = new Set([
  "WorkflowRunNotFoundError",
  "RunExpiredError",
]);

function readErrorField(error: unknown, field: "name" | "code"): unknown {
  if (error instanceof Error) {
    return (error as unknown as Record<string, unknown>)[field];
  }

  if (error !== null && typeof error === "object") {
    return (error as Record<string, unknown>)[field];
  }

  return undefined;
}

/**
 * True only when the error proves the run no longer exists (or has aged
 * out of retention), i.e. when a stored `activeStreamId` is safe to clear.
 * Everything else is transient and must NOT clear a possibly-live run.
 */
export function isDefinitelyGoneRunError(error: unknown): boolean {
  const name = readErrorField(error, "name");
  if (typeof name === "string" && DEFINITELY_GONE_RUN_ERROR_NAMES.has(name)) {
    return true;
  }

  const code = readErrorField(error, "code");
  return typeof code === "string" && DEFINITELY_GONE_RUN_ERROR_NAMES.has(code);
}

/**
 * Bounded run-state verification used by the reconnect/reconcile routes.
 *
 * Returns:
 * - "alive": the run is pending/running (must not be cleared).
 * - "gone": the run definitively does not exist, has aged out of
 *   retention, or reached a terminal state (safe to clear).
 * - "unknown": the lookup itself kept failing transiently. Callers pick
 *   their own retry response, but must preserve the active stream pointer
 *   until the run's terminal state is proven.
 */
export type RunStateOutcome = "alive" | "gone" | "unknown";

export type WorkflowTerminalStatus = "completed" | "failed" | "cancelled";

export interface RunStateVerification {
  outcome: RunStateOutcome;
  terminalStatus?: WorkflowTerminalStatus;
}

const VERIFY_ATTEMPTS = 3;
const VERIFY_RETRY_DELAYS_MS = [0, 150, 400];

export async function verifyRunStateWithStatus(
  runId: string,
): Promise<RunStateVerification> {
  let lastError: unknown = undefined;

  for (let attempt = 0; attempt < VERIFY_ATTEMPTS; attempt++) {
    const delay = VERIFY_RETRY_DELAYS_MS[attempt] ?? 0;
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }

    try {
      const status = await getRun(runId).status;

      if (status === "pending" || status === "running") {
        return { outcome: "alive" };
      }

      if (
        status === "completed" ||
        status === "failed" ||
        status === "cancelled"
      ) {
        return { outcome: "gone", terminalStatus: status };
      }

      // A newer SDK/World status or invalid payload cannot prove that a
      // previously started run is terminal. Retry, then fail closed.
      lastError = new Error("Unrecognized Workflow run status");
    } catch (error) {
      if (isDefinitelyGoneRunError(error)) {
        return { outcome: "gone" };
      }
      lastError = error;
    }
  }

  console.error(
    `[workflow-run-recovery] run state for ${runId} stayed unverifiable after ${VERIFY_ATTEMPTS} attempts:`,
    lastError instanceof Error ? lastError.message : lastError,
  );
  return { outcome: "unknown" };
}

export async function verifyRunState(runId: string): Promise<RunStateOutcome> {
  const result = await verifyRunStateWithStatus(runId);
  return result.outcome;
}

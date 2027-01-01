import type { createWorld } from "@workflow/world-postgres";

type RunReader = Readonly<{
  runs: {
    get: (
      id: string,
      options: { resolveData: "none" },
    ) => Promise<
      Pick<
        Awaited<ReturnType<ReturnType<typeof createWorld>["runs"]["get"]>>,
        "runId" | "workflowName" | "deploymentId"
      >
    >;
  };
}>;

export type RetainedRunReleaseObservation =
  | Readonly<{
      kind: "observed";
      runId: string;
      workflowName: string;
      releaseSha: string;
      deploymentId: string;
    }>
  | Readonly<{ kind: "unverified" }>;

function bounded(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    new TextEncoder().encode(value).byteLength <= 256 &&
    !value.includes("\0")
  );
}

/** Read-only predecessor release observation for a future admission owner.
 *
 * The caller must select the predecessor run ID and exact compiled workflow
 * name from the authorized, locked application continuation receipt, and use
 * the independently configured local PostgreSQL World. The function has no
 * authority to read an arbitrary client-selected run, choose the serving
 * release for a new turn, prove worker identity, or dispatch/retry a run.
 * Mutable run attributes and serialized input are deliberately not used.
 * An absent/error/mismatched run is unverified, never proof of no enqueue.
 */
export async function observeRetainedRunRelease(
  world: RunReader,
  expected: Readonly<{ runId: string; workflowName: string }>,
): Promise<RetainedRunReleaseObservation> {
  const unverified = { kind: "unverified" } as const;
  if (!bounded(expected.runId) || !bounded(expected.workflowName))
    return unverified;
  try {
    const run = await world.runs.get(expected.runId, { resolveData: "none" });
    if (
      run.runId !== expected.runId ||
      run.workflowName !== expected.workflowName ||
      typeof run.deploymentId !== "string" ||
      run.deploymentId.length !== 46 ||
      !/^entry-[0-9a-f]{40}$/.test(run.deploymentId)
    )
      return unverified;
    const releaseSha = run.deploymentId.slice("entry-".length);
    if (releaseSha === "0".repeat(40)) return unverified;
    return {
      kind: "observed",
      runId: run.runId,
      workflowName: run.workflowName,
      releaseSha,
      deploymentId: run.deploymentId,
    };
  } catch {
    // No retry, cancellation, recovery or inference authorization on read
    // uncertainty. Only the existing admission owner's reconciliation may
    // decide how to handle a retained intent.
    return unverified;
  }
}

import type { ScheduledLegacyDeletedReference } from "@/lib/sandbox/legacy-deleted-reference";
import type { ScheduledReceiptSettlement } from "@/lib/sandbox/admission-receipt-settlement";
import {
  canOperateOnSandbox,
  clearSandboxState,
  isSandboxNotFoundError,
  isRetiredSandboxState,
} from "@/lib/sandbox/utils";

/**
 * Durable replacement for the old fire-and-forget `after()` callback that
 * used to do this work inline inside the archive request handler (see
 * lib/sandbox/archive-session.ts). That approach silently dropped the
 * sandbox-stop step at least once in production: a session ended up with
 * status "archived" but sandboxState never cleared and lifecycleState
 * stuck at "active" forever, because the callback never ran (not even its
 * own catch block fired -- lifecycleError stayed null). Since there's no
 * durable record of that background work, nothing could ever retry it and
 * the session was permanently stuck 409-ing on every unarchive attempt.
 *
 * Routing this through the Workflow SDK instead means the platform
 * persists the run and can resume/retry it even if the invoking function
 * is torn down mid-flight (e.g. a deploy landing at the wrong moment),
 * instead of the work vanishing with no trace.
 */
async function finalizeArchivedSandboxStep(
  sessionId: string,
  logPrefix: string,
  receiptSettlement?:
    | ScheduledReceiptSettlement
    | ScheduledLegacyDeletedReference,
): Promise<{
  action: "stopped" | "already-clear" | "skipped";
  reason?: string;
}> {
  "use step";

  if (receiptSettlement) {
    if (receiptSettlement.sessionId !== sessionId)
      return { action: "skipped", reason: "receipt-session-mismatch" };
    if ("kind" in receiptSettlement) {
      if (receiptSettlement.kind !== "legacy-deleted-reference")
        return { action: "skipped", reason: "unknown-reconciliation-kind" };
      const { settleLegacyDeletedReference } =
        await import("@/lib/sandbox/legacy-deleted-reference");
      try {
        return (await settleLegacyDeletedReference(receiptSettlement))
          ? { action: "stopped" }
          : { action: "skipped", reason: "legacy-deletion-unconfirmed" };
      } catch {
        return { action: "skipped", reason: "legacy-deletion-unconfirmed" };
      }
    }
    const { settleScheduledReceipt } =
      await import("@/lib/sandbox/verified-cleanup-maintenance");
    try {
      return (await settleScheduledReceipt(receiptSettlement))
        ? { action: "stopped" }
        : { action: "skipped", reason: "receipt-unconfirmed" };
    } catch {
      return { action: "skipped", reason: "receipt-unconfirmed" };
    }
  }

  const { getSessionById, updateSession } = await import("@/lib/db/sessions");

  const session = await getSessionById(sessionId);
  if (!session || session.status !== "archived") {
    return { action: "skipped", reason: "not-archived" };
  }
  if (isRetiredSandboxState(session.sandboxState)) {
    return { action: "skipped", reason: "retired-workspace-retained" };
  }
  if (!canOperateOnSandbox(session.sandboxState)) {
    return { action: "already-clear" };
  }

  if (session.sandboxState.type === "boxd") {
    const { cleanupBoxdWorkspace } =
      await import("@/lib/sandbox/verified-boxd-cleanup");
    const { VerifiedDeleteDisabledError } =
      await import("@/lib/sandbox/verified-cleanup-core");
    try {
      return (await cleanupBoxdWorkspace(sessionId, { requireArchived: true }))
        ? { action: "stopped" }
        : { action: "skipped", reason: "workspace-busy" };
    } catch (error) {
      // A deliberate operator safety gate cannot succeed via a Workflow
      // retry. Preserve all recovery references. Real failures still throw.
      if (error instanceof VerifiedDeleteDisabledError) {
        return { action: "skipped", reason: "verified-delete-disabled" };
      }
      throw error;
    }
  }
  try {
    const { connectSandbox } = await import("@entry-agents/sandbox");
    const sandbox = await connectSandbox(session.sandboxState);
    if (sandbox.destroy) {
      await sandbox.destroy();
    } else {
      await sandbox.stop();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!isSandboxNotFoundError(message)) {
      // Genuinely transient (network blip, cold sandbox API, etc). Record
      // what happened but re-throw so the workflow step is retried by the
      // platform instead of us silently giving up after one attempt.
      await updateSession(sessionId, {
        lifecycleError: `${logPrefix} Archive finalization attempt failed: ${message}`,
      });
      throw error;
    }
    // Sandbox is already gone (e.g. it auto-expired before we got to it) --
    // that's fine, there's nothing left to stop, just clear our records.
  }

  const latest = await getSessionById(sessionId);
  if (!latest || latest.status !== "archived") {
    return { action: "skipped", reason: "no-longer-archived" };
  }

  if (isRetiredSandboxState(latest.sandboxState)) {
    return { action: "skipped", reason: "retired-workspace-retained" };
  }

  await updateSession(sessionId, {
    snapshotUrl: null,
    snapshotCreatedAt: null,
    sandboxState: clearSandboxState(latest.sandboxState),
    lifecycleState: "archived",
    sandboxExpiresAt: null,
    hibernateAfter: null,
    lifecycleError: null,
  });

  return { action: "stopped" };
}

export async function archiveSandboxStopWorkflow(
  sessionId: string,
  logPrefix: string,
  receiptSettlement?:
    | ScheduledReceiptSettlement
    | ScheduledLegacyDeletedReference,
) {
  "use workflow";
  return finalizeArchivedSandboxStep(sessionId, logPrefix, receiptSettlement);
}

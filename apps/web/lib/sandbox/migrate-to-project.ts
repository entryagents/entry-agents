import "server-only";

import { connectSandbox } from "@entry-agents/sandbox";
import { getUserBillingState } from "@/lib/billing/credit-ledger";
import { getPlanDefinition } from "@/lib/billing/plans";
import {
  getSandboxPlanPolicy,
  getSandboxRuntimeHandle,
  getSessionSandboxGroupKey,
} from "@/lib/billing/sandbox-limits";
import {
  getSessionsByUserId,
  updateSession,
  type SessionRecord,
} from "@/lib/db/sessions";
import { isUserAdmin } from "@/lib/db/users";
import { clearSandboxState, isRetiredSandboxState } from "./utils";

/**
 * When a dedicated-VM user (Builder / Admin) moves a chat that already has its
 * own VM into a project that already owns a shared project VM, snapshot the
 * moved chat's VM (deterministic overwrite, 14-day retention), stop/delete the
 * redundant VM, and detach its sandboxState so the next run attaches cleanly
 * to the project's single shared sandbox.
 *
 * Free and Plus users never take snapshots (they already share 1 VM globally).
 */
export async function migrateSessionToProjectSandbox(params: {
  session: SessionRecord;
  targetProjectId: string;
}): Promise<void> {
  const movedHandle = getSandboxRuntimeHandle(params.session.sandboxState);
  if (!movedHandle || !params.session.sandboxState) {
    return;
  }
  // Moving a folder is metadata-only for Boxd until a verified copy and
  // atomic writer fence exist. Native snapshot/stop here could interrupt
  // another live chat or overwrite the only recovery point.
  if (
    params.session.sandboxState.type === "boxd" ||
    isRetiredSandboxState(params.session.sandboxState)
  )
    return;

  const [isAdmin, billingState, userSessions] = await Promise.all([
    isUserAdmin(params.session.userId).catch(() => false),
    getUserBillingState(params.session.userId).catch(() => null),
    getSessionsByUserId(params.session.userId).catch(() => []),
  ]);

  const plan = getPlanDefinition(billingState?.plan);
  const policy = getSandboxPlanPolicy(plan.id, isAdmin);
  // Free & Plus share 1 VM globally and never take snapshots.
  if (policy.sharedVm) {
    return;
  }

  const targetGroupKey = getSessionSandboxGroupKey({
    id: params.session.id,
    projectId: params.targetProjectId,
    repoOwner: params.session.repoOwner,
    repoName: params.session.repoName,
  });

  // Check whether the target project already has a primary VM different from
  // the moved session's VM.
  const projectPrimary = userSessions.find((other) => {
    if (other.id === params.session.id || other.status === "archived") {
      return false;
    }
    if (!other.sandboxState) return false;
    const otherHandle = getSandboxRuntimeHandle(other.sandboxState);
    if (!otherHandle || otherHandle === movedHandle) return false;
    return getSessionSandboxGroupKey(other) === targetGroupKey;
  });

  if (!projectPrimary) {
    // First VM in this project — it simply becomes the project's primary VM.
    return;
  }

  // Only stop/delete the old VM if no other non-archived session still uses it.
  const sharedElsewhere = userSessions.some(
    (other) =>
      other.id !== params.session.id &&
      other.status !== "archived" &&
      getSandboxRuntimeHandle(other.sandboxState) === movedHandle,
  );

  let savedSnapshotId: string | null = null;
  if (!sharedElsewhere) {
    try {
      const oldSandbox = await connectSandbox({
        state: params.session.sandboxState,
        options: { createIfMissing: false },
      });
      if (typeof oldSandbox.snapshot === "function") {
        try {
          const snap = await oldSandbox.snapshot();
          if (snap?.snapshotId) {
            savedSnapshotId = snap.snapshotId;
          }
        } catch (err) {
          console.warn(
            `[sandbox] Snapshot failed while migrating session ${params.session.id} into project ${params.targetProjectId}:`,
            err instanceof Error ? err.message : err,
          );
        }
      }
      await oldSandbox.stop().catch(() => {});
    } catch {
      // Old VM may already be stopped/deleted.
    }
  }

  await updateSession(params.session.id, {
    sandboxState: clearSandboxState(params.session.sandboxState),
    ...(savedSnapshotId
      ? { snapshotUrl: savedSnapshotId, snapshotCreatedAt: new Date() }
      : {}),
  }).catch(() => {});
}

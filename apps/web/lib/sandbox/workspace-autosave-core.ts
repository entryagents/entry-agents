import { hasPersonalWorkspaceMarker } from "@entry-agents/sandbox/state.js";

type CheckpointRow = {
  id: string;
  sandboxState?: unknown;
  status: string;
  projectId: string | null;
  repoOwner: string | null;
  repoName: string | null;
  lifecycleVersion: number;
  lifecycleRunId: string | null;
  snapshotCreatedAt: Date | null;
  snapshotSizeBytes: number | null;
  snapshotUrl: string | null;
  lastActivityAt: Date | null;
  sandboxProvisioningRunId: string | null;
  lifecycleState: string | null;
  activeSandboxCommand?: { cmdId: string } | null;
};
/** A queued checkpoint is a save request, not permission to wake a VM.
 * A legacy null lifecycle remains eligible only for an actual passive connection. */
export function isCheckpointableLifecycle(
  lifecycleState: string | null | undefined,
): boolean {
  return lifecycleState == null || lifecycleState === "active";
}

/** Compare machine membership, pointer, generation and owner marker. Never
 * publish a checkpoint from an old machine or overwritten command lease. */
export function canPublishWorkspaceCheckpoint(
  before: readonly CheckpointRow[],
  after: readonly CheckpointRow[],
  sessionId: string,
  marker: string,
): boolean {
  return (
    before.length === after.length &&
    before.every((row) => !hasPersonalWorkspaceMarker(row.sandboxState)) &&
    after.every((row) => !hasPersonalWorkspaceMarker(row.sandboxState)) &&
    after.every((row) => {
      const old = before.find((s) => s.id === row.id);
      return Boolean(
        old &&
        checkpointWorkspaceScope(row) === checkpointWorkspaceScope(old) &&
        row.lifecycleVersion === old.lifecycleVersion &&
        row.lifecycleState === old.lifecycleState &&
        row.lifecycleRunId === old.lifecycleRunId &&
        !row.lifecycleRunId?.startsWith("verified-cleanup:") &&
        row.snapshotUrl === old.snapshotUrl &&
        row.snapshotCreatedAt?.getTime() === old.snapshotCreatedAt?.getTime() &&
        row.snapshotSizeBytes === old.snapshotSizeBytes &&
        row.lastActivityAt?.getTime() === old.lastActivityAt?.getTime() &&
        !row.sandboxProvisioningRunId &&
        !["hibernating", "migrating", "provisioning", "restoring"].includes(
          row.lifecycleState ?? "",
        ) &&
        (row.id === sessionId
          ? row.status !== "archived" &&
            isCheckpointableLifecycle(row.lifecycleState) &&
            row.activeSandboxCommand?.cmdId === marker
          : !row.activeSandboxCommand),
      );
    })
  );
}

export function checkpointWorkspaceScope(row: {
  id: string;
  projectId?: string | null;
  repoOwner?: string | null;
  repoName?: string | null;
}): string {
  if (row.projectId) return "project:" + row.projectId;
  if (row.repoOwner && row.repoName)
    return (
      "repo:" + row.repoOwner.toLowerCase() + "/" + row.repoName.toLowerCase()
    );
  return "session:" + row.id;
}
export function isUnambiguousCheckpointGroup(
  rows: readonly {
    id: string;
    sandboxState?: unknown;
    projectId?: string | null;
    repoOwner?: string | null;
    repoName?: string | null;
  }[],
  sessionId: string,
): boolean {
  const selected = rows.find((r) => r.id === sessionId);
  return Boolean(
    selected &&
    rows.every(
      (r) =>
        !hasPersonalWorkspaceMarker(r.sandboxState) &&
        checkpointWorkspaceScope(r) === checkpointWorkspaceScope(selected),
    ),
  );
}

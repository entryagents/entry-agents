import type { SandboxState } from "@entry-agents/sandbox";
import { hasPersonalWorkspaceMarker } from "@entry-agents/sandbox/state.js";
import { isSandboxCapacityUnavailableMessage } from "./capacity-error";
import { isSandboxCapacityQueuedMessage } from "./admission-errors";
import { isSandboxActive } from "./utils";
import {
  hasRetainedLegacyWorkspace,
  WorkspaceDemandRecoveryError,
  PROVISIONING_STATE_UNKNOWN_NOTICE,
  PROVISIONING_RECOVERY_REQUIRED_NOTICE,
  PROVISIONING_STILL_RUNNING_NOTICE,
} from "./provisioning-blockers";

type WorkspaceRow = {
  status?: string | null;
  lifecycleState?: string | null;
  lifecycleError?: string | null;
  lifecycleRunId?: string | null;
  sandboxProvisioningRunId?: string | null;
  sandboxState?: SandboxState | null;
};
export const PERSONAL_WORKSPACE_RECOVERY_NOTICE =
  "Personal workspace requires scoped recovery. No replacement workspace was started.";

type GateResult = {
  sandboxState: SandboxState;
  waitedForMigration?: boolean;
  migrationRunId?: string;
};

export class WorkspaceDemandCapacityError extends Error {
  constructor() {
    super(
      "Cloud workspace capacity is currently unavailable. This workspace operation did not start. Retry after another workspace finishes or your requested workspace is ready. Existing workspaces and completed chat output are retained.",
    );
    this.name = "WorkspaceDemandCapacityError";
  }
}

/** Only a currently active, attached handle can be connected by a tool. A
 * retained machine ID is not permission to wake a backup or paused VM. */
export function isVerifiedDemandWorkspace(
  row: WorkspaceRow,
): row is WorkspaceRow & { sandboxState: SandboxState } {
  if (
    hasPersonalWorkspaceMarker(row.sandboxState) ||
    row.status === "archived" ||
    (row.lifecycleState !== "active" && row.lifecycleState != null) ||
    !isSandboxActive(row.sandboxState)
  )
    return false;
  const state = row.sandboxState;
  return (
    state.type !== "boxd" ||
    (typeof state.machineName === "string" &&
      state.machineName.length > 0 &&
      !/^entry-undefined(?:-|$)/.test(state.machineName))
  );
}

export function createWorkspaceDemandGate(options: {
  read: () => Promise<WorkspaceRow | null | undefined>;
  kick: () => Promise<{ status: string; reason?: string }>;
  readAdmission: () => Promise<{ status: string } | null>;
  touch: () => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  checkCancelled: () => void;
  onCapacityBlocked: (error: WorkspaceDemandCapacityError) => void;
  onRetainedWorkspaceBlocked: (error: WorkspaceDemandRecoveryError) => void;
}) {
  let inFlight: Promise<GateResult> | undefined;
  let blocked:
    | WorkspaceDemandCapacityError
    | WorkspaceDemandRecoveryError
    | undefined;
  async function prepare(): Promise<GateResult> {
    let kicked = false;
    let checkedExternalAdmission = false;
    let waitedForMigration = false;
    let migrationRunId: string | undefined;
    const started = options.now();
    const bootDeadline = started + 120_000;
    const migrationDeadline = started + 180_000;
    while (true) {
      options.checkCancelled();
      const current = await options.read();
      options.checkCancelled();
      if (
        !current ||
        current.status === "archived" ||
        current.lifecycleState === "archived"
      )
        throw new Error("Workspace session is unavailable or archived");
      if (hasPersonalWorkspaceMarker(current.sandboxState))
        throw new WorkspaceDemandRecoveryError(
          PERSONAL_WORKSPACE_RECOVERY_NOTICE,
        );
      if (
        current.lifecycleState === "migrating" ||
        current.lifecycleState === "hibernating"
      ) {
        if (current.lifecycleState === "migrating") {
          waitedForMigration = true;
          migrationRunId = current.lifecycleRunId ?? migrationRunId;
        }
        if (options.now() >= migrationDeadline)
          throw new Error(
            "Workspace backup or migration is still in progress. Retry after it finishes.",
          );
        await options.sleep(750);
        continue;
      }
      if (hasRetainedLegacyWorkspace(current.sandboxState))
        throw new WorkspaceDemandRecoveryError();
      if (isVerifiedDemandWorkspace(current)) {
        if (current.sandboxState.type === "boxd") await options.touch();
        options.checkCancelled();
        return {
          sandboxState: current.sandboxState,
          ...(waitedForMigration ? { waitedForMigration: true } : {}),
          ...(migrationRunId ? { migrationRunId } : {}),
        };
      }
      if (current.sandboxProvisioningRunId && !checkedExternalAdmission) {
        checkedExternalAdmission = true;
        const admission = await options.readAdmission();
        options.checkCancelled();
        if (
          admission?.status === "waiting" ||
          admission?.status === "uncertain"
        )
          throw new WorkspaceDemandCapacityError();
      }
      if (current.lifecycleState === "failed") {
        const capacity =
          isSandboxCapacityUnavailableMessage(current.lifecycleError) ||
          (typeof current.lifecycleError === "string" &&
            isSandboxCapacityQueuedMessage(current.lifecycleError));
        if (capacity && kicked) throw new WorkspaceDemandCapacityError();
        if (!capacity)
          throw new Error(
            `The workspace failed to start: ${current.lifecycleError ?? "Provisioning failed"}.`,
          );
      }
      // One bounded kick also observes an existing exact run. Otherwise a
      // terminal worker with a retained claim would be polled blindly for
      // 120 seconds by every tool, even though it had already completed.
      if (!kicked) {
        kicked = true;
        const result = await options.kick();
        options.checkCancelled();
        // A refusal can have completed very quickly before start() returns;
        // re-read the persisted status, never attach a returned placeholder.
        if (result.status === "skipped") {
          const afterKick = await options.read();
          options.checkCancelled();
          if (hasPersonalWorkspaceMarker(afterKick?.sandboxState))
            throw new WorkspaceDemandRecoveryError(
              PERSONAL_WORKSPACE_RECOVERY_NOTICE,
            );
          if (afterKick && isVerifiedDemandWorkspace(afterKick)) continue;
          if (result.reason === "provisioning-status-unknown")
            throw new WorkspaceDemandRecoveryError(
              PROVISIONING_STATE_UNKNOWN_NOTICE,
            );
          if (result.reason === "provisioning-recovery-required")
            throw new WorkspaceDemandRecoveryError(
              PROVISIONING_RECOVERY_REQUIRED_NOTICE,
            );
          if (hasRetainedLegacyWorkspace(afterKick?.sandboxState))
            throw new WorkspaceDemandRecoveryError();
          const message = afterKick?.lifecycleError;
          if (
            isSandboxCapacityUnavailableMessage(message) ||
            (typeof message === "string" &&
              isSandboxCapacityQueuedMessage(message))
          )
            throw new WorkspaceDemandCapacityError();
          if (afterKick?.lifecycleState === "failed")
            throw new Error(
              `The workspace failed to start: ${message ?? "Provisioning failed"}.`,
            );
        }
        continue;
      }
      if (options.now() >= bootDeadline)
        // The existing workflow stop signal preserves prior turn parts and
        // prevents the model from spending more steps on an unavailable VM.
        throw new WorkspaceDemandRecoveryError(
          PROVISIONING_STILL_RUNNING_NOTICE,
        );
      await options.sleep(500);
    }
  }
  function rememberBlocked(error: unknown) {
    if (blocked instanceof WorkspaceDemandRecoveryError || blocked === error)
      return;
    if (error instanceof WorkspaceDemandCapacityError && !blocked) {
      blocked = error;
      options.onCapacityBlocked(error);
    } else if (error instanceof WorkspaceDemandRecoveryError) {
      blocked = error;
      options.onRetainedWorkspaceBlocked(error);
    }
  }

  // Lifecycle control (e.g. explicit reconnect) must share the same recovery
  // latch, but must not use the automatic first-command provisioning path.
  async function checkRetainedControl() {
    options.checkCancelled();
    if (blocked instanceof WorkspaceDemandRecoveryError) throw blocked;
    const current = await options.read();
    options.checkCancelled();
    if (hasPersonalWorkspaceMarker(current?.sandboxState)) {
      const error = new WorkspaceDemandRecoveryError(
        PERSONAL_WORKSPACE_RECOVERY_NOTICE,
      );
      rememberBlocked(error);
      throw error;
    }
    if (hasRetainedLegacyWorkspace(current?.sandboxState)) {
      const error = new WorkspaceDemandRecoveryError();
      rememberBlocked(error);
      throw error;
    }
  }

  const gate = async () => {
    options.checkCancelled();
    if (blocked) throw blocked;
    if (!inFlight) {
      inFlight = prepare()
        .catch((error: unknown) => {
          rememberBlocked(error);
          throw error;
        })
        .finally(() => {
          inFlight = undefined;
        });
    }
    return inFlight;
  };
  return Object.assign(gate, { checkRetainedControl });
}

import type { SandboxState } from "@entry-agents/sandbox";
import { isSandboxCapacityUnavailableMessage } from "./capacity-error";
import { isSandboxCapacityQueuedMessage } from "./admission-errors";
import { isSandboxActive } from "./utils";

type WorkspaceRow = {
  status?: string | null;
  lifecycleState?: string | null;
  lifecycleError?: string | null;
  lifecycleRunId?: string | null;
  sandboxProvisioningRunId?: string | null;
  sandboxState?: SandboxState | null;
};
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
  kick: () => Promise<{ status: string }>;
  readAdmission: () => Promise<{ status: string } | null>;
  touch: () => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  checkCancelled: () => void;
  onCapacityBlocked: (error: WorkspaceDemandCapacityError) => void;
}) {
  let inFlight: Promise<GateResult> | undefined;
  let capacityBlocked: WorkspaceDemandCapacityError | undefined;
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
      if (
        !current ||
        current.status === "archived" ||
        current.lifecycleState === "archived"
      )
        throw new Error("Workspace session is unavailable or archived");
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
      if (isVerifiedDemandWorkspace(current)) {
        if (current.sandboxState.type === "boxd") await options.touch();
        return {
          sandboxState: current.sandboxState,
          ...(waitedForMigration ? { waitedForMigration: true } : {}),
          ...(migrationRunId ? { migrationRunId } : {}),
        };
      }
      if (current.sandboxProvisioningRunId && !checkedExternalAdmission) {
        checkedExternalAdmission = true;
        const admission = await options.readAdmission();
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
      if (!current.sandboxProvisioningRunId && !kicked) {
        kicked = true;
        const result = await options.kick();
        // A refusal can have completed very quickly before start() returns;
        // re-read the persisted status, never attach a returned placeholder.
        if (result.status === "skipped") {
          const afterKick = await options.read();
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
        throw new Error(
          "Workspace did not finish starting. Retry once it is ready.",
        );
      await options.sleep(500);
    }
  }
  return async () => {
    if (capacityBlocked) throw capacityBlocked;
    if (!inFlight) {
      inFlight = prepare()
        .catch((error: unknown) => {
          if (error instanceof WorkspaceDemandCapacityError) {
            capacityBlocked = error;
            options.onCapacityBlocked(error);
          }
          throw error;
        })
        .finally(() => {
          inFlight = undefined;
        });
    }
    return inFlight;
  };
}

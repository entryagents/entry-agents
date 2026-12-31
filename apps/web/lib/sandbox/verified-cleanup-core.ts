/** Expected operator safety refusal before a cleanup claim or provider call. */
export class VerifiedDeleteDisabledError extends Error {
  constructor() {
    super(
      "Verified VM deletion is disabled for this machine. Machine retained until all workspace writers can be quiesced.",
    );
    this.name = "VerifiedDeleteDisabledError";
  }
}

/** Operator-only canary: never enable in a shared environment until every
 * mutable workspace path has atomic admission + background process quiescence. */
export function isVerifiedDeleteEnabled(
  env: Record<string, string | undefined>,
  machineId?: string,
): boolean {
  return (
    env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE === "isolated-canary" &&
    Boolean(machineId) &&
    env.ENTRY_VERIFIED_BOXD_DELETE_CANARY_MACHINE_ID === machineId
  );
}

/** Scheduling hint only. Every claim/receipt repeats the actual gate and
 * owner-plan check. The hosting VM is never a terminal cleanup candidate. */
export function isSharedTerminalMachineEligible(
  env: Record<string, string | undefined>,
  machineId?: string,
): boolean {
  return (
    Boolean(machineId) &&
    env.ENTRY_HOSTING_BOXD_MACHINE_ID?.trim() !== machineId &&
    isVerifiedDeleteEnabled(env, machineId)
  );
}

/** The destructive boundary: persist a verified current archive before deletion;
 * clear the handle only after provider absence has been independently confirmed.
 * The adapter supplies locking, currentness proof and strict provider errors.
 */
export async function runVerifiedCleanup<T>(deps: {
  connectExisting: () => Promise<T | null>;
  archive: (sandbox: T) => Promise<{ snapshotUrl: string; bytes: number }>;
  persistVerified: (backup: {
    snapshotUrl: string;
    bytes: number;
  }) => Promise<void>;
  verifyPrevious: () => Promise<boolean>;
  deleteAndConfirm: (sandbox: T) => Promise<void>;
  finish: () => Promise<void>;
}): Promise<void> {
  const sandbox = await deps.connectExisting();
  if (sandbox === null) {
    if (!(await deps.verifyPrevious()))
      throw new Error(
        "Machine missing without verified current backup; retain handle",
      );
  } else {
    const backup = await deps.archive(sandbox);
    if (
      !backup.snapshotUrl ||
      !Number.isSafeInteger(backup.bytes) ||
      backup.bytes <= 0
    )
      throw new Error("Invalid verified backup");
    await deps.persistVerified(backup);
    await deps.deleteAndConfirm(sandbox);
  }
  await deps.finish();
}

/** Shared predicate for a durable writer marker, including a terminal operation
 * admitted before a cleanup claim. An unknown-duration marker is not expired. */
export function hasActiveWorkspaceWriter(
  group: readonly {
    activeSandboxCommand?: unknown;
    sandboxProvisioningRunId?: string | null;
  }[],
): boolean {
  return group.some((s) =>
    Boolean(s.activeSandboxCommand || s.sandboxProvisioningRunId),
  );
}

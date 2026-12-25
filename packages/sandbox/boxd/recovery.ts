/**
 * Self-healing recovery ladder for wedged/zombie Boxd microVMs.
 *
 * A Boxd VM can occasionally report `status: "running"` in the control plane
 * while its internal VM guest agent stops answering (`cannot connect to VM
 * agent: agent at ... did not answer within 15s (last error: transport error)`).
 *
 * Recovery escalates carefully so live disk state is preserved whenever possible:
 * 1. Probe with `mkdir -p <workDir>` (12s timeout).
 * 2. If the agent is unreachable: try `reboot` + `waitUntilReady` + re-probe.
 * 3. If reboot fails: try `stop` -> `start` + `waitUntilReady` + re-probe.
 * 4. If both fail (dead/wedged host node): `delete` the zombie VM, provision a
 *    fresh replacement VM, `waitUntilReady`, and re-probe.
 */

const AGENT_UNREACHABLE_PATTERNS = [
  "cannot connect to vm agent",
  "did not answer within",
  "transport error",
  "exec timed out",
  "agent unavailable",
  "connection refused",
  "connection reset",
  "deadline exceeded",
  "failed to connect to agent",
];

export function isBoxdAgentUnreachableError(error: unknown): boolean {
  const msg = (
    error instanceof Error ? error.message : String(error ?? "")
  ).toLowerCase();
  if (!msg) return false;
  return AGENT_UNREACHABLE_PATTERNS.some((pattern) => msg.includes(pattern));
}

export interface RecoverableBoxdMachine {
  id: string;
  name: string;
  status?: string;
}

export interface BoxdRecoveryDriver<TMachine extends RecoverableBoxdMachine> {
  execProbe: (machineId: string) => Promise<void>;
  reboot: (machineId: string) => Promise<void>;
  stop: (machineId: string) => Promise<void>;
  start: (machineId: string) => Promise<void>;
  waitUntilReady: (machineId: string, timeoutMs: number) => Promise<void>;
  deleteMachine: (machineId: string) => Promise<void>;
  createReplacement: (options: {
    deleteSucceeded: boolean;
  }) => Promise<TMachine>;
  preserveDisk?: boolean;
  onWarn?: (message: string) => void;
}

export interface BoxdRecoveryResult<TMachine extends RecoverableBoxdMachine> {
  machine: TMachine;
  recoveredBy: "none" | "reboot" | "stop_start" | "reprovision";
  reprovisioned: boolean;
}

export async function ensureBoxdMachineAgentReady<
  TMachine extends RecoverableBoxdMachine,
>(
  machine: TMachine,
  driver: BoxdRecoveryDriver<TMachine>,
): Promise<BoxdRecoveryResult<TMachine>> {
  try {
    await driver.execProbe(machine.id);
    return { machine, recoveredBy: "none", reprovisioned: false };
  } catch (probeError) {
    if (!isBoxdAgentUnreachableError(probeError)) {
      throw probeError;
    }

    const reason =
      probeError instanceof Error ? probeError.message : String(probeError);
    driver.onWarn?.(
      `[boxd] VM ${machine.id} (${machine.name}) guest agent unreachable (${reason}). Attempting in-place reboot to preserve disk.`,
    );

    // Step 1: In-place reboot (preserves CoW disk if node is healthy)
    try {
      await driver.reboot(machine.id);
      await driver.waitUntilReady(machine.id, 30_000);
      await driver.execProbe(machine.id);
      return { machine, recoveredBy: "reboot", reprovisioned: false };
    } catch (rebootError) {
      driver.onWarn?.(
        `[boxd] Reboot failed for ${machine.id} (${rebootError instanceof Error ? rebootError.message : String(rebootError)}). Attempting stop+start.`,
      );
    }

    // Step 2: Stop + start (preserves disk if reboot RPC failed)
    try {
      await driver.stop(machine.id);
      await driver.start(machine.id);
      await driver.waitUntilReady(machine.id, 30_000);
      await driver.execProbe(machine.id);
      return { machine, recoveredBy: "stop_start", reprovisioned: false };
    } catch (stopStartError) {
      driver.onWarn?.(
        `[boxd] Stop+start failed for zombie VM ${machine.id} (${stopStartError instanceof Error ? stopStartError.message : String(stopStartError)}). ${driver.preserveDisk ? "Retaining the machine for verified recovery." : "Deleting zombie VM and reprovisioning."}`,
      );
    }

    if (driver.preserveDisk) {
      throw new Error(
        "Boxd VM recovery failed; machine retained for verified workspace recovery",
        { cause: probeError },
      );
    }

    // Step 3: Delete zombie VM and provision a healthy replacement.
    // On a dead Boxd host node, deleteMachine() itself can fail with
    // "couldn't destroy that machine", leaving the old machine name occupied.
    // Pass `deleteSucceeded` so the caller mints a fresh replacement name
    // instead of colliding with the zombie name.
    let deleteSucceeded = false;
    try {
      await driver.deleteMachine(machine.id);
      deleteSucceeded = true;
    } catch (deleteError) {
      driver.onWarn?.(
        `[boxd] Delete failed for zombie VM ${machine.id} (${deleteError instanceof Error ? deleteError.message : String(deleteError)}). Minting fresh replacement name.`,
      );
    }
    const replacement = await driver.createReplacement({ deleteSucceeded });
    await driver.waitUntilReady(replacement.id, 60_000);
    await driver.execProbe(replacement.id);
    return {
      machine: replacement,
      recoveredBy: "reprovision",
      reprovisioned: true,
    };
  }
}

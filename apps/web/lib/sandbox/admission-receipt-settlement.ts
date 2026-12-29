import { createHash } from "node:crypto";

type ReceiptShape = { dispatchedAt: number; machine: string; name: string };
type CandidateSession = {
  id: string;
  sandboxState: unknown;
  lifecycleVersion: number;
  lifecycleState?: string | null;
  lifecycleRunId?: string | null;
  activeSandboxCommand?: unknown;
  sandboxProvisioningRunId?: string | null;
};
export type AdmissionReceiptCandidate = {
  sessionId: string;
  machineId: string;
  marker: string;
  machineName: string;
  group: readonly { id: string; lifecycleVersion: number }[];
};
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const lagMs = 25 * 60_000;
const oldestMs = 365 * 24 * 60 * 60_000;
function state(row: CandidateSession) {
  return row.sandboxState &&
    typeof row.sandboxState === "object" &&
    "type" in row.sandboxState &&
    row.sandboxState.type === "boxd"
    ? (row.sandboxState as Record<string, unknown>)
    : undefined;
}

/** Selection only, NOT deletion evidence. Used by scheduled maintenance,
 * never the latency-sensitive admission path. Ambiguous aliases, missing
 * markers and in-flight producers remain counted. */
export function selectAdmissionReceiptCandidates(input: {
  rows: readonly CandidateSession[];
  requestId: string;
  requestSessionId: string;
  admissionSessionIds: ReadonlySet<string>;
  protectedMachineId: string | undefined;
  now: number;
  decode: (marker: string) => ReceiptShape | null;
}): AdmissionReceiptCandidate[] {
  const groups = new Map<string, CandidateSession[]>();
  const names = new Map<string, CandidateSession[]>();
  for (const row of input.rows) {
    const s = state(row);
    if (!s) continue;
    for (const id of new Set([s.machineId, s.sandboxId])) {
      if (typeof id !== "string" || !id) continue;
      const group = groups.get(id) ?? [];
      group.push(row);
      groups.set(id, group);
    }
    if (typeof s.machineName === "string" && s.machineName) {
      const group = names.get(s.machineName) ?? [];
      group.push(row);
      names.set(s.machineName, group);
    }
  }
  const result: AdmissionReceiptCandidate[] = [];
  // Without the configured protected hosting ID, no cleanup is attempted.
  if (!input.protectedMachineId?.trim()) return result;
  for (const [machineId, group] of groups) {
    if (machineId === input.protectedMachineId.trim()) continue;
    const first = group[0]!;
    const marker = first.lifecycleRunId;
    const s = state(first);
    if (!marker || typeof s?.machineName !== "string") continue;
    const receipt = input.decode(marker);
    if (
      !receipt ||
      receipt.machine !== sha(machineId) ||
      receipt.name !== sha(s.machineName) ||
      input.now - receipt.dispatchedAt < lagMs ||
      input.now - receipt.dispatchedAt > oldestMs ||
      group.some((row) => {
        const other = state(row);
        return (
          !Number.isSafeInteger(row.lifecycleVersion) ||
          row.lifecycleVersion < 0 ||
          row.id === input.requestSessionId ||
          input.admissionSessionIds.has(row.id) ||
          other?.machineId !== machineId ||
          (other.sandboxId && other.sandboxId !== machineId) ||
          other.machineName !== s.machineName ||
          row.lifecycleRunId !== marker ||
          row.lifecycleState !== "hibernating" ||
          row.activeSandboxCommand ||
          row.sandboxProvisioningRunId
        );
      }) ||
      (names.get(s.machineName) ?? []).some(
        (row) => !group.some((other) => other.id === row.id),
      )
    )
      continue;
    result.push({
      sessionId: first.id,
      machineId,
      marker,
      machineName: s.machineName,
      group: group.map(({ id, lifecycleVersion }) => ({
        id,
        lifecycleVersion,
      })),
    });
  }
  // Bounded per maintenance pass. A seeded ordering lets subsequent passes
  // reach other claims rather than pinning one failed proof.
  return result
    .sort((a, b) =>
      sha(input.requestId + a.machineId).localeCompare(
        sha(input.requestId + b.machineId),
      ),
    )
    .slice(0, 2);
}

/** Return true only from a committed, independently verified settlement.
 * Throws/false mean no release. The caller reruns the actual transaction,
 * never subtracts capacity using this return value. */
export async function settleAdmissionReceipts(
  candidates: readonly AdmissionReceiptCandidate[],
  settle: (candidate: AdmissionReceiptCandidate) => Promise<boolean>,
): Promise<boolean> {
  let committed = false;
  for (const candidate of candidates.slice(0, 2)) {
    try {
      if (await settle(candidate)) committed = true;
    } catch {
      // Unknown provider response, changed claim, or failed archive readback:
      // retain the occupancy. A fresh explicit request can try again.
    }
  }
  return committed;
}

export type ScheduledReceiptSettlement = {
  sessionId: string;
  userId: string;
  machineId: string;
  marker: string;
  lifecycleVersion: number;
};

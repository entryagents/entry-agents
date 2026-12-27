import "server-only";

import {
  BUILDER_SNAPSHOT_RETENTION_DAYS,
  getSandboxPlanPolicy,
} from "@/lib/billing/sandbox-limits";

export const BUILDER_MAX_SAVED_SNAPSHOTS = 25;
export const ADMIN_MAX_SAVED_SNAPSHOTS = 50;

/**
 * Verified Boxd USD billing rates (queried from Boxd API):
 * - vCPU: $0.047 / vCPU-hr (only while running)
 * - RAM:  $0.014 / GiB-hr  (only while running)
 * - Disk / Snapshot storage: $0.000096 / GiB-hr ($0.002304 / GiB-day)
 */
export const BOXD_RATES = {
  vcpuPerHr: 0.047,
  ramGibPerHr: 0.014,
  diskGibPerHr: 0.000096,
  diskGibPerDay: 0.000096 * 24,
  defaultSnapshotGib: 3.5,
  defaultDiskGb: 100,
  defaultVcpu: 2,
  defaultMemoryMb: 4096,
} as const;

export function getMaxSavedSnapshotsForUser(
  isAdmin: boolean,
  planId?: string | null,
): number {
  return getSandboxPlanPolicy(planId, isAdmin).maxSavedSnapshots;
}

export function computeMachineHourlyCostUsd(params: {
  status: string;
  vcpu?: number;
  memoryMb?: number;
  diskGb?: number;
}): {
  computePerHr: number;
  diskPerHr: number;
  totalPerHr: number;
} {
  const isRunning = params.status.toLowerCase() === "running";
  const vcpu = params.vcpu ?? BOXD_RATES.defaultVcpu;
  const ramGib = (params.memoryMb ?? BOXD_RATES.defaultMemoryMb) / 1024;
  const diskGib = params.diskGb ?? BOXD_RATES.defaultDiskGb;

  const computePerHr = isRunning
    ? vcpu * BOXD_RATES.vcpuPerHr + ramGib * BOXD_RATES.ramGibPerHr
    : 0;
  const diskPerHr = diskGib * BOXD_RATES.diskGibPerHr;
  return {
    computePerHr,
    diskPerHr,
    totalPerHr: computePerHr + diskPerHr,
  };
}

export function computeSnapshotCostUsd(sizeBytes?: number): {
  sizeGib: number;
  isEstimated: boolean;
  perDay: number;
  per14Days: number;
  perMonth: number;
} {
  const hasRealSize = typeof sizeBytes === "number" && sizeBytes > 0;
  const sizeGib = hasRealSize
    ? sizeBytes / 1024 ** 3
    : BOXD_RATES.defaultSnapshotGib;
  const perDay = sizeGib * BOXD_RATES.diskGibPerDay;
  return {
    sizeGib,
    isEstimated: !hasRealSize,
    perDay,
    per14Days: perDay * BUILDER_SNAPSHOT_RETENTION_DAYS,
    perMonth: perDay * 30,
  };
}

/**
 * Legacy age/cap deletion is intentionally disabled. A session pointer can
 * be shared by multiple owners/active restores, and a successful provider
 * response is not proof that the last recoverable workspace can be retired.
 * There is no shared deletion claim held by all restore/provisioning writers.
 * Keep all pointers/backing objects until that protocol is established.
 *
 * Plan cap/retention metadata remain available through getSandboxPlanPolicy;
 * this function does not enforce a destructive storage cap.
 */
export async function enforceUserSnapshotCap(
  _userId: string,
  _isAdmin = false,
  _planId?: string | null,
): Promise<{
  evictedCount: number;
  evictedSnapshots: string[];
  legacyCleanupDisabled: true;
}> {
  return { evictedCount: 0, evictedSnapshots: [], legacyCleanupDisabled: true };
}

/**
 * Compatibility entry point for cron and admin retention checks. Never use
 * native snapshot age, a missing DB reference, or a fixed 14-day cutoff as
 * delete authority; those observations do not exclude an active restore,
 * concurrent pointer publication, different plan, or a recoverable last copy.
 * In particular, do not clear pointers or report deletion when a provider
 * request failed or storage configuration was unavailable.
 *
 * Keep the distinct, default-disabled, isolated-canary superseded-autosave GC
 * unchanged. It covers only its own generated objects, not legacy snapshots.
 */
export async function reapExpiredBoxdSnapshots(
  _nowMs: number = Date.now(),
): Promise<{
  deletedDbSnapshots: number;
  deletedOrphanedSnapshots: number;
  deletedNames: string[];
  legacyCleanupDisabled: true;
}> {
  try {
    const { sweepSupersededAutosaves } = await import("./autosave-gc");
    await sweepSupersededAutosaves();
  } catch {
    console.warn("[snapshot-retention] Autosave GC failed; archives retained");
  }
  return {
    deletedDbSnapshots: 0,
    deletedOrphanedSnapshots: 0,
    deletedNames: [],
    legacyCleanupDisabled: true,
  };
}

import "server-only";

import {
  deleteBoxdSnapshot,
  listAllBoxdSnapshots,
} from "@entry-agents/sandbox";
import { and, desc, eq, isNotNull, lt, ne, notLike } from "drizzle-orm";
import {
  BUILDER_SNAPSHOT_RETENTION_DAYS,
  BUILDER_SNAPSHOT_RETENTION_MS,
  getSandboxPlanPolicy,
} from "@/lib/billing/sandbox-limits";
import { db } from "@/lib/db/client";
import { sessions } from "@/lib/db/schema";
import { extractR2KeyFromSnapshotUrl, isR2SnapshotUrl } from "./r2-sandbox-io";
import { getR2Config, r2DeleteObject } from "./r2-workspace";

async function deleteSnapshotBackingObject(snapshotUrl: string): Promise<void> {
  if (isR2SnapshotUrl(snapshotUrl)) {
    const config = getR2Config();
    if (config) {
      await r2DeleteObject(config, extractR2KeyFromSnapshotUrl(snapshotUrl));
    }
    return;
  }
  await deleteBoxdSnapshot(snapshotUrl);
}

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
 * Enforces the per-user LRU snapshot cap (5 for Builder, 10 for admins).
 * Deletes the oldest snapshots on Boxd beyond the cap and clears their DB
 * `snapshotUrl` so storage spend per user stays strictly bounded.
 */
export async function enforceUserSnapshotCap(
  userId: string,
  isAdmin = false,
  planId?: string | null,
): Promise<{ evictedCount: number; evictedSnapshots: string[] }> {
  const maxSnapshots = getMaxSavedSnapshotsForUser(isAdmin, planId);
  const rows = await db
    .select({
      id: sessions.id,
      snapshotUrl: sessions.snapshotUrl,
      snapshotCreatedAt: sessions.snapshotCreatedAt,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.userId, userId),
        ne(sessions.status, "archived"),
        isNotNull(sessions.snapshotUrl),
        notLike(sessions.snapshotUrl, "r2:%/verified/%"),
      ),
    )
    .orderBy(desc(sessions.snapshotCreatedAt));

  // Deduplicate by snapshotUrl (project sessions can share one snapshot name).
  const seenSnapshots = new Set<string>();
  const orderedUniqueSnapshots: Array<{
    snapshotUrl: string;
    sessionIds: string[];
  }> = [];

  for (const row of rows) {
    if (!row.snapshotUrl || row.snapshotUrl.includes("/verified/")) continue;
    if (!seenSnapshots.has(row.snapshotUrl)) {
      seenSnapshots.add(row.snapshotUrl);
      orderedUniqueSnapshots.push({
        snapshotUrl: row.snapshotUrl,
        sessionIds: [row.id],
      });
    } else {
      const existing = orderedUniqueSnapshots.find(
        (s) => s.snapshotUrl === row.snapshotUrl,
      );
      existing?.sessionIds.push(row.id);
    }
  }

  if (orderedUniqueSnapshots.length <= maxSnapshots) {
    return { evictedCount: 0, evictedSnapshots: [] };
  }

  const overflow = orderedUniqueSnapshots.slice(maxSnapshots);
  const evictedSnapshots: string[] = [];

  await Promise.allSettled(
    overflow.map(async (item) => {
      await deleteSnapshotBackingObject(item.snapshotUrl).catch((err) => {
        console.warn(
          `[snapshot-retention] Failed to delete overflow snapshot ${item.snapshotUrl}:`,
          err instanceof Error ? err.message : err,
        );
      });
      await Promise.all(
        item.sessionIds.map((sessionId) =>
          db
            .update(sessions)
            .set({ snapshotUrl: null, snapshotCreatedAt: null })
            .where(eq(sessions.id, sessionId)),
        ),
      );
      evictedSnapshots.push(item.snapshotUrl);
    }),
  );

  if (evictedSnapshots.length > 0) {
    console.log(
      `[snapshot-retention] Evicted ${evictedSnapshots.length} overflow snapshot(s) for user ${userId} (cap=${maxSnapshots}): ${evictedSnapshots.join(", ")}`,
    );
  }

  return { evictedCount: evictedSnapshots.length, evictedSnapshots };
}

/**
 * Deletes all snapshots older than 14 days (R2 workspace archives, DB-tracked
 * snapshots, and any orphaned Boxd snapshots) so expired snapshots never accrue
 * storage charges.
 */
export async function reapExpiredBoxdSnapshots(
  nowMs: number = Date.now(),
): Promise<{
  deletedDbSnapshots: number;
  deletedOrphanedSnapshots: number;
  deletedNames: string[];
}> {
  const cutoff = new Date(nowMs - BUILDER_SNAPSHOT_RETENTION_MS);
  const expiredRows = await db
    .select({
      id: sessions.id,
      snapshotUrl: sessions.snapshotUrl,
    })
    .from(sessions)
    .where(
      and(
        isNotNull(sessions.snapshotUrl),
        notLike(sessions.snapshotUrl, "r2:%/verified/%"),
        lt(sessions.snapshotCreatedAt, cutoff),
      ),
    );

  const deletedNames = new Set<string>();
  const uniqueExpiredNames = new Set<string>();
  for (const row of expiredRows) {
    if (row.snapshotUrl) uniqueExpiredNames.add(row.snapshotUrl);
  }

  await Promise.allSettled(
    [...uniqueExpiredNames].map(async (snapName) => {
      await deleteSnapshotBackingObject(snapName).catch(() => {});
      deletedNames.add(snapName);
    }),
  );

  if (expiredRows.length > 0) {
    await db
      .update(sessions)
      .set({ snapshotUrl: null, snapshotCreatedAt: null })
      .where(
        and(
          isNotNull(sessions.snapshotUrl),
          notLike(sessions.snapshotUrl, "r2:%/verified/%"),
          lt(sessions.snapshotCreatedAt, cutoff),
        ),
      );
  }

  // Also sweep live Boxd snapshots older than 14 days that are no longer tracked in DB.
  let deletedOrphanedSnapshots = 0;
  try {
    const liveSnapshots = await listAllBoxdSnapshots();
    const expiredLive = liveSnapshots.filter((snap) => {
      if (deletedNames.has(snap.name)) return false;
      if (!snap.createdAt) return false;
      const createdMs = Date.parse(snap.createdAt);
      return (
        Number.isFinite(createdMs) &&
        nowMs - createdMs > BUILDER_SNAPSHOT_RETENTION_MS
      );
    });
    await Promise.allSettled(
      expiredLive.map(async (snap) => {
        await deleteBoxdSnapshot(snap.name).catch(() => {});
        deletedNames.add(snap.name);
        deletedOrphanedSnapshots += 1;
      }),
    );
  } catch (err) {
    console.warn(
      "[snapshot-retention] Failed to sweep live Boxd snapshots:",
      err instanceof Error ? err.message : err,
    );
  }

  const { sweepSupersededAutosaves } = await import("./autosave-gc");
  await sweepSupersededAutosaves().catch(() =>
    console.warn("[snapshot-retention] Autosave GC failed; archives retained"),
  );
  return {
    deletedDbSnapshots: uniqueExpiredNames.size,
    deletedOrphanedSnapshots,
    deletedNames: [...deletedNames],
  };
}

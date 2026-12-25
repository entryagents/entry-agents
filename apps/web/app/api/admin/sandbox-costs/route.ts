import { NextResponse } from "next/server";
import {
  deleteBoxdSnapshot,
  listAllBoxdMachines,
  listAllBoxdSnapshots,
} from "@entry-agents/sandbox";
import { eq, isNotNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  BUILDER_SNAPSHOT_RETENTION_DAYS,
  getSandboxRuntimeHandle,
} from "@/lib/billing/sandbox-limits";
import { db } from "@/lib/db/client";
import { projects, sessions, users } from "@/lib/db/schema";
import { isUserAdmin } from "@/lib/db/users";
import {
  BOXD_RATES,
  computeMachineHourlyCostUsd,
  computeSnapshotCostUsd,
  getMaxSavedSnapshotsForUser,
  reapExpiredBoxdSnapshots,
} from "@/lib/sandbox/snapshot-retention";
import {
  getR2Config,
  r2DeleteObject,
  r2ListObjects,
} from "@/lib/sandbox/r2-workspace";
import { getServerSession } from "@/lib/session/get-server-session";

export const dynamic = "force-dynamic";

const R2_FREE_TIER_GB = 10;
const R2_PRICE_PER_GB_MONTH = 0.015;

async function requireAdmin(): Promise<{ userId: string } | null> {
  const session = await getServerSession();
  if (!session?.user?.id) return null;
  const admin = await isUserAdmin(session.user.id).catch(() => false);
  return admin ? { userId: session.user.id } : null;
}

export async function GET() {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const nowMs = Date.now();
    const [liveMachines, liveSnapshots, dbSessions] = await Promise.all([
      listAllBoxdMachines().catch(() => []),
      listAllBoxdSnapshots().catch(() => []),
      db
        .select({
          sessionId: sessions.id,
          userId: sessions.userId,
          projectId: sessions.projectId,
          title: sessions.title,
          sandboxState: sessions.sandboxState,
          lastActivityAt: sessions.lastActivityAt,
          snapshotUrl: sessions.snapshotUrl,
          snapshotCreatedAt: sessions.snapshotCreatedAt,
          username: users.username,
          userPlan: users.plan,
          isAdmin: users.isAdmin,
          billingCycleAnchor: users.billingCycleAnchor,
          projectName: projects.name,
        })
        .from(sessions)
        .innerJoin(users, eq(sessions.userId, users.id))
        .leftJoin(projects, eq(sessions.projectId, projects.id))
        .where(andOrNonArchived()),
    ]);

    const machineToSession = new Map<string, (typeof dbSessions)[number]>();
    const snapshotToSessions = new Map<
      string,
      Array<(typeof dbSessions)[number]>
    >();

    for (const row of dbSessions) {
      const handle = getSandboxRuntimeHandle(row.sandboxState);
      if (handle) {
        machineToSession.set(handle, row);
      }
      if (row.snapshotUrl) {
        const list = snapshotToSessions.get(row.snapshotUrl) ?? [];
        list.push(row);
        snapshotToSessions.set(row.snapshotUrl, list);
      }
    }

    // Group live machines by owner to classify primary (most recently active) vs secondary idle-destroy tier
    const ownerMachineRanks = new Map<
      string,
      Map<string, "primary" | "secondary">
    >();
    const ownerUsageModes = new Map<
      string,
      "included" | "overflow" | "blocked"
    >();
    const { getUserSandboxUsageSummary } =
      await import("@/lib/billing/sandbox-overflow-ledger");

    const machinesByOwner = new Map<
      string,
      Array<{
        id: string;
        activityMs: number;
        userPlan: string | null;
        isAdmin: boolean;
        billingCycleAnchor: Date | null;
      }>
    >();
    for (const m of liveMachines) {
      const owner =
        machineToSession.get(m.id) ?? machineToSession.get(m.name) ?? null;
      if (!owner) continue;
      const activityMs =
        owner.lastActivityAt?.getTime() ??
        (m.createdAt ? Date.parse(m.createdAt) : 0);
      const list = machinesByOwner.get(owner.userId) ?? [];
      list.push({
        id: m.id,
        activityMs: Number.isFinite(activityMs) ? activityMs : 0,
        userPlan: owner.userPlan,
        isAdmin: Boolean(owner.isAdmin),
        billingCycleAnchor: owner.billingCycleAnchor ?? null,
      });
      machinesByOwner.set(owner.userId, list);
    }

    await Promise.all(
      Array.from(machinesByOwner.entries()).map(async ([userId, list]) => {
        list.sort((a, b) => b.activityMs - a.activityMs);
        const rankMap = new Map<string, "primary" | "secondary">();
        list.forEach((item, idx) => {
          rankMap.set(item.id, idx === 0 ? "primary" : "secondary");
        });
        ownerMachineRanks.set(userId, rankMap);
        const first = list[0];
        if (first) {
          const summary = await getUserSandboxUsageSummary({
            userId,
            planId: first.userPlan,
            isAdmin: first.isAdmin,
            billingCycleAnchor: first.billingCycleAnchor,
          }).catch(() => null);
          if (summary) {
            ownerUsageModes.set(userId, summary.billingMode);
          }
        }
      }),
    );

    const machines = liveMachines.map((m) => {
      const owner =
        machineToSession.get(m.id) ?? machineToSession.get(m.name) ?? null;
      const cost = computeMachineHourlyCostUsd({
        status: m.status,
        vcpu: m.vcpu,
        memoryMb: m.memoryMb,
        diskGb: m.diskGb,
      });
      const idleTier = owner
        ? (ownerMachineRanks.get(owner.userId)?.get(m.id) ?? "primary")
        : null;
      const billingMode = owner
        ? (ownerUsageModes.get(owner.userId) ?? "included")
        : null;
      return {
        id: m.id,
        name: m.name,
        status: m.status,
        vcpu: m.vcpu ?? BOXD_RATES.defaultVcpu,
        memoryMb: m.memoryMb ?? BOXD_RATES.defaultMemoryMb,
        diskGb: m.diskGb ?? BOXD_RATES.defaultDiskGb,
        createdAt: m.createdAt ?? null,
        ownerUsername: owner?.username ?? null,
        ownerPlan: owner?.userPlan ?? null,
        sessionId: owner?.sessionId ?? null,
        projectName: owner?.projectName ?? null,
        isOrphaned: owner === null,
        idleTier,
        billingMode,
        computePerHr: cost.computePerHr,
        diskPerHr: cost.diskPerHr,
        totalPerHr: cost.totalPerHr,
        projectedPerMonth: cost.totalPerHr * 24 * 30,
      };
    });

    const snapshots = liveSnapshots.map((s) => {
      const owners = snapshotToSessions.get(s.name) ?? [];
      const primary = owners[0] ?? null;
      const cost = computeSnapshotCostUsd(s.sizeBytes);
      const createdMs = s.createdAt
        ? Date.parse(s.createdAt)
        : primary?.snapshotCreatedAt
          ? primary.snapshotCreatedAt.getTime()
          : nowMs;
      const ageDays = Math.max(
        0,
        (nowMs - (Number.isFinite(createdMs) ? createdMs : nowMs)) /
          (24 * 60 * 60 * 1000),
      );
      const daysRemaining = Math.max(
        0,
        BUILDER_SNAPSHOT_RETENTION_DAYS - ageDays,
      );
      return {
        id: s.id,
        name: s.name,
        status: s.status,
        createdAt:
          s.createdAt ?? primary?.snapshotCreatedAt?.toISOString() ?? null,
        sizeGib: cost.sizeGib,
        isEstimatedSize: cost.isEstimated,
        ageDays,
        daysRemaining,
        isExpired: ageDays > BUILDER_SNAPSHOT_RETENTION_DAYS,
        isOrphaned: owners.length === 0,
        ownerUsername: primary?.username ?? null,
        ownerPlan: primary?.userPlan ?? null,
        sessionCount: owners.length,
        projectName: primary?.projectName ?? null,
        costPerDay: cost.perDay,
        costPer14Days: cost.per14Days,
        costPerMonth: cost.perMonth,
      };
    });

    // Per-user rollup
    const userMap = new Map<
      string,
      {
        username: string;
        plan: string;
        isAdmin: boolean;
        maxSnapshots: number;
        activeVms: number;
        runningVms: number;
        snapshotCount: number;
        snapshotGib: number;
        vmCostPerHr: number;
        snapshotCostPerMonth: number;
      }
    >();

    const ensureUser = (
      username: string,
      plan: string,
      isAdminFlag: boolean,
    ) => {
      let entry = userMap.get(username);
      if (!entry) {
        entry = {
          username,
          plan,
          isAdmin: isAdminFlag,
          maxSnapshots: getMaxSavedSnapshotsForUser(isAdminFlag, plan),
          activeVms: 0,
          runningVms: 0,
          snapshotCount: 0,
          snapshotGib: 0,
          vmCostPerHr: 0,
          snapshotCostPerMonth: 0,
        };
        userMap.set(username, entry);
      }
      return entry;
    };

    for (const m of machines) {
      if (!m.ownerUsername) continue;
      const ownerRow =
        machineToSession.get(m.id) ?? machineToSession.get(m.name);
      const u = ensureUser(
        m.ownerUsername,
        m.ownerPlan ?? "free",
        Boolean(ownerRow?.isAdmin),
      );
      u.activeVms += 1;
      if (m.status.toLowerCase() === "running") {
        u.runningVms += 1;
      }
      u.vmCostPerHr += m.totalPerHr;
    }

    for (const s of snapshots) {
      if (!s.ownerUsername) continue;
      const ownerRow = snapshotToSessions.get(s.name)?.[0];
      const u = ensureUser(
        s.ownerUsername,
        s.ownerPlan ?? "free",
        Boolean(ownerRow?.isAdmin),
      );
      u.snapshotCount += 1;
      u.snapshotGib += s.sizeGib;
      u.snapshotCostPerMonth += s.costPerMonth;
    }

    const perUser = [...userMap.values()]
      .map((u) => ({
        ...u,
        projectedMonthlyUsd: u.vmCostPerHr * 24 * 30 + u.snapshotCostPerMonth,
      }))
      .sort((a, b) => b.projectedMonthlyUsd - a.projectedMonthlyUsd);

    const runningVmCount = machines.filter(
      (m) => m.status.toLowerCase() === "running",
    ).length;
    const totalVmPerHr = machines.reduce((sum, m) => sum + m.totalPerHr, 0);
    const totalSnapshotGib = snapshots.reduce((sum, s) => sum + s.sizeGib, 0);
    const totalSnapshotPerDay = snapshots.reduce(
      (sum, s) => sum + s.costPerDay,
      0,
    );
    const totalSnapshotPerMonth = snapshots.reduce(
      (sum, s) => sum + s.costPerMonth,
      0,
    );
    const expiredSnapshotCount = snapshots.filter((s) => s.isExpired).length;
    const orphanedMachineCount = machines.filter((m) => m.isOrphaned).length;
    const orphanedSnapshotCount = snapshots.filter((s) => s.isOrphaned).length;

    const r2Config = getR2Config();
    const r2Objects = r2Config
      ? await r2ListObjects(r2Config, "workspaces/").catch(() => [])
      : [];
    const r2TotalBytes = r2Objects.reduce((sum, o) => sum + o.bytes, 0);
    const r2TotalGb = r2TotalBytes / 1024 ** 3;
    const r2BillableGb = Math.max(0, r2TotalGb - R2_FREE_TIER_GB);
    const r2MonthlyUsd = r2BillableGb * R2_PRICE_PER_GB_MONTH;

    return NextResponse.json({
      fetchedAt: new Date(nowMs).toISOString(),
      rates: BOXD_RATES,
      retentionDays: BUILDER_SNAPSHOT_RETENTION_DAYS,
      summary: {
        totalMachines: machines.length,
        runningMachines: runningVmCount,
        idleMachines: machines.length - runningVmCount,
        orphanedMachines: orphanedMachineCount,
        totalSnapshots: snapshots.length,
        expiredSnapshots: expiredSnapshotCount,
        orphanedSnapshots: orphanedSnapshotCount,
        totalSnapshotGib,
        vmBurnPerHrUsd: totalVmPerHr,
        snapshotBurnPerDayUsd: totalSnapshotPerDay,
        projectedMonthlyVmUsd: totalVmPerHr * 24 * 30,
        projectedMonthlySnapshotUsd: totalSnapshotPerMonth,
        projectedMonthlyR2Usd: r2MonthlyUsd,
        projectedMonthlyTotalUsd:
          totalVmPerHr * 24 * 30 + totalSnapshotPerMonth + r2MonthlyUsd,
        r2Configured: r2Config !== null,
        r2Bucket: r2Config?.bucket ?? null,
        r2ObjectCount: r2Objects.length,
        r2TotalGb,
        r2FreeTierGb: R2_FREE_TIER_GB,
      },
      perUser,
      machines,
      snapshots,
      r2Workspaces: r2Objects.map((o) => ({
        key: o.key,
        sizeMb: o.bytes / 1024 ** 2,
        lastModified: o.lastModified,
      })),
    });
  } catch (error) {
    console.error("[admin/sandbox-costs] Failed to load telemetry:", error);
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Failed to load sandbox costs",
      },
      { status: 500 },
    );
  }
}

function andOrNonArchived() {
  return or(isNotNull(sessions.snapshotUrl), ne(sessions.status, "archived"));
}

const adminActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("reap_expired") }),
  z.object({ action: z.literal("purge_all_snapshots") }),
  z.object({ action: z.literal("purge_orphaned_machines") }),
  z.object({
    action: z.literal("delete_r2_object"),
    key: z.string().min(1),
  }),
  z.object({
    action: z.literal("delete_snapshot"),
    name: z.string().min(1),
  }),
  z.object({
    action: z.literal("delete_machine"),
    machineId: z.string().min(1),
  }),
]);

export async function POST(req: Request) {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body: unknown = await req.json();
    const parsed = adminActionSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid action payload" },
        { status: 400 },
      );
    }

    if (parsed.data.action === "reap_expired") {
      const result = await reapExpiredBoxdSnapshots();
      return NextResponse.json({ success: true, ...result });
    }

    if (parsed.data.action === "purge_all_snapshots") {
      const snaps = await listAllBoxdSnapshots();
      let deletedCount = 0;
      await Promise.allSettled(
        snaps.map(async (s) => {
          await deleteBoxdSnapshot(s.name);
          deletedCount += 1;
        }),
      );
      await db
        .update(sessions)
        .set({ snapshotUrl: null, snapshotCreatedAt: null })
        .where(
          sql`${sessions.snapshotUrl} IS NOT NULL AND ${sessions.snapshotUrl} NOT LIKE 'r2:%/verified/%'`,
        );
      return NextResponse.json({ success: true, deletedCount });
    }

    if (parsed.data.action === "purge_orphaned_machines") {
      return NextResponse.json(
        {
          error:
            "Orphan deletion disabled until a workspace backup can be verified",
        },
        { status: 409 },
      );
    }

    if (parsed.data.action === "delete_r2_object") {
      if (parsed.data.key.includes("/verified/"))
        return NextResponse.json(
          { error: "Verified workspace archive is protected" },
          { status: 409 },
        );
      const r2Config = getR2Config();
      if (!r2Config) {
        return NextResponse.json(
          { error: "Cloudflare R2 is not configured" },
          { status: 400 },
        );
      }
      await r2DeleteObject(r2Config, parsed.data.key);
      await db
        .update(sessions)
        .set({ snapshotUrl: null, snapshotCreatedAt: null })
        .where(eq(sessions.snapshotUrl, `r2:${parsed.data.key}`));
      return NextResponse.json({ success: true, deleted: parsed.data.key });
    }

    if (parsed.data.action === "delete_snapshot") {
      await deleteBoxdSnapshot(parsed.data.name);
      await db
        .update(sessions)
        .set({ snapshotUrl: null, snapshotCreatedAt: null })
        .where(eq(sessions.snapshotUrl, parsed.data.name));
      return NextResponse.json({ success: true, deleted: parsed.data.name });
    }

    const [tracked] = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        sql`${sessions.sandboxState}->>'type' = 'boxd' AND ${sessions.sandboxState}->>'machineId' = ${parsed.data.machineId}`,
      )
      .limit(1);
    if (!tracked)
      return NextResponse.json(
        {
          error: "Machine has no tracked workspace; automatic deletion blocked",
        },
        { status: 409 },
      );
    const { cleanupBoxdWorkspace } =
      await import("@/lib/sandbox/verified-boxd-cleanup");
    if (!(await cleanupBoxdWorkspace(tracked.id)))
      return NextResponse.json(
        { error: "Workspace busy; deletion blocked" },
        { status: 409 },
      );
    return NextResponse.json({
      success: true,
      deleted: parsed.data.machineId,
    });
  } catch (error) {
    console.error("[admin/sandbox-costs] Action failed:", error);
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "Admin action failed",
      },
      { status: 500 },
    );
  }
}

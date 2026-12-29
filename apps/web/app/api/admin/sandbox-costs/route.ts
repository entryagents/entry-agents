import { NextResponse } from "next/server";
import {
  listAllBoxdMachines,
  listAllBoxdSnapshots,
} from "@entry-agents/sandbox";
import { eq, isNotNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  BUILDER_SNAPSHOT_RETENTION_DAYS,
  getSandboxPlanPolicy,
} from "@/lib/billing/sandbox-limits";
import { shouldAutoRevertToFree } from "@/lib/billing/plans";
import { db } from "@/lib/db/client";
import { projects, sessions, users } from "@/lib/db/schema";
import { isUserAdmin } from "@/lib/db/users";
import {
  getMaxSavedSnapshotsForUser,
  reapExpiredBoxdSnapshots,
} from "@/lib/sandbox/snapshot-retention";
import { summarizeRetainedCapacity } from "@/lib/sandbox/retained-capacity-diagnostics";
import { getR2Config, r2ListObjects } from "@/lib/sandbox/r2-workspace";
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
    const hostingId =
      process.env.ENTRY_HOSTING_BOXD_MACHINE_ID?.trim() || undefined;
    const [machineInventory, snapshotInventory, dbSessions] = await Promise.all(
      [
        listAllBoxdMachines().catch(() => null),
        listAllBoxdSnapshots().catch(() => null),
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
      ],
    );

    const liveMachines = machineInventory ?? [];
    const liveSnapshots = snapshotInventory ?? [];
    const machineToSession = new Map<string, (typeof dbSessions)[number]>();
    const conflictingMachineOwners = new Set<string>();
    const snapshotToSessions = new Map<
      string,
      Array<(typeof dbSessions)[number]>
    >();

    for (const row of dbSessions) {
      const state = row.sandboxState;
      const handle =
        state?.type === "boxd" && "machineId" in state
          ? state.machineId
          : undefined;
      if (handle && !conflictingMachineOwners.has(handle)) {
        const existing = machineToSession.get(handle);
        if (existing && existing.userId !== row.userId) {
          conflictingMachineOwners.add(handle);
          machineToSession.delete(handle);
        } else if (
          !existing ||
          (row.lastActivityAt?.getTime() ?? 0) >
            (existing.lastActivityAt?.getTime() ?? 0)
        ) {
          machineToSession.set(handle, row);
        }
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
      if (hostingId && m.id === hostingId) continue;
      const owner = machineToSession.get(m.id) ?? null;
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
      const isHosting = Boolean(hostingId && m.id === hostingId);
      const owner = isHosting ? null : (machineToSession.get(m.id) ?? null);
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
        vcpu: m.vcpu ?? null,
        memoryMb: m.memoryMb ?? null,
        diskGb: m.diskGb ?? null,
        createdAt: m.createdAt ?? null,
        ownerUsername: owner?.username ?? null,
        ownerPlan: owner?.userPlan ?? null,
        sessionId: owner?.sessionId ?? null,
        projectName: owner?.projectName ?? null,
        isOrphaned: !isHosting && owner === null,
        isHosting,
        idleTier,
        billingMode,
      };
    });

    const snapshots = liveSnapshots.map((s) => {
      const owners = snapshotToSessions.get(s.name) ?? [];
      const primary = owners[0] ?? null;
      const sizeGib =
        typeof s.sizeBytes === "number" &&
        Number.isFinite(s.sizeBytes) &&
        s.sizeBytes > 0
          ? s.sizeBytes / 1024 ** 3
          : null;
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
        sizeGib,
        isEstimatedSize: sizeGib === null,
        ageDays,
        daysRemaining,
        isExpired: ageDays > BUILDER_SNAPSHOT_RETENTION_DAYS,
        isOrphaned: owners.length === 0,
        ownerUsername: primary?.username ?? null,
        ownerPlan: primary?.userPlan ?? null,
        sessionCount: owners.length,
        projectName: primary?.projectName ?? null,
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
        };
        userMap.set(username, entry);
      }
      return entry;
    };

    for (const m of machines) {
      if (!m.ownerUsername) continue;
      const ownerRow = machineToSession.get(m.id);
      const u = ensureUser(
        m.ownerUsername,
        m.ownerPlan ?? "free",
        Boolean(ownerRow?.isAdmin),
      );
      u.activeVms += 1;
      if (m.status.toLowerCase() === "running") {
        u.runningVms += 1;
      }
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
      u.snapshotGib += s.sizeGib ?? 0;
    }

    const perUser = [...userMap.values()].sort(
      (a, b) => b.activeVms - a.activeVms || b.snapshotCount - a.snapshotCount,
    );
    const workspaceMachines = machines.filter((m) => !m.isHosting);
    const runningVmCount = workspaceMachines.filter(
      (m) => m.status.toLowerCase() === "running",
    ).length;
    const totalSnapshotGib = snapshots.reduce(
      (sum, s) => sum + (s.sizeGib ?? 0),
      0,
    );
    const expiredSnapshotCount = snapshots.filter((s) => s.isExpired).length;
    const orphanedMachineCount = machines.filter((m) => m.isOrphaned).length;
    const orphanedSnapshotCount = snapshots.filter((s) => s.isOrphaned).length;

    const retainedOwners = new Map(dbSessions.map((row) => [row.userId, row]));
    const retainedCapacity = summarizeRetainedCapacity(
      dbSessions,
      machineInventory,
      hostingId,
    ).map((summary) => {
      const owner = retainedOwners.get(summary.userId)!;
      const effectivePlan =
        !owner.isAdmin &&
        shouldAutoRevertToFree(owner.userPlan, owner.billingCycleAnchor, nowMs)
          ? "free"
          : owner.userPlan;
      const policy = getSandboxPlanPolicy(effectivePlan, owner.isAdmin);
      return {
        ...summary,
        localMaxVms: policy.maxConcurrentActiveVms,
        localMaxVcpus: policy.maxConcurrentVcpus,
      };
    });

    const r2Config = getR2Config();
    const r2Inventory = r2Config
      ? await r2ListObjects(r2Config, "workspaces/").catch(() => null)
      : null;
    const r2Objects = r2Inventory ?? [];
    const r2TotalBytes = r2Objects.reduce((sum, o) => sum + o.bytes, 0);
    const r2TotalGb = r2TotalBytes / 1024 ** 3;
    const r2BillableGb = Math.max(0, r2TotalGb - R2_FREE_TIER_GB);
    const r2MonthlyUsd = r2BillableGb * R2_PRICE_PER_GB_MONTH;

    return NextResponse.json(
      {
        fetchedAt: new Date(nowMs).toISOString(),
        retentionDays: BUILDER_SNAPSHOT_RETENTION_DAYS,
        summary: {
          totalMachines: workspaceMachines.length,
          runningMachines: runningVmCount,
          idleMachines: workspaceMachines.length - runningVmCount,
          hostingMachines: machines.length - workspaceMachines.length,
          machineInventoryAvailable: machineInventory !== null,
          snapshotInventoryAvailable: snapshotInventory !== null,
          orphanedMachines: orphanedMachineCount,
          totalSnapshots: snapshots.length,
          expiredSnapshots: expiredSnapshotCount,
          orphanedSnapshots: orphanedSnapshotCount,
          totalSnapshotGib,
          projectedMonthlyR2Usd: r2MonthlyUsd,
          r2Configured: r2Config !== null,
          r2InventoryAvailable: r2Inventory !== null,
          r2Bucket: r2Config?.bucket ?? null,
          r2ObjectCount: r2Objects.length,
          r2TotalGb,
          r2FreeTierGb: R2_FREE_TIER_GB,
        },
        perUser,
        retainedCapacity,
        machines,
        snapshots,
        r2Workspaces: r2Objects.map((o) => ({
          key: o.key,
          sizeMb: o.bytes / 1024 ** 2,
          lastModified: o.lastModified,
        })),
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch {
    console.error("[admin/sandbox-costs] Failed to load inventory");
    return NextResponse.json(
      { error: "Sandbox inventory unavailable" },
      { status: 500 },
    );
  }
}

function andOrNonArchived() {
  return or(
    isNotNull(sessions.snapshotUrl),
    ne(sessions.status, "archived"),
    sql`${sessions.sandboxState}->>'type' in ('boxd', 'modal', 'novita')`,
  );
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
      // A bulk provider list cannot prove ownership, current references, or
      // recoverable backups. A failed delete must never clear live pointers.
      return NextResponse.json(
        {
          error:
            "Blanket snapshot purge disabled until workspace ownership and backup verification are available",
        },
        { status: 409 },
      );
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
      // A caller-supplied key is not ownership or recoverable-backup evidence.
      return NextResponse.json(
        {
          error:
            "Archive deletion disabled until workspace ownership and backup verification are available",
        },
        { status: 409 },
      );
    }

    if (parsed.data.action === "delete_snapshot") {
      // Legacy snapshot names cannot attest to references or recovery safety.
      return NextResponse.json(
        {
          error:
            "Snapshot deletion disabled until workspace ownership and backup verification are available",
        },
        { status: 409 },
      );
    }

    if (
      process.env.ENTRY_HOSTING_BOXD_MACHINE_ID?.trim() ===
      parsed.data.machineId
    ) {
      return NextResponse.json(
        { error: "Hosting machine is protected" },
        { status: 409 },
      );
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
    if (
      !(await cleanupBoxdWorkspace(tracked.id, {
        expectedMachineId: parsed.data.machineId,
      }))
    )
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

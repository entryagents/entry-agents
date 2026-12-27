import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  BOXD_SIZE_SPECS,
  connectSandbox,
  type BoxdSizeId,
} from "@entry-agents/sandbox";
import { getUserBillingState } from "@/lib/billing/credit-ledger";
import { getUserSandboxUsageSummary } from "@/lib/billing/sandbox-overflow-ledger";
import {
  getSandboxPlanPolicy,
  getSandboxRuntimeHandle,
  resolveSandboxSizeForPlan,
  type SandboxSizeMode,
} from "@/lib/billing/sandbox-limits";
import { db } from "@/lib/db/client";
import { projects, sessions, users } from "@/lib/db/schema";
import { updateSession } from "@/lib/db/sessions";
import { isUserAdmin } from "@/lib/db/users";
import { saveSandboxWorkspaceToR2 } from "@/lib/sandbox/r2-sandbox-io";
import { clearSandboxState, isRetiredSandboxState } from "@/lib/sandbox/utils";
import { RETAINED_LEGACY_WORKSPACE_NOTICE } from "@/lib/sandbox/provisioning-blockers";
import { getServerSession } from "@/lib/session/get-server-session";

const patchBodySchema = z.object({
  sandboxSize: z.enum(["1x4", "2x8", "4x16"]),
  sandboxSizeMode: z.enum(["session_boost", "pinned"]).optional(),
  restartNow: z.boolean().optional(),
});

export async function GET(
  _req: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }

  const { projectId } = await context.params;
  const [[project], [userRow], billing, isAdmin] = await Promise.all([
    db
      .select()
      .from(projects)
      .where(
        and(eq(projects.id, projectId), eq(projects.userId, session.user.id)),
      )
      .limit(1),
    db
      .select({
        billingAnchorAt: users.billingAnchorAt,
        currentPeriodStart: users.currentPeriodStart,
        currentPeriodEnd: users.currentPeriodEnd,
        autoStepDownOnOverflow: users.autoStepDownOnOverflow,
      })
      .from(users)
      .where(eq(users.id, session.user.id))
      .limit(1),
    getUserBillingState(session.user.id),
    isUserAdmin(session.user.id).catch(() => false),
  ]);

  if (!project) {
    return Response.json({ error: "Project not found" }, { status: 404 });
  }

  const planId = billing?.plan ?? "free";
  const policy = getSandboxPlanPolicy(planId, isAdmin);
  const effectiveSize = resolveSandboxSizeForPlan({
    planId,
    isAdmin,
    sandboxSize: project.sandboxSize,
    sandboxTier: project.sandboxTier,
  });
  const spec = BOXD_SIZE_SPECS[effectiveSize];
  const usage = await getUserSandboxUsageSummary({
    userId: session.user.id,
    planId,
    isAdmin,
    billingCycleAnchor: billing?.billingCycleAnchor,
    billingAnchorAt: userRow?.billingAnchorAt,
    currentPeriodStart: userRow?.currentPeriodStart,
    currentPeriodEnd: userRow?.currentPeriodEnd,
  }).catch(() => null);

  return Response.json({
    projectId: project.id,
    sandboxSize: effectiveSize,
    sandboxSizeMode: (project.sandboxSizeMode ??
      "session_boost") as SandboxSizeMode,
    sandboxTier: effectiveSize === "1x4" ? "standard" : "heavy",
    vcpus: spec.vcpu,
    ramGib: spec.ramGib,
    diskGb: spec.diskGb,
    allowedSizes: policy.allowedSizes,
    heavyVmAllowed: policy.heavyVmAllowed,
    planId,
    autoStepDownOnOverflow: userRow?.autoStepDownOnOverflow ?? true,
    runway: usage?.runway ?? null,
    billingMode: usage?.billingMode ?? "included",
  });
}

export async function PATCH(
  req: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }

  let parsedBody: z.infer<typeof patchBodySchema>;
  try {
    const raw = (await req.json()) as unknown;
    parsedBody = patchBodySchema.parse(raw);
  } catch {
    return Response.json(
      {
        error:
          "Invalid request body. Expected { sandboxSize: '1x4' | '2x8' | '4x16', sandboxSizeMode?: 'session_boost' | 'pinned', restartNow?: boolean }.",
      },
      { status: 400 },
    );
  }

  const { projectId } = await context.params;
  const [[project], [userRow], billing, isAdmin] = await Promise.all([
    db
      .select()
      .from(projects)
      .where(
        and(eq(projects.id, projectId), eq(projects.userId, session.user.id)),
      )
      .limit(1),
    db
      .select({
        billingAnchorAt: users.billingAnchorAt,
        currentPeriodStart: users.currentPeriodStart,
        currentPeriodEnd: users.currentPeriodEnd,
        autoStepDownOnOverflow: users.autoStepDownOnOverflow,
      })
      .from(users)
      .where(eq(users.id, session.user.id))
      .limit(1),
    getUserBillingState(session.user.id),
    isUserAdmin(session.user.id).catch(() => false),
  ]);

  if (!project) {
    return Response.json({ error: "Project not found" }, { status: 404 });
  }

  const planId = billing?.plan ?? "free";
  const policy = getSandboxPlanPolicy(planId, isAdmin);
  const requestedSize: BoxdSizeId = parsedBody.sandboxSize;

  // Strict server-side Scale enforcement: only Scale (or admin) may select 2x8 or 4x16.
  if (requestedSize !== "1x4" && !policy.allowedSizes.includes(requestedSize)) {
    return Response.json(
      {
        error:
          "2 vCPU · 8 GB and 4 vCPU · 16 GB Heavy VMs are available exclusively on Scale ($8/wk or $25/mo).",
        code: "SCALE_REQUIRED_FOR_HEAVY_VM",
      },
      { status: 403 },
    );
  }

  const nextMode: SandboxSizeMode =
    requestedSize === "1x4"
      ? "session_boost"
      : (parsedBody.sandboxSizeMode ??
        (project.sandboxSizeMode as SandboxSizeMode | undefined) ??
        "session_boost");

  await db
    .update(projects)
    .set({
      sandboxSize: requestedSize,
      sandboxSizeMode: nextMode,
      sandboxTier: requestedSize === "1x4" ? "standard" : "heavy",
      updatedAt: new Date(),
    })
    .where(
      and(eq(projects.id, projectId), eq(projects.userId, session.user.id)),
    );

  let restarted = false;
  let retainedWorkspaceCount = 0;
  if (parsedBody.restartNow) {
    const projectSessions = await db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.projectId, projectId),
          eq(sessions.userId, session.user.id),
        ),
      );

    const seenHandles = new Set<string>();
    for (const s of projectSessions) {
      if (isRetiredSandboxState(s.sandboxState)) {
        retainedWorkspaceCount++;
        continue;
      }
      const handle = getSandboxRuntimeHandle(s.sandboxState);
      if (!handle || !s.sandboxState || seenHandles.has(handle)) continue;
      seenHandles.add(handle);
      if (s.sandboxState.type === "boxd") {
        const { cleanupBoxdWorkspace } =
          await import("@/lib/sandbox/verified-boxd-cleanup");
        if (!(await cleanupBoxdWorkspace(s.id)))
          return Response.json(
            { error: "Workspace busy; restart deferred", restarted: false },
            { status: 409 },
          );
        restarted = true;
        continue;
      }

      let savedSnapshotUrl = s.snapshotUrl ?? null;
      let savedSnapshotCreatedAt = s.snapshotCreatedAt ?? null;
      try {
        const liveSandbox = await connectSandbox({
          state: s.sandboxState,
          options: { createIfMissing: false, lightweight: true },
        });
        const archived = await saveSandboxWorkspaceToR2({
          sandbox: liveSandbox,
          userId: session.user.id,
          sessionId: s.id,
          projectId,
        }).catch(() => null);
        if (archived?.snapshotUrl) {
          savedSnapshotUrl = archived.snapshotUrl;
          savedSnapshotCreatedAt = new Date();
        }
        if (typeof liveSandbox.destroy === "function") {
          await liveSandbox.destroy().catch(() => {});
        } else {
          await liveSandbox.stop().catch(() => {});
        }
      } catch {
        // Best-effort teardown; still clear stale state so next wake boots exact new size.
      }

      await Promise.all(
        projectSessions
          .filter(
            (ps) =>
              !isRetiredSandboxState(ps.sandboxState) &&
              getSandboxRuntimeHandle(ps.sandboxState) === handle,
          )
          .map((ps) =>
            updateSession(ps.id, {
              sandboxState: clearSandboxState(s.sandboxState!),
              ...(savedSnapshotUrl
                ? {
                    snapshotUrl: savedSnapshotUrl,
                    snapshotCreatedAt: savedSnapshotCreatedAt,
                  }
                : {}),
            }).catch(() => {}),
          ),
      );
      restarted = true;
    }
  }

  if (retainedWorkspaceCount > 0)
    return Response.json(
      {
        error: RETAINED_LEGACY_WORKSPACE_NOTICE,
        settingsUpdated: true,
        restarted,
        retainedWorkspaceCount,
      },
      { status: 409 },
    );

  const spec = BOXD_SIZE_SPECS[requestedSize];
  const usage = await getUserSandboxUsageSummary({
    userId: session.user.id,
    planId,
    isAdmin,
    billingCycleAnchor: billing?.billingCycleAnchor,
    billingAnchorAt: userRow?.billingAnchorAt,
    currentPeriodStart: userRow?.currentPeriodStart,
    currentPeriodEnd: userRow?.currentPeriodEnd,
  }).catch(() => null);

  return Response.json({
    ok: true,
    projectId,
    sandboxSize: requestedSize,
    sandboxSizeMode: nextMode,
    sandboxTier: requestedSize === "1x4" ? "standard" : "heavy",
    vcpus: spec.vcpu,
    ramGib: spec.ramGib,
    diskGb: spec.diskGb,
    restarted,
    runway: usage?.runway ?? null,
    billingMode: usage?.billingMode ?? "included",
  });
}

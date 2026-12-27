import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { connectSandbox } from "@entry-agents/sandbox";
import { getUserBillingState } from "@/lib/billing/credit-ledger";
import { db } from "@/lib/db/client";
import { projects, sessions } from "@/lib/db/schema";
import { updateSession } from "@/lib/db/sessions";
import { isUserAdmin } from "@/lib/db/users";
import { getServerSession } from "@/lib/session/get-server-session";
import {
  getSandboxPlanPolicy,
  getSandboxRuntimeHandle,
  resolveSandboxVcpusForPlan,
  type SandboxComputeTier,
} from "@/lib/billing/sandbox-limits";
import { saveSandboxWorkspaceToR2 } from "@/lib/sandbox/r2-sandbox-io";
import { clearSandboxState, isRetiredSandboxState } from "@/lib/sandbox/utils";
import { RETAINED_LEGACY_WORKSPACE_NOTICE } from "@/lib/sandbox/provisioning-blockers";

const patchBodySchema = z.object({
  sandboxTier: z.enum(["standard", "heavy"]),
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
  const [project] = await db
    .select()
    .from(projects)
    .where(
      and(eq(projects.id, projectId), eq(projects.userId, session.user.id)),
    )
    .limit(1);

  if (!project) {
    return Response.json({ error: "Project not found" }, { status: 404 });
  }

  const [billing, isAdmin] = await Promise.all([
    getUserBillingState(session.user.id),
    isUserAdmin(session.user.id).catch(() => false),
  ]);
  const planId = billing?.plan ?? "free";
  const policy = getSandboxPlanPolicy(planId, isAdmin);
  const effectiveTier: SandboxComputeTier =
    project.sandboxTier === "heavy" && policy.heavyVmAllowed
      ? "heavy"
      : "standard";
  const vcpus = resolveSandboxVcpusForPlan({
    planId,
    isAdmin,
    sandboxTier: effectiveTier,
  });

  return Response.json({
    projectId: project.id,
    sandboxTier: effectiveTier,
    sandboxSize:
      project.sandboxSize ?? (effectiveTier === "heavy" ? "2x8" : "1x4"),
    vcpus,
    ramGib: vcpus >= 4 ? 16 : vcpus >= 2 ? 8 : 4,
    heavyVmAllowed: policy.heavyVmAllowed,
    planId,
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
          "Invalid request body. Expected { sandboxTier: 'standard' | 'heavy' }.",
      },
      { status: 400 },
    );
  }

  const { projectId } = await context.params;
  const [project] = await db
    .select()
    .from(projects)
    .where(
      and(eq(projects.id, projectId), eq(projects.userId, session.user.id)),
    )
    .limit(1);

  if (!project) {
    return Response.json({ error: "Project not found" }, { status: 404 });
  }

  const [billing, isAdmin] = await Promise.all([
    getUserBillingState(session.user.id),
    isUserAdmin(session.user.id).catch(() => false),
  ]);
  const planId = billing?.plan ?? "free";
  const policy = getSandboxPlanPolicy(planId, isAdmin);

  // Strict server-side Scale enforcement (never trust client-supplied tier/vCPU)
  if (parsedBody.sandboxTier === "heavy" && !policy.heavyVmAllowed) {
    return Response.json(
      {
        error:
          "2 vCPU · 8 GB and 4 vCPU · 16 GB Heavy VMs are available exclusively on Scale ($8/wk or $25/mo).",
        code: "SCALE_REQUIRED_FOR_HEAVY_VM",
      },
      { status: 403 },
    );
  }

  await db
    .update(projects)
    .set({
      sandboxTier: parsedBody.sandboxTier,
      sandboxSize: parsedBody.sandboxTier === "heavy" ? "2x8" : "1x4",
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
          options: { createIfMissing: false },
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
        // Best-effort teardown; still clear stale state so next wake boots with new tier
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

  const vcpus = resolveSandboxVcpusForPlan({
    planId,
    isAdmin,
    sandboxTier: parsedBody.sandboxTier,
  });

  return Response.json({
    ok: true,
    projectId,
    sandboxTier: parsedBody.sandboxTier,
    vcpus,
    ramGib: vcpus >= 2 ? 4 : 2,
    heavyVmAllowed: policy.heavyVmAllowed,
    restarted,
  });
}

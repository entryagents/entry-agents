import { getUserManagedFeatureAccess } from "@/lib/billing/managed-feature-access-server";
import { managedFeatureDeniedResponse } from "@/lib/billing/managed-feature-access";
import { z } from "zod";
import { requireAuthenticatedUser } from "@/app/api/chat/_lib/chat-context";
import {
  cancelAutomationScheduler,
  ensureAutomationSchedulerRunning,
} from "@/lib/automations/scheduler-control";
import { computeNextRunAt, validateSchedule } from "@/lib/automations/schedule";
import {
  deleteInactiveAutomation,
  getAutomationById,
  listAutomationRuns,
  updateAutomation,
} from "@/lib/db/automations";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ automationId: string }> };

const patchSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(400).nullable().optional(),
  prompt: z.string().trim().min(1).max(20_000).optional(),
  scheduleType: z.enum(["interval", "daily", "weekly", "cron"]).optional(),
  scheduleConfig: z
    .object({
      intervalMinutes: z.number().int().min(15).max(43200).optional(),
      hour: z.number().int().min(0).max(23).optional(),
      minute: z.number().int().min(0).max(59).optional(),
      daysOfWeek: z.array(z.number().int().min(0).max(6)).optional(),
      cronExpression: z.string().max(100).optional(),
    })
    .optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  executionMode: z.enum(["sandbox_free", "sandbox"]).optional(),
  repoOwner: z.string().trim().max(100).nullable().optional(),
  repoName: z.string().trim().max(100).nullable().optional(),
  repoBranch: z.string().trim().max(120).nullable().optional(),
  modelId: z.string().trim().max(120).nullable().optional(),
  reasoningEffort: z.string().trim().max(40).nullable().optional(),
  maxSpendCentsPerRun: z.number().int().min(1).max(5000).nullable().optional(),
  notifyEmailOn: z.enum(["always", "failures_only", "never"]).optional(),
  status: z.enum(["active", "paused"]).optional(),
});

export async function GET(_req: Request, context: RouteContext) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;

  const { automationId } = await context.params;
  const automation = await getAutomationById(automationId);
  if (!automation || automation.userId !== auth.userId) {
    return Response.json({ error: "Automation not found" }, { status: 404 });
  }

  const runs = await listAutomationRuns(automation.id, 40);
  return Response.json({ automation, runs });
}

export async function PATCH(req: Request, context: RouteContext) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;

  const { automationId } = await context.params;
  const existing = await getAutomationById(automationId);
  if (!existing || existing.userId !== auth.userId) {
    return Response.json({ error: "Automation not found" }, { status: 404 });
  }

  const rawBody = await req.json().catch(() => null);
  const parsed = patchSchema.safeParse(rawBody);
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid update payload", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const d = parsed.data;
  const nextScheduleType = d.scheduleType ?? existing.scheduleType;
  const nextScheduleConfig = d.scheduleConfig ?? existing.scheduleConfig;
  const nextTimezone = d.timezone ?? existing.timezone;
  const scheduleChanged =
    d.scheduleType !== undefined ||
    d.scheduleConfig !== undefined ||
    d.timezone !== undefined;

  if (scheduleChanged) {
    const check = validateSchedule(
      nextScheduleType,
      nextScheduleConfig,
      nextTimezone,
    );
    if (!check.ok) {
      return Response.json({ error: check.error }, { status: 400 });
    }
  }

  const nextStatus = d.status ?? existing.status;
  if (nextStatus === "active") {
    const access = await getUserManagedFeatureAccess(
      auth.userId,
      "automations",
    );
    if (!access.allowed) return managedFeatureDeniedResponse(access);
  }
  const resuming = d.status === "active" && existing.status !== "active";
  const pausing = d.status === "paused" && existing.status === "active";

  const nextRunAt =
    nextStatus === "active" &&
    (scheduleChanged || resuming || !existing.nextRunAt)
      ? computeNextRunAt(nextScheduleType, nextScheduleConfig, nextTimezone)
      : existing.nextRunAt;

  const updated = await updateAutomation(existing.id, {
    ...(d.name !== undefined ? { name: d.name } : {}),
    ...(d.description !== undefined ? { description: d.description } : {}),
    ...(d.prompt !== undefined ? { prompt: d.prompt } : {}),
    ...(d.scheduleType !== undefined ? { scheduleType: d.scheduleType } : {}),
    ...(d.scheduleConfig !== undefined
      ? { scheduleConfig: d.scheduleConfig }
      : {}),
    ...(d.timezone !== undefined ? { timezone: d.timezone } : {}),
    ...(d.executionMode !== undefined
      ? { executionMode: d.executionMode }
      : {}),
    ...(d.repoOwner !== undefined ? { repoOwner: d.repoOwner } : {}),
    ...(d.repoName !== undefined ? { repoName: d.repoName } : {}),
    ...(d.repoBranch !== undefined ? { repoBranch: d.repoBranch } : {}),
    ...(d.modelId !== undefined ? { modelId: d.modelId } : {}),
    ...(d.reasoningEffort !== undefined
      ? { reasoningEffort: d.reasoningEffort }
      : {}),
    ...(d.maxSpendCentsPerRun !== undefined
      ? { maxSpendCentsPerRun: d.maxSpendCentsPerRun }
      : {}),
    ...(d.notifyEmailOn !== undefined
      ? { notifyEmailOn: d.notifyEmailOn }
      : {}),
    ...(d.status !== undefined ? { status: d.status } : {}),
    ...(resuming ? { consecutiveFailures: 0 } : {}),
    nextRunAt,
  });

  if (pausing) {
    await cancelAutomationScheduler(existing.schedulerRunId);
    await updateAutomation(existing.id, { schedulerRunId: null });
  } else if (nextStatus === "active" && (scheduleChanged || resuming)) {
    await ensureAutomationSchedulerRunning(existing.id, {
      forceRestart: true,
    }).catch(() => {});
  }

  return Response.json({ automation: updated });
}

export async function DELETE(req: Request, context: RouteContext) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;

  const { automationId } = await context.params;
  const existing = await getAutomationById(automationId);
  if (!existing || existing.userId !== auth.userId) {
    return Response.json({ error: "Automation not found" }, { status: 404 });
  }

  const parsed = z
    .object({ confirmName: z.string() })
    .strict()
    .safeParse(await req.json().catch(() => null));
  if (!parsed.success || parsed.data.confirmName !== existing.name) {
    return Response.json(
      { error: "Confirm the automation name to permanently delete it." },
      { status: 400 },
    );
  }
  if (existing.status === "active") {
    return Response.json(
      { error: "Pause the automation before deleting it." },
      { status: 409 },
    );
  }
  const deleted = await deleteInactiveAutomation({
    id: existing.id,
    userId: auth.userId,
    confirmedName: parsed.data.confirmName,
  });
  if (!deleted)
    return Response.json(
      {
        error:
          "The automation changed or has an active run. Stop all runs and try again.",
      },
      { status: 409 },
    );
  await cancelAutomationScheduler(existing.schedulerRunId);
  return Response.json({ deleted: true });
}

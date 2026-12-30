import { getUserManagedFeatureAccess } from "@/lib/billing/managed-feature-access-server";
import { managedFeatureDeniedResponse } from "@/lib/billing/managed-feature-access";
import { z } from "zod";
import { requireAuthenticatedUser } from "@/app/api/chat/_lib/chat-context";
import { ensureAutomationSchedulerRunning } from "@/lib/automations/scheduler-control";
import { computeNextRunAt, validateSchedule } from "@/lib/automations/schedule";
import {
  createAutomation,
  getAutomationById,
  listAutomationsByUserId,
  listRecentAutomationRunsByUser,
} from "@/lib/db/automations";

export const dynamic = "force-dynamic";

const scheduleConfigSchema = z.object({
  intervalMinutes: z.number().int().min(15).max(43200).optional(),
  hour: z.number().int().min(0).max(23).optional(),
  minute: z.number().int().min(0).max(59).optional(),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).optional(),
  cronExpression: z.string().max(100).optional(),
});

const createAutomationSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(400).nullable().optional(),
  prompt: z.string().trim().min(1).max(20_000),
  scheduleType: z.enum(["interval", "daily", "weekly", "cron"]),
  scheduleConfig: scheduleConfigSchema,
  timezone: z.string().trim().min(1).max(64).default("UTC"),
  executionMode: z.enum(["sandbox_free", "sandbox"]).default("sandbox_free"),
  repoOwner: z.string().trim().max(100).nullable().optional(),
  repoName: z.string().trim().max(100).nullable().optional(),
  repoBranch: z.string().trim().max(120).nullable().optional(),
  modelId: z.string().trim().max(120).nullable().optional(),
  reasoningEffort: z.string().trim().max(40).nullable().optional(),
  maxSpendCentsPerRun: z.number().int().min(1).max(5000).nullable().optional(),
  notifyEmailOn: z.enum(["always", "failures_only", "never"]).default("always"),
});

export async function GET() {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;

  const [automations, recentRuns, access] = await Promise.all([
    listAutomationsByUserId(auth.userId),
    listRecentAutomationRunsByUser(auth.userId, 50),
    getUserManagedFeatureAccess(auth.userId, "automations"),
  ]);

  return Response.json({ automations, recentRuns, access });
}

export async function POST(req: Request) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;

  const rawBody = await req.json().catch(() => null);
  const parsed = createAutomationSchema.safeParse(rawBody);
  if (!parsed.success) {
    return Response.json(
      {
        error: "Invalid automation configuration",
        details: parsed.error.flatten(),
      },
      { status: 400 },
    );
  }

  const access = await getUserManagedFeatureAccess(auth.userId, "automations");
  if (!access.allowed) return managedFeatureDeniedResponse(access);

  const d = parsed.data;
  const validation = validateSchedule(
    d.scheduleType,
    d.scheduleConfig,
    d.timezone,
  );
  if (!validation.ok) {
    return Response.json({ error: validation.error }, { status: 400 });
  }

  const nextRunAt = computeNextRunAt(
    d.scheduleType,
    d.scheduleConfig,
    d.timezone,
  );
  const automation = await createAutomation({
    userId: auth.userId,
    name: d.name,
    description: d.description ?? null,
    prompt: d.prompt,
    scheduleType: d.scheduleType,
    scheduleConfig: d.scheduleConfig,
    timezone: d.timezone,
    executionMode: d.executionMode,
    repoOwner: d.repoOwner || null,
    repoName: d.repoName || null,
    repoBranch: d.repoBranch || null,
    modelId: d.modelId || null,
    reasoningEffort: d.reasoningEffort || null,
    maxSpendCentsPerRun: d.maxSpendCentsPerRun ?? null,
    notifyEmailOn: d.notifyEmailOn,
    status: "active",
    nextRunAt,
  });

  const schedulerRunId = await ensureAutomationSchedulerRunning(
    automation.id,
  ).catch((err) => {
    console.warn("[api/automations] Scheduler kick warning:", err);
    return null;
  });

  const current = await getAutomationById(automation.id).catch(() => undefined);
  return Response.json(
    { automation: current ?? automation, schedulerPending: !schedulerRunId },
    { status: 201 },
  );
}

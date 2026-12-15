import "server-only";

import { and, eq, gte, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { projects, sessions, usageEvents, workflowRuns } from "@/lib/db/schema";
import {
  DEFAULT_HEAVY_OVERFLOW_CENTS_PER_HOUR,
  DEFAULT_STANDARD_OVERFLOW_CENTS_PER_HOUR,
  DEFAULT_ULTRA_OVERFLOW_CENTS_PER_HOUR,
} from "@/lib/billing/sandbox-metering";
import {
  type AdminTelemetryWindow,
  getAdminTelemetryWindowMs,
} from "./admin-telemetry";

export type TaskRunStatus = "completed" | "aborted" | "failed";

export interface TaskCostTotals {
  runs: number;
  modelUsd: number;
  sandboxUsd: number;
  totalUsd: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  durationMs: number;
}

export interface TaskEconomicsDailyPoint {
  date: string;
  completed: number;
  wasted: number;
  completedUsd: number;
  wastedUsd: number;
}

export interface TaskEconomicsModelRow {
  modelId: string;
  completed: number;
  failedOrAborted: number;
  totalUsd: number;
  wastedUsd: number;
  costPerCompletedUsd: number | null;
}

export interface TaskEconomicsRunRow {
  id: string;
  sessionId: string;
  title: string;
  modelId: string | null;
  status: TaskRunStatus;
  startedAt: string;
  durationMs: number;
  vcpus: number;
  modelUsd: number;
  sandboxUsd: number;
  totalUsd: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  errorMessage: string | null;
}

export interface AdminTaskEconomics {
  window: AdminTelemetryWindow;
  byStatus: Record<TaskRunStatus, TaskCostTotals>;
  overall: TaskCostTotals;
  /** All spend (completed + failed + aborted) divided by completed runs. */
  costPerCompletedUsd: number | null;
  /** Only the completed runs' own spend, per completed run. */
  directCostPerCompletedUsd: number | null;
  wastedUsd: number;
  wastedSharePct: number;
  cacheHitPct: number;
  /** Runs with no attributed usage rows (written before attribution shipped). */
  unattributedRuns: number;
  /** Model spend in window not linked to any run. */
  unattributedModelUsd: number;
  daily: TaskEconomicsDailyPoint[];
  byModel: TaskEconomicsModelRow[];
  costliestRuns: TaskEconomicsRunRow[];
  recentWasted: TaskEconomicsRunRow[];
}

function emptyTotals(): TaskCostTotals {
  return {
    runs: 0,
    modelUsd: 0,
    sandboxUsd: 0,
    totalUsd: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    durationMs: 0,
  };
}

function addRun(t: TaskCostTotals, r: TaskEconomicsRunRow): void {
  t.runs += 1;
  t.modelUsd += r.modelUsd;
  t.sandboxUsd += r.sandboxUsd;
  t.totalUsd += r.totalUsd;
  t.inputTokens += r.inputTokens;
  t.cachedInputTokens += r.cachedInputTokens;
  t.outputTokens += r.outputTokens;
  t.durationMs += r.durationMs;
}

function vcpusFor(size: string | null, tier: string | null): number {
  if (size === "4x16") return 4;
  if (size === "2x8" || tier === "heavy") return 2;
  return 1;
}

function sandboxRateCentsPerHour(vcpus: number): number {
  if (vcpus >= 4) return DEFAULT_ULTRA_OVERFLOW_CENTS_PER_HOUR;
  if (vcpus >= 2) return DEFAULT_HEAVY_OVERFLOW_CENTS_PER_HOUR;
  return DEFAULT_STANDARD_OVERFLOW_CENTS_PER_HOUR;
}

export async function getAdminTaskEconomics(
  window: AdminTelemetryWindow = "30d",
): Promise<AdminTaskEconomics> {
  const cutoff = new Date(Date.now() - getAdminTelemetryWindowMs(window));

  const [runRows, usageRows, unattributed] = await Promise.all([
    db
      .select({
        id: workflowRuns.id,
        sessionId: workflowRuns.sessionId,
        title: sessions.title,
        modelId: workflowRuns.modelId,
        status: workflowRuns.status,
        startedAt: workflowRuns.startedAt,
        durationMs: workflowRuns.totalDurationMs,
        errorMessage: workflowRuns.errorMessage,
        hasSandbox: sql<boolean>`${sessions.sandboxState} is not null`,
        sandboxSize: projects.sandboxSize,
        sandboxTier: projects.sandboxTier,
      })
      .from(workflowRuns)
      .innerJoin(sessions, eq(workflowRuns.sessionId, sessions.id))
      .leftJoin(projects, eq(sessions.projectId, projects.id))
      .where(gte(workflowRuns.createdAt, cutoff)),
    db
      .select({
        workflowRunId: usageEvents.workflowRunId,
        costUsd: sql<number>`coalesce(sum(${usageEvents.costUsd}), 0)::double precision`,
        inputTokens: sql<number>`coalesce(sum(${usageEvents.inputTokens}), 0)::double precision`,
        cachedInputTokens: sql<number>`coalesce(sum(${usageEvents.cachedInputTokens}), 0)::double precision`,
        outputTokens: sql<number>`coalesce(sum(${usageEvents.outputTokens}), 0)::double precision`,
      })
      .from(usageEvents)
      .where(
        and(
          isNotNull(usageEvents.workflowRunId),
          gte(usageEvents.createdAt, cutoff),
        ),
      )
      .groupBy(usageEvents.workflowRunId),
    db
      .select({
        costUsd: sql<number>`coalesce(sum(${usageEvents.costUsd}), 0)::double precision`,
      })
      .from(usageEvents)
      .where(
        and(
          isNull(usageEvents.workflowRunId),
          gte(usageEvents.createdAt, cutoff),
        ),
      ),
  ]);

  const usageByRun = new Map(usageRows.map((u) => [u.workflowRunId, u]));

  const runs: TaskEconomicsRunRow[] = runRows.map((r) => {
    const usage = usageByRun.get(r.id);
    const vcpus = vcpusFor(r.sandboxSize ?? null, r.sandboxTier ?? null);
    const durationMs = Math.max(0, Math.min(r.durationMs, 86_400_000));
    const sandboxUsd = r.hasSandbox
      ? ((durationMs / 3_600_000) * sandboxRateCentsPerHour(vcpus)) / 100
      : 0;
    const modelUsd = Number(usage?.costUsd ?? 0);
    return {
      id: r.id,
      sessionId: r.sessionId,
      title: r.title,
      modelId: r.modelId,
      status: r.status,
      startedAt: r.startedAt.toISOString(),
      durationMs,
      vcpus,
      modelUsd,
      sandboxUsd,
      totalUsd: modelUsd + sandboxUsd,
      inputTokens: Number(usage?.inputTokens ?? 0),
      cachedInputTokens: Number(usage?.cachedInputTokens ?? 0),
      outputTokens: Number(usage?.outputTokens ?? 0),
      errorMessage: r.errorMessage,
    };
  });

  const byStatus: Record<TaskRunStatus, TaskCostTotals> = {
    completed: emptyTotals(),
    aborted: emptyTotals(),
    failed: emptyTotals(),
  };
  const overall = emptyTotals();
  const dailyMap = new Map<string, TaskEconomicsDailyPoint>();
  const modelMap = new Map<string, TaskEconomicsModelRow>();

  for (const r of runs) {
    addRun(byStatus[r.status], r);
    addRun(overall, r);
    const wasted = r.status !== "completed";

    const date = r.startedAt.slice(0, 10);
    const day = dailyMap.get(date) ?? {
      date,
      completed: 0,
      wasted: 0,
      completedUsd: 0,
      wastedUsd: 0,
    };
    if (wasted) {
      day.wasted += 1;
      day.wastedUsd += r.totalUsd;
    } else {
      day.completed += 1;
      day.completedUsd += r.totalUsd;
    }
    dailyMap.set(date, day);

    const key = r.modelId ?? "unknown";
    const m = modelMap.get(key) ?? {
      modelId: key,
      completed: 0,
      failedOrAborted: 0,
      totalUsd: 0,
      wastedUsd: 0,
      costPerCompletedUsd: null,
    };
    m.totalUsd += r.totalUsd;
    if (wasted) {
      m.failedOrAborted += 1;
      m.wastedUsd += r.totalUsd;
    } else {
      m.completed += 1;
    }
    modelMap.set(key, m);
  }

  for (const m of modelMap.values()) {
    m.costPerCompletedUsd = m.completed > 0 ? m.totalUsd / m.completed : null;
  }

  const completed = byStatus.completed.runs;
  const wastedUsd = byStatus.failed.totalUsd + byStatus.aborted.totalUsd;
  const promptTokens = overall.inputTokens;

  return {
    window,
    byStatus,
    overall,
    costPerCompletedUsd: completed > 0 ? overall.totalUsd / completed : null,
    directCostPerCompletedUsd:
      completed > 0 ? byStatus.completed.totalUsd / completed : null,
    wastedUsd,
    wastedSharePct:
      overall.totalUsd > 0 ? (wastedUsd / overall.totalUsd) * 100 : 0,
    cacheHitPct:
      promptTokens > 0 ? (overall.cachedInputTokens / promptTokens) * 100 : 0,
    unattributedRuns: runs.filter((r) => !usageByRun.has(r.id)).length,
    unattributedModelUsd: Number(unattributed[0]?.costUsd ?? 0),
    daily: [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
    byModel: [...modelMap.values()]
      .sort((a, b) => b.totalUsd - a.totalUsd)
      .slice(0, 12),
    costliestRuns: [...runs]
      .sort((a, b) => b.totalUsd - a.totalUsd)
      .slice(0, 10),
    recentWasted: runs
      .filter((r) => r.status !== "completed")
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, 10),
  };
}

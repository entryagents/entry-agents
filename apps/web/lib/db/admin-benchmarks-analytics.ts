import "server-only";

import { desc, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { benchmarkResults, benchmarkRuns } from "@/lib/db/schema";

export interface BenchmarkModelRow {
  modelId: string;
  shortName: string;
  totalTasks: number;
  passedTasks: number;
  passRatePct: number;
  avgLatencyMs: number;
  avgCostUsd: number;
}

export interface BenchmarkSuiteRow {
  benchmark: string;
  totalTasks: number;
  passedTasks: number;
  passRatePct: number;
}

export interface BenchmarkRunRow {
  id: string;
  suiteVersion: string;
  status: string;
  triggeredBy: string | null;
  startedAt: string;
  finishedAt: string | null;
  errorMessage: string | null;
}

export interface AdminBenchmarksAnalytics {
  generatedAt: string;
  totalRuns: number;
  totalGradedTasks: number;
  overallPassRatePct: number;
  byModel: BenchmarkModelRow[];
  bySuite: BenchmarkSuiteRow[];
  recentRuns: BenchmarkRunRow[];
}

export async function getAdminBenchmarksAnalytics(): Promise<AdminBenchmarksAnalytics> {
  const [runsRows, modelRows, suiteRows] = await Promise.all([
    db
      .select({
        id: benchmarkRuns.id,
        suiteVersion: benchmarkRuns.suiteVersion,
        status: benchmarkRuns.status,
        triggeredBy: benchmarkRuns.triggeredBy,
        startedAt: benchmarkRuns.startedAt,
        finishedAt: benchmarkRuns.finishedAt,
        errorMessage: benchmarkRuns.errorMessage,
      })
      .from(benchmarkRuns)
      .orderBy(desc(benchmarkRuns.startedAt))
      .limit(15)
      .catch(
        (): Array<{
          id: string;
          suiteVersion: string;
          status: string;
          triggeredBy: string | null;
          startedAt: Date;
          finishedAt: Date | null;
          errorMessage: string | null;
        }> => [],
      ),

    db
      .select({
        modelId: benchmarkResults.modelId,
        totalTasks: sql<number>`count(*)::int`,
        passedTasks: sql<number>`count(*) filter (where ${benchmarkResults.passed} = true)::int`,
        avgLatencyMs: sql<number>`coalesce(avg(${benchmarkResults.latencyMs}), 0)::double precision`,
        avgCostMicros: sql<number>`coalesce(avg(coalesce(${benchmarkResults.costMicros}, ${benchmarkResults.costCents} * 10000)), 0)::double precision`,
      })
      .from(benchmarkResults)
      .groupBy(benchmarkResults.modelId)
      .orderBy(
        desc(
          sql`count(*) filter (where ${benchmarkResults.passed} = true)::double precision / nullif(count(*), 0)`,
        ),
      )
      .limit(16)
      .catch(
        (): Array<{
          modelId: string;
          totalTasks: number;
          passedTasks: number;
          avgLatencyMs: number;
          avgCostMicros: number;
        }> => [],
      ),

    db
      .select({
        benchmark: benchmarkResults.benchmark,
        totalTasks: sql<number>`count(*)::int`,
        passedTasks: sql<number>`count(*) filter (where ${benchmarkResults.passed} = true)::int`,
      })
      .from(benchmarkResults)
      .groupBy(benchmarkResults.benchmark)
      .orderBy(desc(sql`count(*)`))
      .catch(
        (): Array<{
          benchmark: string;
          totalTasks: number;
          passedTasks: number;
        }> => [],
      ),
  ]);

  const byModel: BenchmarkModelRow[] = modelRows.map((r) => {
    const total = Number(r.totalTasks) || 0;
    const passed = Number(r.passedTasks) || 0;
    return {
      modelId: r.modelId,
      shortName:
        r.modelId.length > 26 ? `${r.modelId.slice(0, 24)}…` : r.modelId,
      totalTasks: total,
      passedTasks: passed,
      passRatePct: total > 0 ? Math.round((passed / total) * 1000) / 10 : 0,
      avgLatencyMs: Math.round(Number(r.avgLatencyMs) || 0),
      avgCostUsd: (Number(r.avgCostMicros) || 0) / 1_000_000,
    };
  });

  const bySuite: BenchmarkSuiteRow[] = suiteRows.map((r) => {
    const total = Number(r.totalTasks) || 0;
    const passed = Number(r.passedTasks) || 0;
    return {
      benchmark: r.benchmark,
      totalTasks: total,
      passedTasks: passed,
      passRatePct: total > 0 ? Math.round((passed / total) * 1000) / 10 : 0,
    };
  });

  const totalGradedTasks = byModel.reduce((s, r) => s + r.totalTasks, 0);
  const totalPassedTasks = byModel.reduce((s, r) => s + r.passedTasks, 0);
  const overallPassRatePct =
    totalGradedTasks > 0
      ? Math.round((totalPassedTasks / totalGradedTasks) * 1000) / 10
      : 0;

  return {
    generatedAt: new Date().toISOString(),
    totalRuns: runsRows.length,
    totalGradedTasks,
    overallPassRatePct,
    byModel,
    bySuite,
    recentRuns: runsRows.map((r) => ({
      id: r.id,
      suiteVersion: r.suiteVersion,
      status: r.status,
      triggeredBy: r.triggeredBy,
      startedAt: new Date(r.startedAt).toISOString(),
      finishedAt: r.finishedAt ? new Date(r.finishedAt).toISOString() : null,
      errorMessage: r.errorMessage,
    })),
  };
}

import { desc, eq, gte, isNotNull, sql } from "drizzle-orm";
import { db } from "./client";
import { managedFeatureCandidateFilter } from "./managed-feature-candidate-filter";
import {
  automationRuns,
  automations,
  prReviewRuns,
  repoReviewConfigs,
  users,
} from "./schema";

export interface AdminAutomationsTelemetry {
  overview: {
    totalAutomations: number;
    activeAutomations: number;
    pausedAutomations: number;
    autoPausedAutomations: number;
    overdueSchedulers: number;
    enabledPrReviewRepos: number;
    totalAutomationRuns: number;
    automationSuccessRate: number;
    automationTotalCostUsd: number;
    totalPrReviewRuns: number;
    prMentionRuns: number;
    prReviewSuccessRate: number;
    prReviewTotalCostUsd: number;
    prFixesTriggered: number;
  };
  overdueList: Array<{
    id: string;
    name: string;
    userEmail: string | null;
    nextRunAt: string | null;
    schedulerRunId: string | null;
    consecutiveFailures: number;
  }>;
  recentAutomationRuns: Array<{
    id: string;
    automationId: string;
    automationName: string;
    userEmail: string | null;
    chatId: string | null;
    triggerType: string;
    executionMode: string;
    status: string;
    costUsd: string;
    durationMs: number | null;
    errorMessage: string | null;
    createdAt: string;
  }>;
  recentPrReviewRuns: Array<{
    id: string;
    repoOwner: string;
    repoName: string;
    prNumber: number;
    prTitle: string | null;
    userEmail: string | null;
    chatId: string | null;
    triggerType: string;
    status: string;
    verdict: string | null;
    findingsCount: number;
    fixTriggeredAt: string | null;
    costUsd: string;
    durationMs: number | null;
    errorMessage: string | null;
    createdAt: string;
  }>;
}

export async function getAdminAutomationsTelemetry(
  since: Date | null,
): Promise<AdminAutomationsTelemetry> {
  const overdueCutoff = new Date(Date.now() - 5 * 60 * 1000);

  const [
    autoCounts,
    overdueRows,
    prRepoCount,
    autoRunAgg,
    prRunAgg,
    recentAutoRuns,
    recentPrRuns,
  ] = await Promise.all([
    db
      .select({
        total: sql<number>`count(*)::int`,
        active: sql<number>`count(*) filter (where ${automations.status} = 'active')::int`,
        paused: sql<number>`count(*) filter (where ${automations.status} = 'paused')::int`,
        autoPaused: sql<number>`count(*) filter (where ${automations.status} = 'auto_paused')::int`,
      })
      .from(automations),

    db
      .select({
        id: automations.id,
        name: automations.name,
        userEmail: users.email,
        nextRunAt: automations.nextRunAt,
        schedulerRunId: automations.schedulerRunId,
        consecutiveFailures: automations.consecutiveFailures,
      })
      .from(automations)
      .leftJoin(users, eq(automations.userId, users.id))
      .where(
        sql`${automations.status} = 'active' and ${automations.nextRunAt} is not null and ${automations.nextRunAt} < ${overdueCutoff}`,
      )
      .orderBy(automations.nextRunAt)
      .limit(25),

    db
      .select({
        enabled: sql<number>`count(*) filter (where ${repoReviewConfigs.enabled} = true)::int`,
      })
      .from(repoReviewConfigs),

    db
      .select({
        total: sql<number>`count(*)::int`,
        succeeded: sql<number>`count(*) filter (where ${automationRuns.status} = 'succeeded')::int`,
        costUsd: sql<string>`coalesce(sum(${automationRuns.costUsd}), 0)::text`,
      })
      .from(automationRuns)
      .where(since ? gte(automationRuns.createdAt, since) : undefined),

    db
      .select({
        total: sql<number>`count(*)::int`,
        completed: sql<number>`count(*) filter (where ${prReviewRuns.status} = 'completed')::int`,
        mentions: sql<number>`count(*) filter (where ${prReviewRuns.triggerType} = 'pr_mention')::int`,
        fixesTriggered: sql<number>`count(*) filter (where ${prReviewRuns.fixTriggeredAt} is not null)::int`,
        costUsd: sql<string>`coalesce(sum(${prReviewRuns.costUsd}), 0)::text`,
      })
      .from(prReviewRuns)
      .where(since ? gte(prReviewRuns.createdAt, since) : undefined),

    db
      .select({
        id: automationRuns.id,
        automationId: automationRuns.automationId,
        automationName: automations.name,
        userEmail: users.email,
        chatId: automationRuns.chatId,
        triggerType: automationRuns.triggerType,
        executionMode: automationRuns.executionMode,
        status: automationRuns.status,
        costUsd: automationRuns.costUsd,
        durationMs: automationRuns.durationMs,
        errorMessage: automationRuns.errorMessage,
        createdAt: automationRuns.createdAt,
      })
      .from(automationRuns)
      .innerJoin(automations, eq(automationRuns.automationId, automations.id))
      .leftJoin(users, eq(automationRuns.userId, users.id))
      .where(since ? gte(automationRuns.createdAt, since) : undefined)
      .orderBy(desc(automationRuns.createdAt))
      .limit(35),

    db
      .select({
        id: prReviewRuns.id,
        repoOwner: prReviewRuns.repoOwner,
        repoName: prReviewRuns.repoName,
        prNumber: prReviewRuns.prNumber,
        prTitle: prReviewRuns.prTitle,
        userEmail: users.email,
        chatId: prReviewRuns.chatId,
        triggerType: prReviewRuns.triggerType,
        status: prReviewRuns.status,
        verdict: prReviewRuns.verdict,
        findingsCount: prReviewRuns.findingsCount,
        fixTriggeredAt: prReviewRuns.fixTriggeredAt,
        costUsd: prReviewRuns.costUsd,
        durationMs: prReviewRuns.durationMs,
        errorMessage: prReviewRuns.errorMessage,
        createdAt: prReviewRuns.createdAt,
      })
      .from(prReviewRuns)
      .leftJoin(users, eq(prReviewRuns.userId, users.id))
      .where(since ? gte(prReviewRuns.createdAt, since) : undefined)
      .orderBy(desc(prReviewRuns.createdAt))
      .limit(35),
  ]);

  const ac = autoCounts[0] ?? { total: 0, active: 0, paused: 0, autoPaused: 0 };
  const ar = autoRunAgg[0] ?? { total: 0, succeeded: 0, costUsd: "0" };
  const pr = prRunAgg[0] ?? {
    total: 0,
    completed: 0,
    mentions: 0,
    fixesTriggered: 0,
    costUsd: "0",
  };

  return {
    overview: {
      totalAutomations: ac.total,
      activeAutomations: ac.active,
      pausedAutomations: ac.paused,
      autoPausedAutomations: ac.autoPaused,
      overdueSchedulers: overdueRows.length,
      enabledPrReviewRepos: prRepoCount[0]?.enabled ?? 0,
      totalAutomationRuns: ar.total,
      automationSuccessRate:
        ar.total > 0 ? Math.round((ar.succeeded / ar.total) * 100) : 100,
      automationTotalCostUsd: Number(ar.costUsd) || 0,
      totalPrReviewRuns: pr.total,
      prMentionRuns: pr.mentions,
      prReviewSuccessRate:
        pr.total > 0 ? Math.round((pr.completed / pr.total) * 100) : 100,
      prReviewTotalCostUsd: Number(pr.costUsd) || 0,
      prFixesTriggered: pr.fixesTriggered,
    },
    overdueList: overdueRows.map((row) => ({
      ...row,
      nextRunAt: row.nextRunAt ? row.nextRunAt.toISOString() : null,
    })),
    recentAutomationRuns: recentAutoRuns.map((row) => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
    })),
    recentPrReviewRuns: recentPrRuns.map((row) => ({
      ...row,
      fixTriggeredAt: row.fixTriggeredAt
        ? row.fixTriggeredAt.toISOString()
        : null,
      createdAt: row.createdAt.toISOString(),
    })),
  };
}

export async function listOverdueActiveAutomationIds(
  limit = 25,
): Promise<string[]> {
  const overdueCutoff = new Date(Date.now() - 5 * 60 * 1000);
  const rows = await db
    .select({ id: automations.id })
    .from(automations)
    .innerJoin(users, eq(users.id, automations.userId))
    .where(
      sql`${automations.status} = 'active' and ${isNotNull(automations.nextRunAt)} and ${automations.nextRunAt} < ${overdueCutoff} and ${managedFeatureCandidateFilter("automations")}`,
    )
    .limit(limit);
  return rows.map((r) => r.id);
}

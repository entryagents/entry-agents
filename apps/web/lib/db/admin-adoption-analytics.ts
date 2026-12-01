import "server-only";

import { desc, gte, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import {
  chatSteeringInbox,
  compactionEvents,
  githubRepoIndex,
  userPreferences,
  vercelProjectLinks,
} from "@/lib/db/schema";

export interface FeatureAdoptionRow {
  feature: string;
  enabledUsers: number;
  adoptionPct: number;
}

export interface CountBucket {
  label: string;
  count: number;
}

export interface DailyCompactionPoint {
  date: string;
  label: string;
  events: number;
  tokensReclaimed: number;
  toolsPruned: number;
}

export interface AdminAdoptionAnalytics {
  generatedAt: string;
  configuredUsers: number;
  featureAdoption: FeatureAdoptionRow[];
  permissionModes: CountBucket[];
  preferredModels: CountBucket[];
  platformEcosystem: {
    vercelLinkedProjects: number;
    vercelLinkedUsers: number;
    indexedGithubRepos: number;
    indexedGithubUsers: number;
    steeringMessagesTotal: number;
    steeringChatsDistinct: number;
  };
  compaction: {
    events30d: number;
    tokensReclaimed30d: number;
    toolsPruned30d: number;
    avgSavingsPct30d: number;
    daily14d: DailyCompactionPoint[];
  };
}

export async function getAdminAdoptionAnalytics(): Promise<AdminAdoptionAnalytics> {
  const now = new Date();
  const cutoff30d = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const cutoff14d = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

  const [
    prefSummaryRows,
    permissionRows,
    preferredModelRows,
    vercelRows,
    repoIndexRows,
    steeringRows,
    compactionSummaryRows,
    compactionDailyRows,
  ] = await Promise.all([
    db
      .select({
        total: sql<number>`count(*)::int`,
        autoCommitPush: sql<number>`count(*) filter (where ${userPreferences.autoCommitPush} = true)::int`,
        autoCreatePr: sql<number>`count(*) filter (where ${userPreferences.autoCreatePr} = true)::int`,
        guidedFrontend: sql<number>`count(*) filter (where ${userPreferences.guidedFrontendWorkflowEnabled} = true)::int`,
        alertsEnabled: sql<number>`count(*) filter (where ${userPreferences.alertsEnabled} = true)::int`,
        alertSound: sql<number>`count(*) filter (where ${userPreferences.alertSoundEnabled} = true)::int`,
        publicUsage: sql<number>`count(*) filter (where ${userPreferences.publicUsageEnabled} = true)::int`,
        splitDiff: sql<number>`count(*) filter (where ${userPreferences.defaultDiffMode} = 'split')::int`,
        globalSkills: sql<number>`count(*) filter (where jsonb_array_length(${userPreferences.globalSkillRefs}) > 0)::int`,
      })
      .from(userPreferences)
      .catch(
        (): Array<{
          total: number;
          autoCommitPush: number;
          autoCreatePr: number;
          guidedFrontend: number;
          alertsEnabled: number;
          alertSound: number;
          publicUsage: number;
          splitDiff: number;
          globalSkills: number;
        }> => [],
      ),

    db
      .select({
        label: userPreferences.defaultPermissionMode,
        count: sql<number>`count(*)::int`,
      })
      .from(userPreferences)
      .groupBy(userPreferences.defaultPermissionMode)
      .orderBy(desc(sql`count(*)`))
      .catch((): Array<{ label: string; count: number }> => []),

    db
      .select({
        label: sql<string>`coalesce(${userPreferences.defaultModelId}, 'Platform default')`,
        count: sql<number>`count(*)::int`,
      })
      .from(userPreferences)
      .groupBy(
        sql`coalesce(${userPreferences.defaultModelId}, 'Platform default')`,
      )
      .orderBy(desc(sql`count(*)`))
      .limit(8)
      .catch((): Array<{ label: string; count: number }> => []),

    db
      .select({
        projects: sql<number>`count(*)::int`,
        users: sql<number>`count(distinct ${vercelProjectLinks.userId})::int`,
      })
      .from(vercelProjectLinks)
      .catch((): Array<{ projects: number; users: number }> => []),

    db
      .select({
        repos: sql<number>`coalesce(sum(jsonb_array_length(${githubRepoIndex.repos})), 0)::int`,
        users: sql<number>`count(distinct ${githubRepoIndex.userId})::int`,
      })
      .from(githubRepoIndex)
      .catch((): Array<{ repos: number; users: number }> => []),

    db
      .select({
        total: sql<number>`count(*)::int`,
        chats: sql<number>`count(distinct ${chatSteeringInbox.chatId})::int`,
      })
      .from(chatSteeringInbox)
      .catch((): Array<{ total: number; chats: number }> => []),

    db
      .select({
        events: sql<number>`count(*)::int`,
        reclaimed: sql<number>`coalesce(sum(greatest(0, ${compactionEvents.preCompactTokens} - ${compactionEvents.postCompactTokens})), 0)::bigint`,
        toolsPruned: sql<number>`coalesce(sum(${compactionEvents.compactedToolCalls}), 0)::int`,
        avgSavingsPct: sql<number>`coalesce(avg(case when ${compactionEvents.preCompactTokens} > 0 then (1.0 - (${compactionEvents.postCompactTokens}::double precision / ${compactionEvents.preCompactTokens}::double precision)) * 100.0 else 0 end), 0)::double precision`,
      })
      .from(compactionEvents)
      .where(gte(compactionEvents.createdAt, cutoff30d))
      .catch(
        (): Array<{
          events: number;
          reclaimed: number;
          toolsPruned: number;
          avgSavingsPct: number;
        }> => [],
      ),

    db
      .select({
        day: sql<string>`to_char(date_trunc('day', ${compactionEvents.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
        events: sql<number>`count(*)::int`,
        reclaimed: sql<number>`coalesce(sum(greatest(0, ${compactionEvents.preCompactTokens} - ${compactionEvents.postCompactTokens})), 0)::bigint`,
        toolsPruned: sql<number>`coalesce(sum(${compactionEvents.compactedToolCalls}), 0)::int`,
      })
      .from(compactionEvents)
      .where(gte(compactionEvents.createdAt, cutoff14d))
      .groupBy(
        sql`to_char(date_trunc('day', ${compactionEvents.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
      )
      .catch(
        (): Array<{
          day: string;
          events: number;
          reclaimed: number;
          toolsPruned: number;
        }> => [],
      ),
  ]);

  const pref = prefSummaryRows[0];
  const configuredUsers = Number(pref?.total) || 0;
  const denom = Math.max(configuredUsers, 1);

  const featureAdoption: FeatureAdoptionRow[] = [
    {
      feature: "Alerts enabled",
      enabledUsers: Number(pref?.alertsEnabled) || 0,
      adoptionPct:
        Math.round(((Number(pref?.alertsEnabled) || 0) / denom) * 1000) / 10,
    },
    {
      feature: "Alert sound",
      enabledUsers: Number(pref?.alertSound) || 0,
      adoptionPct:
        Math.round(((Number(pref?.alertSound) || 0) / denom) * 1000) / 10,
    },
    {
      feature: "Split diff view",
      enabledUsers: Number(pref?.splitDiff) || 0,
      adoptionPct:
        Math.round(((Number(pref?.splitDiff) || 0) / denom) * 1000) / 10,
    },
    {
      feature: "Auto commit & push",
      enabledUsers: Number(pref?.autoCommitPush) || 0,
      adoptionPct:
        Math.round(((Number(pref?.autoCommitPush) || 0) / denom) * 1000) / 10,
    },
    {
      feature: "Auto create PR",
      enabledUsers: Number(pref?.autoCreatePr) || 0,
      adoptionPct:
        Math.round(((Number(pref?.autoCreatePr) || 0) / denom) * 1000) / 10,
    },
    {
      feature: "Guided frontend",
      enabledUsers: Number(pref?.guidedFrontend) || 0,
      adoptionPct:
        Math.round(((Number(pref?.guidedFrontend) || 0) / denom) * 1000) / 10,
    },
    {
      feature: "Global skills",
      enabledUsers: Number(pref?.globalSkills) || 0,
      adoptionPct:
        Math.round(((Number(pref?.globalSkills) || 0) / denom) * 1000) / 10,
    },
    {
      feature: "Public usage profile",
      enabledUsers: Number(pref?.publicUsage) || 0,
      adoptionPct:
        Math.round(((Number(pref?.publicUsage) || 0) / denom) * 1000) / 10,
    },
  ].sort((a, b) => b.adoptionPct - a.adoptionPct);

  const dailyCompactionMap = new Map(
    compactionDailyRows.map((r) => [
      r.day,
      {
        events: Number(r.events) || 0,
        tokensReclaimed: Number(r.reclaimed) || 0,
        toolsPruned: Number(r.toolsPruned) || 0,
      },
    ]),
  );

  const daily14d: DailyCompactionPoint[] = [];
  for (let i = 13; i >= 0; i -= 1) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
    const iso = d.toISOString().slice(0, 10);
    const v = dailyCompactionMap.get(iso);
    daily14d.push({
      date: iso,
      label: iso.slice(5),
      events: v?.events ?? 0,
      tokensReclaimed: v?.tokensReclaimed ?? 0,
      toolsPruned: v?.toolsPruned ?? 0,
    });
  }

  const compSummary = compactionSummaryRows[0];

  return {
    generatedAt: now.toISOString(),
    configuredUsers,
    featureAdoption,
    permissionModes: permissionRows.map((r) => ({
      label: r.label,
      count: Number(r.count) || 0,
    })),
    preferredModels: preferredModelRows.map((r) => ({
      label: r.label,
      count: Number(r.count) || 0,
    })),
    platformEcosystem: {
      vercelLinkedProjects: Number(vercelRows[0]?.projects) || 0,
      vercelLinkedUsers: Number(vercelRows[0]?.users) || 0,
      indexedGithubRepos: Number(repoIndexRows[0]?.repos) || 0,
      indexedGithubUsers: Number(repoIndexRows[0]?.users) || 0,
      steeringMessagesTotal: Number(steeringRows[0]?.total) || 0,
      steeringChatsDistinct: Number(steeringRows[0]?.chats) || 0,
    },
    compaction: {
      events30d: Number(compSummary?.events) || 0,
      tokensReclaimed30d: Number(compSummary?.reclaimed) || 0,
      toolsPruned30d: Number(compSummary?.toolsPruned) || 0,
      avgSavingsPct30d:
        Math.round((Number(compSummary?.avgSavingsPct) || 0) * 10) / 10,
      daily14d,
    },
  };
}

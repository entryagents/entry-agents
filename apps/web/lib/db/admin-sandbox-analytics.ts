import "server-only";

import { desc, gte, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { sessions } from "@/lib/db/schema";

export interface DailyWorkspacePoint {
  date: string;
  label: string;
  created: number;
  failed: number;
  withPr: number;
}

export interface LifecycleStateCount {
  state: string;
  count: number;
}

export interface TopRepoRow {
  repo: string;
  sessions: number;
  linesAdded: number;
  linesRemoved: number;
  prsOpened: number;
  prsMerged: number;
}

export interface SandboxErrorRow {
  error: string;
  count: number;
  lastSeenAt: string;
}

export interface AdminSandboxAnalytics {
  generatedAt: string;
  totals: {
    totalSessions: number;
    sessions30d: number;
    totalLinesAdded: number;
    totalLinesRemoved: number;
    totalPrsOpened: number;
    totalPrsMerged: number;
    distinctRepos: number;
    lifecycleFailures30d: number;
  };
  daily14d: DailyWorkspacePoint[];
  lifecycleStates: LifecycleStateCount[];
  topRepos: TopRepoRow[];
  recentErrors: SandboxErrorRow[];
}

export async function getAdminSandboxAnalytics(
  window: import("./admin-telemetry").AdminTelemetryWindow = "30d",
): Promise<AdminSandboxAnalytics> {
  const { getAdminTelemetryWindowMs } = await import("./admin-telemetry");
  const now = new Date();
  const cutoff30d = new Date(now.getTime() - getAdminTelemetryWindowMs(window));
  const cutoff14d = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

  const [totalsRow, dailyRows, lifecycleRows, repoRows, errorRows] =
    await Promise.all([
      db
        .select({
          totalSessions: sql<number>`count(*)::int`,
          sessions30d: sql<number>`count(*) filter (where ${sessions.createdAt} >= ${cutoff30d.toISOString()}::timestamptz)::int`,
          totalLinesAdded: sql<number>`coalesce(sum(${sessions.linesAdded}), 0)::bigint`,
          totalLinesRemoved: sql<number>`coalesce(sum(${sessions.linesRemoved}), 0)::bigint`,
          totalPrsOpened: sql<number>`count(*) filter (where ${sessions.prNumber} IS NOT NULL)::int`,
          totalPrsMerged: sql<number>`count(*) filter (where ${sessions.prStatus} = 'merged')::int`,
          distinctRepos: sql<number>`count(distinct (${sessions.repoOwner} || '/' || ${sessions.repoName})) filter (where ${sessions.repoOwner} IS NOT NULL AND ${sessions.repoName} IS NOT NULL)::int`,
          lifecycleFailures30d: sql<number>`count(*) filter (where ${sessions.createdAt} >= ${cutoff30d.toISOString()}::timestamptz AND (${sessions.lifecycleState} = 'failed' OR ${sessions.lifecycleError} IS NOT NULL))::int`,
        })
        .from(sessions)
        .catch(() => [
          {
            totalSessions: 0,
            sessions30d: 0,
            totalLinesAdded: 0,
            totalLinesRemoved: 0,
            totalPrsOpened: 0,
            totalPrsMerged: 0,
            distinctRepos: 0,
            lifecycleFailures30d: 0,
          },
        ]),

      db
        .select({
          day: sql<string>`to_char(date_trunc('day', ${sessions.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
          created: sql<number>`count(*)::int`,
          failed: sql<number>`count(*) filter (where ${sessions.status} = 'failed' OR ${sessions.lifecycleState} = 'failed')::int`,
          withPr: sql<number>`count(*) filter (where ${sessions.prNumber} IS NOT NULL)::int`,
        })
        .from(sessions)
        .where(gte(sessions.createdAt, cutoff14d))
        .groupBy(
          sql`to_char(date_trunc('day', ${sessions.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
        )
        .catch(
          (): Array<{
            day: string;
            created: number;
            failed: number;
            withPr: number;
          }> => [],
        ),

      db
        .select({
          state: sql<string>`coalesce(${sessions.lifecycleState}, ${sessions.status})`,
          count: sql<number>`count(*)::int`,
        })
        .from(sessions)
        .groupBy(sql`coalesce(${sessions.lifecycleState}, ${sessions.status})`)
        .orderBy(desc(sql`count(*)`))
        .limit(10)
        .catch((): Array<{ state: string; count: number }> => []),

      db
        .select({
          repo: sql<string>`${sessions.repoOwner} || '/' || ${sessions.repoName}`,
          sessionsCount: sql<number>`count(*)::int`,
          linesAdded: sql<number>`coalesce(sum(${sessions.linesAdded}), 0)::bigint`,
          linesRemoved: sql<number>`coalesce(sum(${sessions.linesRemoved}), 0)::bigint`,
          prsOpened: sql<number>`count(*) filter (where ${sessions.prNumber} IS NOT NULL)::int`,
          prsMerged: sql<number>`count(*) filter (where ${sessions.prStatus} = 'merged')::int`,
        })
        .from(sessions)
        .where(
          sql`${sessions.repoOwner} IS NOT NULL AND ${sessions.repoName} IS NOT NULL`,
        )
        .groupBy(sql`${sessions.repoOwner} || '/' || ${sessions.repoName}`)
        .orderBy(desc(sql`count(*)`))
        .limit(10)
        .catch(
          (): Array<{
            repo: string;
            sessionsCount: number;
            linesAdded: number;
            linesRemoved: number;
            prsOpened: number;
            prsMerged: number;
          }> => [],
        ),

      db
        .select({
          lifecycleError: sessions.lifecycleError,
          updatedAt: sessions.updatedAt,
        })
        .from(sessions)
        .where(sql`${sessions.lifecycleError} IS NOT NULL`)
        .orderBy(desc(sessions.updatedAt))
        .limit(150)
        .catch(
          (): Array<{
            lifecycleError: string | null;
            updatedAt: Date;
          }> => [],
        ),
    ]);

  const dailyMap = new Map(
    dailyRows.map((r) => [
      r.day,
      {
        created: Number(r.created) || 0,
        failed: Number(r.failed) || 0,
        withPr: Number(r.withPr) || 0,
      },
    ]),
  );

  const daily14d: DailyWorkspacePoint[] = [];
  for (let i = 13; i >= 0; i -= 1) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
    const iso = d.toISOString().slice(0, 10);
    const v = dailyMap.get(iso);
    daily14d.push({
      date: iso,
      label: iso.slice(5),
      created: v?.created ?? 0,
      failed: v?.failed ?? 0,
      withPr: v?.withPr ?? 0,
    });
  }

  const errMap = new Map<string, { count: number; lastSeenAt: Date }>();
  for (const row of errorRows) {
    const firstLine = (row.lifecycleError ?? "").split("\n")[0]?.trim() ?? "";
    if (!firstLine) continue;
    const normalized =
      firstLine.length > 100 ? `${firstLine.slice(0, 98)}…` : firstLine;
    const existing = errMap.get(normalized);
    const dt = new Date(row.updatedAt);
    if (existing) {
      existing.count += 1;
      if (dt > existing.lastSeenAt) existing.lastSeenAt = dt;
    } else {
      errMap.set(normalized, { count: 1, lastSeenAt: dt });
    }
  }

  const recentErrors: SandboxErrorRow[] = Array.from(errMap.entries())
    .map(([error, info]) => ({
      error,
      count: info.count,
      lastSeenAt: info.lastSeenAt.toISOString(),
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  const t = totalsRow[0];

  return {
    generatedAt: now.toISOString(),
    totals: {
      totalSessions: Number(t?.totalSessions) || 0,
      sessions30d: Number(t?.sessions30d) || 0,
      totalLinesAdded: Number(t?.totalLinesAdded) || 0,
      totalLinesRemoved: Number(t?.totalLinesRemoved) || 0,
      totalPrsOpened: Number(t?.totalPrsOpened) || 0,
      totalPrsMerged: Number(t?.totalPrsMerged) || 0,
      distinctRepos: Number(t?.distinctRepos) || 0,
      lifecycleFailures30d: Number(t?.lifecycleFailures30d) || 0,
    },
    daily14d,
    lifecycleStates: lifecycleRows.map((r) => ({
      state: r.state,
      count: Number(r.count) || 0,
    })),
    topRepos: repoRows.map((r) => ({
      repo: r.repo,
      sessions: Number(r.sessionsCount) || 0,
      linesAdded: Number(r.linesAdded) || 0,
      linesRemoved: Number(r.linesRemoved) || 0,
      prsOpened: Number(r.prsOpened) || 0,
      prsMerged: Number(r.prsMerged) || 0,
    })),
    recentErrors,
  };
}

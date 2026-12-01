import "server-only";

import { desc, gte, sql } from "drizzle-orm";
import { getPlanDefinition } from "@/lib/billing/plans";
import { db } from "@/lib/db/client";
import { usageEvents, users } from "@/lib/db/schema";

export interface RetentionCohortRow {
  weekStart: string;
  label: string;
  cohortSize: number;
  /** Retention percentages for W0..W7 (null if that week is in the future). */
  weeks: Array<{
    weekOffset: number;
    activeUsers: number;
    pct: number;
  } | null>;
}

export interface RetentionCurvePoint {
  week: string;
  avgRetentionPct: number;
  cohortsSampled: number;
}

export interface PowerUserRow {
  id: string;
  username: string;
  email: string | null;
  planName: string;
  location: string;
  spend30dUsd: number;
  tokens30d: number;
  turns30d: number;
  activeDays30d: number;
  creditBalanceCents: number;
}

export interface ChurnRiskRow {
  id: string;
  username: string;
  email: string | null;
  planName: string;
  creditBalanceCents: number;
  daysSinceActive: number;
  reason: string;
}

export interface AdminRetentionPayload {
  generatedAt: string;
  cohorts: RetentionCohortRow[];
  averageCurve: RetentionCurvePoint[];
  powerUsers: PowerUserRow[];
  churnRisk: ChurnRiskRow[];
}

function getMondayUtc(d: Date): Date {
  const copy = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
  );
  const day = copy.getUTCDay();
  const diff = (day + 6) % 7; // Monday = 0
  copy.setUTCDate(copy.getUTCDate() - diff);
  return copy;
}

function formatIsoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function formatWeekLabel(d: Date): string {
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export async function getAdminRetentionAnalytics(): Promise<AdminRetentionPayload> {
  const now = new Date();
  const currentMonday = getMondayUtc(now);
  const oldestCohortMonday = new Date(currentMonday.getTime() - 7 * WEEK_MS);
  const cutoff30d = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  const [allUsers, weeklyActivityRows, usage30dRows] = await Promise.all([
    db
      .select({
        id: users.id,
        username: users.username,
        email: users.email,
        plan: users.plan,
        creditBalanceCents: users.creditBalanceCents,
        createdAt: users.createdAt,
        lastLoginAt: users.lastLoginAt,
        lastSeenAt: users.lastSeenAt,
        lastCity: users.lastCity,
        lastCountry: users.lastCountry,
      })
      .from(users)
      .orderBy(desc(users.createdAt))
      .limit(2000)
      .catch(() => []),

    // Distinct (userId, active_week_monday) for the last 8 weeks
    db
      .select({
        userId: usageEvents.userId,
        weekStart: sql<string>`to_char(date_trunc('week', ${usageEvents.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
      })
      .from(usageEvents)
      .where(gte(usageEvents.createdAt, oldestCohortMonday))
      .groupBy(
        usageEvents.userId,
        sql`to_char(date_trunc('week', ${usageEvents.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
      )
      .catch(() => []),

    // 30d per-user usage rollup for power users leaderboard
    db
      .select({
        userId: usageEvents.userId,
        turns: sql<number>`count(*)::int`,
        tokens: sql<number>`coalesce(sum(${usageEvents.inputTokens} + ${usageEvents.outputTokens}), 0)::double precision`,
        spendUsd: sql<number>`coalesce(sum(${usageEvents.costUsd}), 0)::double precision`,
        activeDays: sql<number>`count(distinct to_char(date_trunc('day', ${usageEvents.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD'))::int`,
      })
      .from(usageEvents)
      .where(gte(usageEvents.createdAt, cutoff30d))
      .groupBy(usageEvents.userId)
      .orderBy(desc(sql`coalesce(sum(${usageEvents.costUsd}), 0)`))
      .limit(20)
      .catch(() => []),
  ]);

  const userById = new Map(allUsers.map((u) => [u.id, u]));

  // Map userId -> Set of active week ISO keys
  const activeWeeksByUser = new Map<string, Set<string>>();
  for (const row of weeklyActivityRows) {
    let set = activeWeeksByUser.get(row.userId);
    if (!set) {
      set = new Set<string>();
      activeWeeksByUser.set(row.userId, set);
    }
    set.add(row.weekStart);
  }
  // Also count lastSeenAt / lastLoginAt week as active so signups without usage_events still reflect logins
  for (const u of allUsers) {
    const seen = u.lastSeenAt ?? u.lastLoginAt;
    if (seen) {
      const wk = formatIsoDay(getMondayUtc(new Date(seen)));
      let set = activeWeeksByUser.get(u.id);
      if (!set) {
        set = new Set<string>();
        activeWeeksByUser.set(u.id, set);
      }
      set.add(wk);
    }
  }

  // Group users into the last 8 signup weeks
  const cohortUsersByWeek = new Map<string, string[]>();
  const cohortMondays: Date[] = [];
  for (let i = 7; i >= 0; i -= 1) {
    const mon = new Date(currentMonday.getTime() - i * WEEK_MS);
    cohortMondays.push(mon);
    cohortUsersByWeek.set(formatIsoDay(mon), []);
  }

  for (const u of allUsers) {
    const signupMon = getMondayUtc(new Date(u.createdAt));
    const key = formatIsoDay(signupMon);
    const list = cohortUsersByWeek.get(key);
    if (list) list.push(u.id);
  }

  const cohorts: RetentionCohortRow[] = cohortMondays.map((mon) => {
    const weekKey = formatIsoDay(mon);
    const memberIds = cohortUsersByWeek.get(weekKey) ?? [];
    const size = memberIds.length;

    const weeks: RetentionCohortRow["weeks"] = [];
    for (let offset = 0; offset < 8; offset += 1) {
      const targetMonday = new Date(mon.getTime() + offset * WEEK_MS);
      if (targetMonday.getTime() > currentMonday.getTime()) {
        weeks.push(null);
        continue;
      }
      if (offset === 0) {
        weeks.push({
          weekOffset: 0,
          activeUsers: size,
          pct: size > 0 ? 100 : 0,
        });
        continue;
      }
      const targetKey = formatIsoDay(targetMonday);
      let activeCount = 0;
      for (const uid of memberIds) {
        if (activeWeeksByUser.get(uid)?.has(targetKey)) {
          activeCount += 1;
        }
      }
      weeks.push({
        weekOffset: offset,
        activeUsers: activeCount,
        pct: size > 0 ? (activeCount / size) * 100 : 0,
      });
    }

    return {
      weekStart: weekKey,
      label: formatWeekLabel(mon),
      cohortSize: size,
      weeks,
    };
  });

  // Average retention curve W0..W7 across non-empty cohorts
  const averageCurve: RetentionCurvePoint[] = [];
  for (let offset = 0; offset < 8; offset += 1) {
    let pctSum = 0;
    let sampled = 0;
    for (const row of cohorts) {
      const cell = row.weeks[offset];
      if (cell && row.cohortSize > 0) {
        pctSum += cell.pct;
        sampled += 1;
      }
    }
    averageCurve.push({
      week: `W${offset}`,
      avgRetentionPct:
        sampled > 0 ? Math.round((pctSum / sampled) * 10) / 10 : 0,
      cohortsSampled: sampled,
    });
  }

  // Power users leaderboard
  const powerUsers: PowerUserRow[] = usage30dRows
    .map((r) => {
      const u = userById.get(r.userId);
      if (!u) return null;
      const plan = getPlanDefinition(u.plan);
      const location =
        [u.lastCity, u.lastCountry].filter(Boolean).join(", ") || "—";
      return {
        id: u.id,
        username: u.username,
        email: u.email,
        planName: plan.name,
        location,
        spend30dUsd: Number(r.spendUsd) || 0,
        tokens30d: Number(r.tokens) || 0,
        turns30d: Number(r.turns) || 0,
        activeDays30d: Number(r.activeDays) || 0,
        creditBalanceCents: u.creditBalanceCents,
      };
    })
    .filter((row): row is PowerUserRow => row !== null)
    .slice(0, 12);

  // Churn risk watchlist: paid users inactive >= 7d OR balance < $1.00
  const churnRisk: ChurnRiskRow[] = [];
  for (const u of allUsers) {
    const plan = getPlanDefinition(u.plan);
    if (plan.id === "free") continue;
    const lastActive = new Date(u.lastSeenAt ?? u.lastLoginAt ?? u.createdAt);
    const daysSinceActive = Math.max(
      0,
      Math.floor(
        (now.getTime() - lastActive.getTime()) / (24 * 60 * 60 * 1000),
      ),
    );
    const lowBalance = u.creditBalanceCents < 100;
    const inactive = daysSinceActive >= 7;
    if (!lowBalance && !inactive) continue;

    const reasons: string[] = [];
    if (inactive) reasons.push(`Inactive ${daysSinceActive}d`);
    if (lowBalance) {
      reasons.push(`Low balance $${(u.creditBalanceCents / 100).toFixed(2)}`);
    }

    churnRisk.push({
      id: u.id,
      username: u.username,
      email: u.email,
      planName: plan.name,
      creditBalanceCents: u.creditBalanceCents,
      daysSinceActive,
      reason: reasons.join(" · "),
    });
  }
  churnRisk.sort((a, b) => b.daysSinceActive - a.daysSinceActive);

  return {
    generatedAt: now.toISOString(),
    cohorts: cohorts.toReversed(),
    averageCurve,
    powerUsers,
    churnRisk: churnRisk.slice(0, 15),
  };
}

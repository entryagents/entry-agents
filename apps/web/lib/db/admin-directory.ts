import { desc, ilike, inArray, or, sql } from "drizzle-orm";
import type { AvailableModel } from "@/lib/models";
import { db } from "./client";
import { accounts, sessions, usageEvents, users } from "./schema";

export interface AdminSignupRow {
  id: string;
  username: string;
  name: string | null;
  email: string | null;
  avatarUrl: string | null;
  isAdmin: boolean;
  createdAt: Date;
  lastSeenAt: Date | null;
  githubConnected: boolean;
  vercelConnected: boolean;
  plan: string;
  lastCountry: string | null;
  lastCity: string | null;
  lastDeviceType: string | null;
  lastOs: string | null;
  utmSource: string | null;
  totalRequests: number;
}

interface BaseUserRow {
  id: string;
  username: string;
  name: string | null;
  email: string | null;
  avatarUrl: string | null;
  isAdmin: boolean;
  createdAt: Date;
  lastLoginAt: Date;
}

async function attachConnectionFlags(
  baseRows: BaseUserRow[],
): Promise<Map<string, { github: boolean; vercel: boolean }>> {
  const flags = new Map<string, { github: boolean; vercel: boolean }>();
  if (baseRows.length === 0) return flags;

  const userIds = baseRows.map((row) => row.id);
  const accountRows = await db
    .select({ userId: accounts.userId, providerId: accounts.providerId })
    .from(accounts)
    .where(inArray(accounts.userId, userIds));

  for (const row of baseRows) {
    flags.set(row.id, { github: false, vercel: false });
  }
  for (const account of accountRows) {
    const entry = flags.get(account.userId);
    if (!entry) continue;
    if (account.providerId === "github") entry.github = true;
    if (account.providerId === "vercel") entry.vercel = true;
  }

  return flags;
}

/**
 * Most recently created accounts, for the admin Users tab. Cheap lookup
 * -- one page-size query plus a batched connections join.
 */
export async function getAdminRecentSignups(
  limit?: number,
): Promise<AdminSignupRow[]> {
  const query = db
    .select({
      id: users.id,
      username: users.username,
      name: users.name,
      email: users.email,
      avatarUrl: users.avatarUrl,
      isAdmin: users.isAdmin,
      createdAt: users.createdAt,
      lastLoginAt: users.lastLoginAt,
      lastSeenAt: users.lastSeenAt,
      plan: users.plan,
      lastCountry: users.lastCountry,
      lastCity: users.lastCity,
      lastDeviceType: users.lastDeviceType,
      lastOs: users.lastOs,
      utmSource: users.utmSource,
      totalRequests: users.totalRequests,
    })
    .from(users)
    .orderBy(desc(users.createdAt));

  const baseRows =
    typeof limit === "number" && limit > 0
      ? await query.limit(limit)
      : await query;

  const flags = await attachConnectionFlags(baseRows);

  return baseRows.map((row) => ({
    id: row.id,
    username: row.username,
    name: row.name,
    email: row.email,
    avatarUrl: row.avatarUrl,
    isAdmin: row.isAdmin,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    githubConnected: flags.get(row.id)?.github ?? false,
    vercelConnected: flags.get(row.id)?.vercel ?? false,
    plan: row.plan ?? "free",
    lastCountry: row.lastCountry,
    lastCity: row.lastCity,
    lastDeviceType: row.lastDeviceType,
    lastOs: row.lastOs,
    utmSource: row.utmSource,
    totalRequests: row.totalRequests,
  }));
}

export interface AdminUserLookupRow {
  id: string;
  username: string;
  name: string | null;
  email: string | null;
  avatarUrl: string | null;
  isAdmin: boolean;
  createdAt: Date;
  lastLoginAt: Date;
  githubConnected: boolean;
  vercelConnected: boolean;
  sessionCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  estimatedCostUsd: number;
  hasUnpricedUsage: boolean;
  /** Current subscription tier ("free" | "plus" | "entry" | "pro" | "max") --
   * surfaced here because the admin Users search results were the only
   * place in the admin UI that told support "who this user is" without
   * showing what plan they're actually on, forcing a click-through to
   * the per-user detail page just to answer "what tier is this person". */
  plan: string;
  creditBalanceCents: number;
  lastCountry: string | null;
  lastCity: string | null;
  lastDeviceType: string | null;
  lastOs: string | null;
}

/**
 * Free-text lookup (matches username/name/email) for the admin Users
 * tab's search box, enriched with connection flags, session count, and
 * an all-time estimated-spend summary. Used to answer "who is this user
 * and how much have they used" without touching a database console.
 */
export async function searchAdminUsers(
  query: string,
  modelCostCatalog: AvailableModel[],
  limit = 10,
): Promise<AdminUserLookupRow[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const pattern = `%${trimmed}%`;

  const baseRows = await db
    .select({
      id: users.id,
      username: users.username,
      name: users.name,
      email: users.email,
      avatarUrl: users.avatarUrl,
      isAdmin: users.isAdmin,
      createdAt: users.createdAt,
      lastLoginAt: users.lastLoginAt,
      plan: users.plan,
      creditBalanceCents: users.creditBalanceCents,
      lastCountry: users.lastCountry,
      lastCity: users.lastCity,
      lastDeviceType: users.lastDeviceType,
      lastOs: users.lastOs,
    })
    .from(users)
    .where(
      or(
        ilike(users.username, pattern),
        ilike(users.name, pattern),
        ilike(users.email, pattern),
      ),
    )
    .limit(limit);

  if (baseRows.length === 0) return [];

  const userIds = baseRows.map((row) => row.id);

  const [flags, sessionRows, usageRows] = await Promise.all([
    attachConnectionFlags(baseRows),
    db
      .select({
        userId: sessions.userId,
        count: sql<number>`count(*)::int`,
      })
      .from(sessions)
      .where(inArray(sessions.userId, userIds))
      .groupBy(sessions.userId),
    db
      .select({
        userId: usageEvents.userId,
        modelId: usageEvents.modelId,
        totalInputTokens: sql<number>`coalesce(sum(${usageEvents.inputTokens}), 0)::double precision`,
        totalCachedInputTokens: sql<number>`coalesce(sum(${usageEvents.cachedInputTokens}), 0)::double precision`,
        totalOutputTokens: sql<number>`coalesce(sum(${usageEvents.outputTokens}), 0)::double precision`,
        storedCostUsd: sql<number>`coalesce(sum(${usageEvents.costUsd}), 0)::double precision`,
        eventCount: sql<number>`count(*)::int`,
        pricedEventCount: sql<number>`count(${usageEvents.costUsd})::int`,
      })
      .from(usageEvents)
      .where(inArray(usageEvents.userId, userIds))
      .groupBy(usageEvents.userId, usageEvents.modelId),
  ]);

  const sessionCountByUser = new Map(
    sessionRows.map((row) => [row.userId, row.count]),
  );

  const usageByUser = new Map<
    string,
    {
      inputTokens: number;
      outputTokens: number;
      cost: number;
      unpriced: boolean;
    }
  >();
  for (const row of usageRows) {
    const estimatedCost =
      row.pricedEventCount === row.eventCount ? row.storedCostUsd : undefined;
    const existing = usageByUser.get(row.userId) ?? {
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
      unpriced: false,
    };
    existing.inputTokens += row.totalInputTokens;
    existing.outputTokens += row.totalOutputTokens;
    existing.cost += estimatedCost ?? 0;
    existing.unpriced = existing.unpriced || estimatedCost === undefined;
    usageByUser.set(row.userId, existing);
  }

  return baseRows.map((row) => {
    const usage = usageByUser.get(row.id);
    const connections = flags.get(row.id);
    return {
      id: row.id,
      username: row.username,
      name: row.name,
      email: row.email,
      avatarUrl: row.avatarUrl,
      isAdmin: row.isAdmin,
      createdAt: row.createdAt,
      lastLoginAt: row.lastLoginAt,
      githubConnected: connections?.github ?? false,
      vercelConnected: connections?.vercel ?? false,
      sessionCount: sessionCountByUser.get(row.id) ?? 0,
      totalInputTokens: usage?.inputTokens ?? 0,
      totalOutputTokens: usage?.outputTokens ?? 0,
      estimatedCostUsd: usage?.cost ?? 0,
      hasUnpricedUsage: usage?.unpriced ?? false,
      plan: row.plan ?? "free",
      creditBalanceCents: row.creditBalanceCents ?? 0,
      lastCountry: row.lastCountry ?? null,
      lastCity: row.lastCity ?? null,
      lastDeviceType: row.lastDeviceType ?? null,
      lastOs: row.lastOs ?? null,
    };
  });
}

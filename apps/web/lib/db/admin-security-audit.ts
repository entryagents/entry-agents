import "server-only";

import { desc, eq, gt, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { authSessions, users } from "@/lib/db/schema";

export interface SharedIpClusterRow {
  ipAddress: string;
  accountCount: number;
  country: string | null;
  usernames: string[];
  userIds: string[];
  lastSeenAt: string;
}

export interface MultiCountryUserRow {
  userId: string;
  username: string;
  email: string | null;
  countryCount: number;
  countries: string[];
  lastSeenAt: string;
}

export interface AdminRosterRow {
  id: string;
  username: string;
  email: string | null;
  lastIpAddress: string | null;
  lastCountry: string | null;
  lastCity: string | null;
  lastLoginAt: string | null;
}

export interface AdminSecurityAuditPayload {
  generatedAt: string;
  activeAuthSessions: number;
  uniqueActiveIps: number;
  sharedIpClusters: SharedIpClusterRow[];
  multiCountryUsers: MultiCountryUserRow[];
  adminAccounts: AdminRosterRow[];
}

export async function getAdminSecurityAudit(): Promise<AdminSecurityAuditPayload> {
  const now = new Date();

  const [sessionStatsRows, sharedIpRows, multiCountryRows, adminRows] =
    await Promise.all([
      db
        .select({
          activeSessions: sql<number>`count(*)::int`,
          uniqueIps: sql<number>`count(distinct ${authSessions.ipAddress})::int`,
        })
        .from(authSessions)
        .where(gt(authSessions.expiresAt, now))
        .catch(() => [{ activeSessions: 0, uniqueIps: 0 }]),

      db
        .execute<{
          ip_address: string;
          account_count: number;
          country: string | null;
          usernames: string[];
          user_ids: string[];
          last_seen_at: Date;
        }>(sql`
          SELECT
            s.ip_address,
            count(distinct s.user_id)::int AS account_count,
            max(s.country) AS country,
            array_agg(distinct u.username) AS usernames,
            array_agg(distinct u.id) AS user_ids,
            max(s.updated_at) AS last_seen_at
          FROM auth_sessions s
          INNER JOIN users u ON u.id = s.user_id
          WHERE s.ip_address IS NOT NULL AND s.ip_address <> ''
          GROUP BY s.ip_address
          HAVING count(distinct s.user_id) >= 2
          ORDER BY account_count DESC, last_seen_at DESC
          LIMIT 20
        `)
        .then((res) => Array.from(res))
        .catch(
          (): Array<{
            ip_address: string;
            account_count: number;
            country: string | null;
            usernames: string[];
            user_ids: string[];
            last_seen_at: Date;
          }> => [],
        ),

      db
        .execute<{
          user_id: string;
          username: string;
          email: string | null;
          country_count: number;
          countries: string[];
          last_seen_at: Date;
        }>(sql`
          SELECT
            u.id AS user_id,
            u.username,
            u.email,
            count(distinct s.country)::int AS country_count,
            array_agg(distinct s.country) AS countries,
            max(s.updated_at) AS last_seen_at
          FROM auth_sessions s
          INNER JOIN users u ON u.id = s.user_id
          WHERE s.country IS NOT NULL AND s.country <> ''
          GROUP BY u.id, u.username, u.email
          HAVING count(distinct s.country) >= 2
          ORDER BY country_count DESC, last_seen_at DESC
          LIMIT 15
        `)
        .then((res) => Array.from(res))
        .catch(
          (): Array<{
            user_id: string;
            username: string;
            email: string | null;
            country_count: number;
            countries: string[];
            last_seen_at: Date;
          }> => [],
        ),

      db
        .select({
          id: users.id,
          username: users.username,
          email: users.email,
          lastIpAddress: users.lastIpAddress,
          lastCountry: users.lastCountry,
          lastCity: users.lastCity,
          lastLoginAt: users.lastLoginAt,
        })
        .from(users)
        .where(eq(users.isAdmin, true))
        .orderBy(desc(users.lastLoginAt))
        .limit(20)
        .catch(() => []),
    ]);

  return {
    generatedAt: now.toISOString(),
    activeAuthSessions: Number(sessionStatsRows[0]?.activeSessions) || 0,
    uniqueActiveIps: Number(sessionStatsRows[0]?.uniqueIps) || 0,
    sharedIpClusters: sharedIpRows.map((r) => ({
      ipAddress: String(r.ip_address),
      accountCount: Number(r.account_count) || 0,
      country: r.country ?? null,
      usernames: Array.isArray(r.usernames) ? r.usernames : [],
      userIds: Array.isArray(r.user_ids) ? r.user_ids : [],
      lastSeenAt: new Date(r.last_seen_at).toISOString(),
    })),
    multiCountryUsers: multiCountryRows.map((r) => ({
      userId: String(r.user_id),
      username: String(r.username),
      email: r.email ?? null,
      countryCount: Number(r.country_count) || 0,
      countries: Array.isArray(r.countries) ? r.countries : [],
      lastSeenAt: new Date(r.last_seen_at).toISOString(),
    })),
    adminAccounts: adminRows.map((a) => ({
      id: a.id,
      username: a.username,
      email: a.email,
      lastIpAddress: a.lastIpAddress,
      lastCountry: a.lastCountry,
      lastCity: a.lastCity,
      lastLoginAt: a.lastLoginAt ? new Date(a.lastLoginAt).toISOString() : null,
    })),
  };
}

import "server-only";

import { and, desc, eq, gte, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { clientTelemetryEvents } from "@/lib/db/schema";

export interface DailyTrafficPoint {
  date: string;
  label: string;
  pageViews: number;
  uniqueVisitors: number;
  clientErrors: number;
}

export interface ProductCountRow {
  label: string;
  count: number;
}

export interface ClientErrorLogRow {
  id: string;
  userId: string | null;
  path: string;
  errorMessage: string;
  browser: string | null;
  os: string | null;
  country: string | null;
  viewport: string | null;
  createdAt: string;
}

export interface AdminProductAnalytics {
  generatedAt: string;
  pageViews30d: number;
  uniqueVisitors30d: number;
  clientErrors30d: number;
  darkThemePct: number;
  daily14d: DailyTrafficPoint[];
  topPages: ProductCountRow[];
  topUtmSources: ProductCountRow[];
  topUtmCampaigns: ProductCountRow[];
  topViewports: ProductCountRow[];
  themes: ProductCountRow[];
  networkTypes: ProductCountRow[];
  recentClientErrors: ClientErrorLogRow[];
}

export async function getAdminProductAnalytics(): Promise<AdminProductAnalytics> {
  const now = new Date();
  const cutoff30d = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const cutoff14d = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

  const [
    summaryRow,
    dailyRows,
    topPagesRows,
    utmSourceRows,
    utmCampaignRows,
    viewportRows,
    themeRows,
    networkRows,
    recentErrorsRows,
  ] = await Promise.all([
    db
      .select({
        pageViews: sql<number>`count(*) filter (where ${clientTelemetryEvents.eventType} = 'page_view')::int`,
        clientErrors: sql<number>`count(*) filter (where ${clientTelemetryEvents.eventType} = 'client_error')::int`,
        uniqueVisitors: sql<number>`count(distinct coalesce(${clientTelemetryEvents.userId}, ${clientTelemetryEvents.visitorHash})) filter (where ${clientTelemetryEvents.eventType} = 'page_view')::int`,
      })
      .from(clientTelemetryEvents)
      .where(gte(clientTelemetryEvents.createdAt, cutoff30d))
      .catch(() => [{ pageViews: 0, clientErrors: 0, uniqueVisitors: 0 }]),

    db
      .select({
        day: sql<string>`to_char(date_trunc('day', ${clientTelemetryEvents.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
        pageViews: sql<number>`count(*) filter (where ${clientTelemetryEvents.eventType} = 'page_view')::int`,
        uniqueVisitors: sql<number>`count(distinct coalesce(${clientTelemetryEvents.userId}, ${clientTelemetryEvents.visitorHash})) filter (where ${clientTelemetryEvents.eventType} = 'page_view')::int`,
        clientErrors: sql<number>`count(*) filter (where ${clientTelemetryEvents.eventType} = 'client_error')::int`,
      })
      .from(clientTelemetryEvents)
      .where(gte(clientTelemetryEvents.createdAt, cutoff14d))
      .groupBy(
        sql`to_char(date_trunc('day', ${clientTelemetryEvents.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
      )
      .catch(
        (): Array<{
          day: string;
          pageViews: number;
          uniqueVisitors: number;
          clientErrors: number;
        }> => [],
      ),

    db
      .select({
        label: clientTelemetryEvents.path,
        count: sql<number>`count(*)::int`,
      })
      .from(clientTelemetryEvents)
      .where(
        and(
          eq(clientTelemetryEvents.eventType, "page_view"),
          gte(clientTelemetryEvents.createdAt, cutoff30d),
        ),
      )
      .groupBy(clientTelemetryEvents.path)
      .orderBy(desc(sql`count(*)`))
      .limit(12)
      .catch((): Array<{ label: string; count: number }> => []),

    db
      .select({
        label: sql<string>`${clientTelemetryEvents.utmSource}`,
        count: sql<number>`count(*)::int`,
      })
      .from(clientTelemetryEvents)
      .where(
        and(
          eq(clientTelemetryEvents.eventType, "page_view"),
          gte(clientTelemetryEvents.createdAt, cutoff30d),
          sql`${clientTelemetryEvents.utmSource} IS NOT NULL`,
        ),
      )
      .groupBy(clientTelemetryEvents.utmSource)
      .orderBy(desc(sql`count(*)`))
      .limit(8)
      .catch((): Array<{ label: string; count: number }> => []),

    db
      .select({
        label: sql<string>`${clientTelemetryEvents.utmCampaign}`,
        count: sql<number>`count(*)::int`,
      })
      .from(clientTelemetryEvents)
      .where(
        and(
          eq(clientTelemetryEvents.eventType, "page_view"),
          gte(clientTelemetryEvents.createdAt, cutoff30d),
          sql`${clientTelemetryEvents.utmCampaign} IS NOT NULL`,
        ),
      )
      .groupBy(clientTelemetryEvents.utmCampaign)
      .orderBy(desc(sql`count(*)`))
      .limit(8)
      .catch((): Array<{ label: string; count: number }> => []),

    db
      .select({
        label: sql<string>`${clientTelemetryEvents.viewport}`,
        count: sql<number>`count(*)::int`,
      })
      .from(clientTelemetryEvents)
      .where(
        and(
          eq(clientTelemetryEvents.eventType, "page_view"),
          gte(clientTelemetryEvents.createdAt, cutoff30d),
          sql`${clientTelemetryEvents.viewport} IS NOT NULL`,
        ),
      )
      .groupBy(clientTelemetryEvents.viewport)
      .orderBy(desc(sql`count(*)`))
      .limit(8)
      .catch((): Array<{ label: string; count: number }> => []),

    db
      .select({
        label: sql<string>`${clientTelemetryEvents.theme}`,
        count: sql<number>`count(*)::int`,
      })
      .from(clientTelemetryEvents)
      .where(
        and(
          eq(clientTelemetryEvents.eventType, "page_view"),
          gte(clientTelemetryEvents.createdAt, cutoff30d),
          sql`${clientTelemetryEvents.theme} IS NOT NULL`,
        ),
      )
      .groupBy(clientTelemetryEvents.theme)
      .orderBy(desc(sql`count(*)`))
      .limit(4)
      .catch((): Array<{ label: string; count: number }> => []),

    db
      .select({
        label: sql<string>`${clientTelemetryEvents.networkType}`,
        count: sql<number>`count(*)::int`,
      })
      .from(clientTelemetryEvents)
      .where(
        and(
          eq(clientTelemetryEvents.eventType, "page_view"),
          gte(clientTelemetryEvents.createdAt, cutoff30d),
          sql`${clientTelemetryEvents.networkType} IS NOT NULL`,
        ),
      )
      .groupBy(clientTelemetryEvents.networkType)
      .orderBy(desc(sql`count(*)`))
      .limit(6)
      .catch((): Array<{ label: string; count: number }> => []),

    db
      .select({
        id: clientTelemetryEvents.id,
        userId: clientTelemetryEvents.userId,
        path: clientTelemetryEvents.path,
        errorMessage: clientTelemetryEvents.errorMessage,
        browser: clientTelemetryEvents.browser,
        os: clientTelemetryEvents.os,
        country: clientTelemetryEvents.country,
        viewport: clientTelemetryEvents.viewport,
        createdAt: clientTelemetryEvents.createdAt,
      })
      .from(clientTelemetryEvents)
      .where(eq(clientTelemetryEvents.eventType, "client_error"))
      .orderBy(desc(clientTelemetryEvents.createdAt))
      .limit(25)
      .catch(
        (): Array<{
          id: string;
          userId: string | null;
          path: string;
          errorMessage: string | null;
          browser: string | null;
          os: string | null;
          country: string | null;
          viewport: string | null;
          createdAt: Date;
        }> => [],
      ),
  ]);

  const dailyMap = new Map(
    dailyRows.map((r) => [
      r.day,
      {
        pageViews: Number(r.pageViews) || 0,
        uniqueVisitors: Number(r.uniqueVisitors) || 0,
        clientErrors: Number(r.clientErrors) || 0,
      },
    ]),
  );

  const daily14d: DailyTrafficPoint[] = [];
  for (let i = 13; i >= 0; i -= 1) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
    const iso = d.toISOString().slice(0, 10);
    const v = dailyMap.get(iso);
    daily14d.push({
      date: iso,
      label: iso.slice(5),
      pageViews: v?.pageViews ?? 0,
      uniqueVisitors: v?.uniqueVisitors ?? 0,
      clientErrors: v?.clientErrors ?? 0,
    });
  }

  const darkCount = themeRows.find((r) => r.label === "dark")?.count ?? 0;
  const totalThemeCount = themeRows.reduce(
    (s, r) => s + (Number(r.count) || 0),
    0,
  );
  const darkThemePct =
    totalThemeCount > 0 ? Math.round((darkCount / totalThemeCount) * 100) : 0;

  return {
    generatedAt: now.toISOString(),
    pageViews30d: Number(summaryRow[0]?.pageViews) || 0,
    uniqueVisitors30d: Number(summaryRow[0]?.uniqueVisitors) || 0,
    clientErrors30d: Number(summaryRow[0]?.clientErrors) || 0,
    darkThemePct,
    daily14d,
    topPages: topPagesRows.map((r) => ({
      label: r.label,
      count: Number(r.count) || 0,
    })),
    topUtmSources: utmSourceRows.map((r) => ({
      label: r.label,
      count: Number(r.count) || 0,
    })),
    topUtmCampaigns: utmCampaignRows.map((r) => ({
      label: r.label,
      count: Number(r.count) || 0,
    })),
    topViewports: viewportRows.map((r) => ({
      label: r.label,
      count: Number(r.count) || 0,
    })),
    themes: themeRows.map((r) => ({
      label: r.label,
      count: Number(r.count) || 0,
    })),
    networkTypes: networkRows.map((r) => ({
      label: r.label,
      count: Number(r.count) || 0,
    })),
    recentClientErrors: recentErrorsRows.map((r) => ({
      id: r.id,
      userId: r.userId,
      path: r.path,
      errorMessage: r.errorMessage ?? "Unknown browser error",
      browser: r.browser,
      os: r.os,
      country: r.country,
      viewport: r.viewport,
      createdAt: new Date(r.createdAt).toISOString(),
    })),
  };
}

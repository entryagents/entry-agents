import "server-only";

import { and, desc, eq, gte, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { clientTelemetryEvents, users } from "@/lib/db/schema";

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

export interface LiveOnlineVisitorRow {
  key: string;
  userId: string | null;
  userName: string | null;
  userEmail: string | null;
  plan: string | null;
  path: string;
  country: string | null;
  city: string | null;
  deviceType: string | null;
  browser: string | null;
  lastSeenAt: string;
}

export interface WebVitalsSummary {
  samples: number;
  p75TtfbMs: number | null;
  p75FcpMs: number | null;
  p75LcpMs: number | null;
  p75Cls: number | null;
  p75InpMs: number | null;
  avgDwellSec: number | null;
}

export interface RouteWebVitalsRow {
  path: string;
  samples: number;
  p75LcpMs: number | null;
  p75TtfbMs: number | null;
  p75Cls: number | null;
}

export interface HardwareTelemetrySummary {
  samples: number;
  avgCpuCores: number | null;
  avgMemoryGb: number | null;
  retinaPct: number;
  reducedMotionPct: number;
  topTimezones: ProductCountRow[];
}

export interface AdminProductAnalytics {
  generatedAt: string;
  pageViews30d: number;
  uniqueVisitors30d: number;
  clientErrors30d: number;
  darkThemePct: number;
  onlineNowCount: number;
  onlineAuthedCount: number;
  onlineSessions: LiveOnlineVisitorRow[];
  webVitals: WebVitalsSummary;
  routeVitals: RouteWebVitalsRow[];
  hardware: HardwareTelemetrySummary;
  daily14d: DailyTrafficPoint[];
  topPages: ProductCountRow[];
  topUtmSources: ProductCountRow[];
  topUtmCampaigns: ProductCountRow[];
  topViewports: ProductCountRow[];
  themes: ProductCountRow[];
  networkTypes: ProductCountRow[];
  recentClientErrors: ClientErrorLogRow[];
}

export async function getAdminProductAnalytics(
  window: import("./admin-telemetry").AdminTelemetryWindow = "30d",
): Promise<AdminProductAnalytics> {
  const { getAdminTelemetryWindowMs } = await import("./admin-telemetry");
  const now = new Date();
  const cutoff30d = new Date(now.getTime() - getAdminTelemetryWindowMs(window));
  const cutoff14d = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
  const cutoff5m = new Date(now.getTime() - 5 * 60 * 1000);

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
    onlineRows,
    vitalsSummaryRows,
    routeVitalsRows,
    hardwareSummaryRows,
    timezoneRows,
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

    // Live active visitors & users in the last 5 minutes
    db
      .select({
        userId: clientTelemetryEvents.userId,
        visitorHash: clientTelemetryEvents.visitorHash,
        path: clientTelemetryEvents.path,
        country: clientTelemetryEvents.country,
        city: clientTelemetryEvents.city,
        deviceType: clientTelemetryEvents.deviceType,
        browser: clientTelemetryEvents.browser,
        createdAt: clientTelemetryEvents.createdAt,
        userName: users.name,
        userEmail: users.email,
        plan: users.plan,
      })
      .from(clientTelemetryEvents)
      .leftJoin(users, eq(clientTelemetryEvents.userId, users.id))
      .where(gte(clientTelemetryEvents.createdAt, cutoff5m))
      .orderBy(desc(clientTelemetryEvents.createdAt))
      .limit(120)
      .catch(
        (): Array<{
          userId: string | null;
          visitorHash: string | null;
          path: string;
          country: string | null;
          city: string | null;
          deviceType: string | null;
          browser: string | null;
          createdAt: Date;
          userName: string | null;
          userEmail: string | null;
          plan: string | null;
        }> => [],
      ),

    // Core Web Vitals P75 (30d)
    db
      .execute<{
        samples: number;
        p75_ttfb: number | null;
        p75_fcp: number | null;
        p75_lcp: number | null;
        p75_cls: number | null;
        p75_inp: number | null;
        avg_dwell_ms: number | null;
      }>(sql`
        SELECT
          count(*)::int AS samples,
          percentile_cont(0.75) WITHIN GROUP (ORDER BY ttfb_ms) FILTER (WHERE ttfb_ms IS NOT NULL) AS p75_ttfb,
          percentile_cont(0.75) WITHIN GROUP (ORDER BY fcp_ms) FILTER (WHERE fcp_ms IS NOT NULL) AS p75_fcp,
          percentile_cont(0.75) WITHIN GROUP (ORDER BY lcp_ms) FILTER (WHERE lcp_ms IS NOT NULL) AS p75_lcp,
          percentile_cont(0.75) WITHIN GROUP (ORDER BY cls) FILTER (WHERE cls IS NOT NULL) AS p75_cls,
          percentile_cont(0.75) WITHIN GROUP (ORDER BY inp_ms) FILTER (WHERE inp_ms IS NOT NULL) AS p75_inp,
          avg(time_on_page_ms) FILTER (WHERE time_on_page_ms IS NOT NULL AND time_on_page_ms > 500) AS avg_dwell_ms
        FROM client_telemetry_events
        WHERE event_type = 'web_vitals'
          AND created_at >= ${cutoff30d.toISOString()}::timestamptz
      `)
      .then((res) => Array.from(res))
      .catch(
        (): Array<{
          samples: number;
          p75_ttfb: number | null;
          p75_fcp: number | null;
          p75_lcp: number | null;
          p75_cls: number | null;
          p75_inp: number | null;
          avg_dwell_ms: number | null;
        }> => [],
      ),

    // Per-Route Web Vitals P75 (30d)
    db
      .execute<{
        path: string;
        samples: number;
        p75_lcp: number | null;
        p75_ttfb: number | null;
        p75_cls: number | null;
      }>(sql`
        SELECT
          path,
          count(*)::int AS samples,
          percentile_cont(0.75) WITHIN GROUP (ORDER BY lcp_ms) FILTER (WHERE lcp_ms IS NOT NULL) AS p75_lcp,
          percentile_cont(0.75) WITHIN GROUP (ORDER BY ttfb_ms) FILTER (WHERE ttfb_ms IS NOT NULL) AS p75_ttfb,
          percentile_cont(0.75) WITHIN GROUP (ORDER BY cls) FILTER (WHERE cls IS NOT NULL) AS p75_cls
        FROM client_telemetry_events
        WHERE event_type = 'web_vitals'
          AND created_at >= ${cutoff30d.toISOString()}::timestamptz
        GROUP BY path
        ORDER BY samples DESC
        LIMIT 8
      `)
      .then((res) => Array.from(res))
      .catch(
        (): Array<{
          path: string;
          samples: number;
          p75_lcp: number | null;
          p75_ttfb: number | null;
          p75_cls: number | null;
        }> => [],
      ),

    // Hardware & accessibility capabilities (30d)
    db
      .execute<{
        samples: number;
        avg_cores: number | null;
        avg_mem: number | null;
        retina_count: number;
        reduced_motion_count: number;
      }>(sql`
        SELECT
          count(*) FILTER (WHERE cpu_cores IS NOT NULL OR pixel_ratio IS NOT NULL)::int AS samples,
          avg(cpu_cores) FILTER (WHERE cpu_cores IS NOT NULL) AS avg_cores,
          avg(memory_gb) FILTER (WHERE memory_gb IS NOT NULL) AS avg_mem,
          count(*) FILTER (WHERE pixel_ratio >= 2)::int AS retina_count,
          count(*) FILTER (WHERE reduced_motion = true)::int AS reduced_motion_count
        FROM client_telemetry_events
        WHERE created_at >= ${cutoff30d.toISOString()}::timestamptz
      `)
      .then((res) => Array.from(res))
      .catch(
        (): Array<{
          samples: number;
          avg_cores: number | null;
          avg_mem: number | null;
          retina_count: number;
          reduced_motion_count: number;
        }> => [],
      ),

    // Top client IANA timezones (30d)
    db
      .select({
        label: sql<string>`${clientTelemetryEvents.clientTimezone}`,
        count: sql<number>`count(*)::int`,
      })
      .from(clientTelemetryEvents)
      .where(
        and(
          gte(clientTelemetryEvents.createdAt, cutoff30d),
          sql`${clientTelemetryEvents.clientTimezone} IS NOT NULL`,
        ),
      )
      .groupBy(clientTelemetryEvents.clientTimezone)
      .orderBy(desc(sql`count(*)`))
      .limit(8)
      .catch((): Array<{ label: string; count: number }> => []),
  ]);

  // Deduplicate online visitors (last 5m) by userId or visitorHash, preserving latest event
  const onlineMap = new Map<string, LiveOnlineVisitorRow>();
  for (const r of onlineRows) {
    const key = r.userId ? `u:${r.userId}` : `v:${r.visitorHash ?? r.path}`;
    if (!onlineMap.has(key)) {
      onlineMap.set(key, {
        key,
        userId: r.userId,
        userName: r.userName,
        userEmail: r.userEmail,
        plan: r.plan,
        path: r.path,
        country: r.country,
        city: r.city,
        deviceType: r.deviceType,
        browser: r.browser,
        lastSeenAt: new Date(r.createdAt).toISOString(),
      });
    }
  }
  const onlineSessions = Array.from(onlineMap.values()).slice(0, 20);
  const onlineNowCount = onlineMap.size;
  const onlineAuthedCount = Array.from(onlineMap.values()).filter(
    (s) => s.userId !== null,
  ).length;

  const vitalsRow = vitalsSummaryRows[0];
  const webVitals: WebVitalsSummary = {
    samples: Number(vitalsRow?.samples) || 0,
    p75TtfbMs:
      vitalsRow?.p75_ttfb != null
        ? Math.round(Number(vitalsRow.p75_ttfb))
        : null,
    p75FcpMs:
      vitalsRow?.p75_fcp != null ? Math.round(Number(vitalsRow.p75_fcp)) : null,
    p75LcpMs:
      vitalsRow?.p75_lcp != null ? Math.round(Number(vitalsRow.p75_lcp)) : null,
    p75Cls:
      vitalsRow?.p75_cls != null
        ? Math.round(Number(vitalsRow.p75_cls) * 1000) / 1000
        : null,
    p75InpMs:
      vitalsRow?.p75_inp != null ? Math.round(Number(vitalsRow.p75_inp)) : null,
    avgDwellSec:
      vitalsRow?.avg_dwell_ms != null
        ? Math.round(Number(vitalsRow.avg_dwell_ms) / 1000)
        : null,
  };

  const routeVitals: RouteWebVitalsRow[] = routeVitalsRows.map((r) => ({
    path: String(r.path),
    samples: Number(r.samples) || 0,
    p75LcpMs: r.p75_lcp != null ? Math.round(Number(r.p75_lcp)) : null,
    p75TtfbMs: r.p75_ttfb != null ? Math.round(Number(r.p75_ttfb)) : null,
    p75Cls:
      r.p75_cls != null ? Math.round(Number(r.p75_cls) * 1000) / 1000 : null,
  }));

  const hwRow = hardwareSummaryRows[0];
  const hwSamples = Number(hwRow?.samples) || 0;
  const hardware: HardwareTelemetrySummary = {
    samples: hwSamples,
    avgCpuCores:
      hwRow?.avg_cores != null
        ? Math.round(Number(hwRow.avg_cores) * 10) / 10
        : null,
    avgMemoryGb:
      hwRow?.avg_mem != null
        ? Math.round(Number(hwRow.avg_mem) * 10) / 10
        : null,
    retinaPct:
      hwSamples > 0
        ? Math.round(((Number(hwRow?.retina_count) || 0) / hwSamples) * 100)
        : 0,
    reducedMotionPct:
      hwSamples > 0
        ? Math.round(
            ((Number(hwRow?.reduced_motion_count) || 0) / hwSamples) * 100,
          )
        : 0,
    topTimezones: timezoneRows.map((r) => ({
      label: r.label,
      count: Number(r.count) || 0,
    })),
  };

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
    onlineNowCount,
    onlineAuthedCount,
    onlineSessions,
    webVitals,
    routeVitals,
    hardware,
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

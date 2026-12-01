import { gte, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { authSessions, users } from "@/lib/db/schema";
import { isUserAdmin } from "@/lib/db/users";
import { getServerSession } from "@/lib/session/get-server-session";

export interface AudienceCountRow {
  key: string;
  label: string;
  count: number;
}

export interface AudienceGrowthDay {
  date: string;
  signups: number;
  activeUsers: number;
}

export interface AdminAudienceAnalytics {
  totalUsers: number;
  dau: number;
  wau: number;
  mau: number;
  countriesTracked: number;
  mobileSharePct: number;
  countries: AudienceCountRow[];
  cities: AudienceCountRow[];
  timezones: AudienceCountRow[];
  devices: AudienceCountRow[];
  browsers: AudienceCountRow[];
  operatingSystems: AudienceCountRow[];
  plans: AudienceCountRow[];
  locales: AudienceCountRow[];
  referrers: AudienceCountRow[];
  asns: AudienceCountRow[];
  growth30d: AudienceGrowthDay[];
}

const regionDisplay =
  typeof Intl !== "undefined" && "DisplayNames" in Intl
    ? new Intl.DisplayNames(["en"], { type: "region" })
    : null;

function countryName(code: string): string {
  const upper = code.trim().toUpperCase();
  if (!upper) return "Unknown";
  try {
    return regionDisplay?.of(upper) ?? upper;
  } catch {
    return upper;
  }
}

function normalizePlanLabel(plan: string): string {
  if (plan === "free") return "Free";
  if (plan === "plus") return "Plus";
  return "Builder";
}

function parseUaFallback(ua: string | null): {
  device: string;
  browser: string;
  os: string;
} {
  const s = (ua ?? "").toLowerCase();
  if (!s) return { device: "Unknown", browser: "Unknown", os: "Unknown" };
  const device = /ipad|tablet/.test(s)
    ? "Tablet"
    : /iphone|android.*mobile|mobile/.test(s)
      ? "Mobile"
      : "Desktop";
  const browser = s.includes("edg/")
    ? "Edge"
    : s.includes("firefox/")
      ? "Firefox"
      : s.includes("opr/") || s.includes("opera")
        ? "Opera"
        : s.includes("chrome/") && !s.includes("chromium")
          ? "Chrome"
          : s.includes("safari/") && !s.includes("chrome/")
            ? "Safari"
            : "Other";
  const os =
    s.includes("iphone") || s.includes("ipad")
      ? "iOS"
      : s.includes("android")
        ? "Android"
        : s.includes("mac os") || s.includes("macintosh")
          ? "macOS"
          : s.includes("windows")
            ? "Windows"
            : s.includes("linux")
              ? "Linux"
              : "Unknown";
  return { device, browser, os };
}

function toSortedRows(
  counts: Map<string, number>,
  labelFn: (k: string) => string = (k) => k,
  limit = 12,
): AudienceCountRow[] {
  return [...counts.entries()]
    .filter(([, c]) => c > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([key, count]) => ({ key, label: labelFn(key), count }));
}

export async function GET() {
  const session = await getServerSession();
  const isAdmin = session?.user?.id
    ? await isUserAdmin(session.user.id).catch(() => false)
    : false;
  if (!isAdmin) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  const cutoff24h = new Date(now - dayMs);
  const cutoff7d = new Date(now - 7 * dayMs);
  const cutoff30d = new Date(now - 30 * dayMs);

  const [userRows, recentSessionRows] = await Promise.all([
    db
      .select({
        id: users.id,
        plan: users.plan,
        createdAt: users.createdAt,
        lastLoginAt: users.lastLoginAt,
        lastSeenAt: users.lastSeenAt,
        lastCountry: users.lastCountry,
        lastCity: users.lastCity,
        lastTimezone: users.lastTimezone,
        lastDeviceType: users.lastDeviceType,
        lastBrowser: users.lastBrowser,
        lastOs: users.lastOs,
        lastUserAgent: users.lastUserAgent,
        lastLocale: users.lastLocale,
        firstReferrer: users.firstReferrer,
        lastAsn: users.lastAsn,
      })
      .from(users),
    db
      .select({
        userId: authSessions.userId,
        createdAt: authSessions.createdAt,
        userAgent: authSessions.userAgent,
        country: authSessions.country,
        city: authSessions.city,
        deviceType: authSessions.deviceType,
        browser: authSessions.browser,
        os: authSessions.os,
      })
      .from(authSessions)
      .where(gte(authSessions.createdAt, cutoff30d)),
  ]);

  // Latest auth session fallback per user (covers users before geo columns populated)
  const latestUaByUser = new Map<string, string>();
  const activeUsersByDay = new Map<string, Set<string>>();
  for (const s of recentSessionRows) {
    if (s.userAgent && !latestUaByUser.has(s.userId)) {
      latestUaByUser.set(s.userId, s.userAgent);
    }
    const dayKey = s.createdAt.toISOString().slice(0, 10);
    let set = activeUsersByDay.get(dayKey);
    if (!set) {
      set = new Set<string>();
      activeUsersByDay.set(dayKey, set);
    }
    set.add(s.userId);
  }

  const countries = new Map<string, number>();
  const cities = new Map<string, number>();
  const timezones = new Map<string, number>();
  const devices = new Map<string, number>();
  const browsers = new Map<string, number>();
  const oses = new Map<string, number>();
  const plans = new Map<string, number>();
  const locales = new Map<string, number>();
  const referrers = new Map<string, number>();
  const asns = new Map<string, number>();
  const signupsByDay = new Map<string, number>();

  let dau = 0;
  let wau = 0;
  let mau = 0;

  for (const u of userRows) {
    const activeAt = u.lastSeenAt ?? u.lastLoginAt;
    if (activeAt >= cutoff24h) dau++;
    if (activeAt >= cutoff7d) wau++;
    if (activeAt >= cutoff30d) {
      mau++;
      const dayKey = activeAt.toISOString().slice(0, 10);
      let set = activeUsersByDay.get(dayKey);
      if (!set) {
        set = new Set<string>();
        activeUsersByDay.set(dayKey, set);
      }
      set.add(u.id);
    }

    if (u.createdAt >= cutoff30d) {
      const dayKey = u.createdAt.toISOString().slice(0, 10);
      signupsByDay.set(dayKey, (signupsByDay.get(dayKey) ?? 0) + 1);
    }

    const planLabel = normalizePlanLabel(u.plan);
    plans.set(planLabel, (plans.get(planLabel) ?? 0) + 1);

    if (u.lastCountry) {
      countries.set(u.lastCountry, (countries.get(u.lastCountry) ?? 0) + 1);
    }
    if (u.lastCity) {
      const cityKey = u.lastCountry
        ? `${u.lastCity}, ${u.lastCountry}`
        : u.lastCity;
      cities.set(cityKey, (cities.get(cityKey) ?? 0) + 1);
    }
    if (u.lastTimezone) {
      timezones.set(u.lastTimezone, (timezones.get(u.lastTimezone) ?? 0) + 1);
    }
    if (u.lastLocale) {
      locales.set(u.lastLocale, (locales.get(u.lastLocale) ?? 0) + 1);
    }
    if (u.firstReferrer) {
      referrers.set(u.firstReferrer, (referrers.get(u.firstReferrer) ?? 0) + 1);
    }
    if (u.lastAsn) {
      asns.set(u.lastAsn, (asns.get(u.lastAsn) ?? 0) + 1);
    }

    const fallback = parseUaFallback(
      u.lastUserAgent ?? latestUaByUser.get(u.id) ?? null,
    );
    const dev = u.lastDeviceType ?? fallback.device;
    const br = u.lastBrowser ?? fallback.browser;
    const os = u.lastOs ?? fallback.os;

    if (dev && dev !== "Unknown") {
      devices.set(dev, (devices.get(dev) ?? 0) + 1);
    }
    if (br && br !== "Unknown") {
      browsers.set(br, (browsers.get(br) ?? 0) + 1);
    }
    if (os && os !== "Unknown") {
      oses.set(os, (oses.get(os) ?? 0) + 1);
    }
  }

  const totalDevices = [...devices.values()].reduce((a, b) => a + b, 0);
  const mobileCount =
    (devices.get("Mobile") ?? 0) + (devices.get("Tablet") ?? 0);
  const mobileSharePct =
    totalDevices > 0 ? Math.round((mobileCount / totalDevices) * 1000) / 10 : 0;

  const growth30d: AudienceGrowthDay[] = [];
  for (let i = 29; i >= 0; i--) {
    const dayKey = new Date(now - i * dayMs).toISOString().slice(0, 10);
    growth30d.push({
      date: dayKey,
      signups: signupsByDay.get(dayKey) ?? 0,
      activeUsers: activeUsersByDay.get(dayKey)?.size ?? 0,
    });
  }

  // Ensure sql import stays tree-shaken cleanly
  void sql;

  const payload: AdminAudienceAnalytics = {
    totalUsers: userRows.length,
    dau,
    wau,
    mau,
    countriesTracked: countries.size,
    mobileSharePct,
    countries: toSortedRows(
      countries,
      (code) => `${countryName(code)} (${code})`,
      10,
    ),
    cities: toSortedRows(cities, (c) => c, 8),
    timezones: toSortedRows(timezones, (t) => t, 8),
    devices: toSortedRows(devices, (d) => d, 5),
    browsers: toSortedRows(browsers, (b) => b, 6),
    operatingSystems: toSortedRows(oses, (o) => o, 6),
    plans: toSortedRows(plans, (p) => p, 5),
    locales: toSortedRows(locales, (l) => l, 8),
    referrers: toSortedRows(referrers, (r) => r, 8),
    asns: toSortedRows(asns, (a) => a, 8),
    growth30d,
  };

  return Response.json(payload, {
    headers: { "Cache-Control": "private, no-store" },
  });
}

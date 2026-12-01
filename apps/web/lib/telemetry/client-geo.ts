import "server-only";

import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { authSessions, users } from "@/lib/db/schema";

export interface ClientGeoSnapshot {
  country: string | null;
  region: string | null;
  city: string | null;
  timezone: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  deviceType: "Desktop" | "Mobile" | "Tablet";
  browser: string;
  os: string;
  locale: string | null;
  latitude: string | null;
  longitude: string | null;
  asn: string | null;
  externalReferrer: string | null;
}

function decodeHeaderValue(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    return decodeURIComponent(trimmed).slice(0, 120);
  } catch {
    return trimmed.slice(0, 120);
  }
}

function parsePrimaryLocale(acceptLanguage: string | null): string | null {
  if (!acceptLanguage) return null;
  const first = acceptLanguage.split(",")[0]?.split(";")[0]?.trim();
  if (!first || first === "*") return null;
  return first.slice(0, 32);
}

function parseExternalReferrerHost(
  referer: string | null,
  currentHost: string | null,
): string | null {
  if (!referer) return null;
  try {
    const parsed = new URL(referer);
    const refHost = parsed.hostname.toLowerCase();
    const selfHost = (currentHost ?? "").split(":")[0]?.toLowerCase() ?? "";
    if (
      !refHost ||
      refHost === selfHost ||
      refHost.endsWith(".vercel.app") ||
      refHost === "localhost" ||
      refHost === "127.0.0.1"
    ) {
      return null;
    }
    return refHost.slice(0, 120);
  } catch {
    return null;
  }
}

export function extractClientGeo(reqHeaders: Headers): ClientGeoSnapshot {
  const countryRaw =
    reqHeaders.get("x-vercel-ip-country") ||
    reqHeaders.get("cf-ipcountry") ||
    null;
  const country = countryRaw
    ? countryRaw.trim().toUpperCase().slice(0, 8)
    : null;
  const region = decodeHeaderValue(
    reqHeaders.get("x-vercel-ip-country-region"),
  );
  const city = decodeHeaderValue(reqHeaders.get("x-vercel-ip-city"));
  const timezone = decodeHeaderValue(reqHeaders.get("x-vercel-ip-timezone"));
  const latitude = decodeHeaderValue(reqHeaders.get("x-vercel-ip-latitude"));
  const longitude = decodeHeaderValue(reqHeaders.get("x-vercel-ip-longitude"));
  const asnRaw = reqHeaders.get("x-vercel-ip-as-number")?.trim() ?? null;
  const asn = asnRaw ? `AS${asnRaw.replace(/^AS/i, "")}`.slice(0, 32) : null;
  const locale = parsePrimaryLocale(reqHeaders.get("accept-language"));
  const externalReferrer = parseExternalReferrerHost(
    reqHeaders.get("referer"),
    reqHeaders.get("host"),
  );

  const forwardedFor = reqHeaders.get("x-forwarded-for");
  const ipAddress =
    (forwardedFor ? forwardedFor.split(",")[0]?.trim() : null) ||
    reqHeaders.get("x-real-ip")?.trim() ||
    null;

  const userAgent = reqHeaders.get("user-agent")?.slice(0, 512) ?? null;
  const lower = (userAgent ?? "").toLowerCase();

  const deviceType: "Desktop" | "Mobile" | "Tablet" = /ipad|tablet/.test(lower)
    ? "Tablet"
    : /iphone|android.*mobile|mobile/.test(lower)
      ? "Mobile"
      : "Desktop";

  const browser = lower.includes("edg/")
    ? "Edge"
    : lower.includes("firefox/")
      ? "Firefox"
      : lower.includes("opr/") || lower.includes("opera")
        ? "Opera"
        : lower.includes("chrome/") && !lower.includes("chromium")
          ? "Chrome"
          : lower.includes("safari/") && !lower.includes("chrome/")
            ? "Safari"
            : userAgent
              ? "Other"
              : "Unknown";

  const os =
    lower.includes("iphone") || lower.includes("ipad")
      ? "iOS"
      : lower.includes("android")
        ? "Android"
        : lower.includes("mac os") || lower.includes("macintosh")
          ? "macOS"
          : lower.includes("windows")
            ? "Windows"
            : lower.includes("linux")
              ? "Linux"
              : "Unknown";

  return {
    country,
    region,
    city,
    timezone,
    ipAddress: ipAddress ? ipAddress.slice(0, 64) : null,
    userAgent,
    deviceType,
    browser,
    os,
    locale,
    latitude,
    longitude,
    asn,
    externalReferrer,
  };
}

// Per-user throttle so we write at most once every 2 minutes per serverless instance.
const THROTTLE_MS = 2 * 60 * 1000;
const lastRecordedByUser = new Map<string, number>();

/**
 * Fire-and-forget capture of the authenticated user's country, city, region,
 * timezone, IP, device, browser, OS, locale, coordinates, ASN, and referrer.
 * Never throws or blocks rendering.
 */
export function recordUserClientTelemetry(
  userId: string,
  authSessionId: string | undefined,
  reqHeaders: Headers,
): void {
  const now = Date.now();
  const prev = lastRecordedByUser.get(userId);
  if (prev && now - prev < THROTTLE_MS) {
    return;
  }
  lastRecordedByUser.set(userId, now);

  // Prevent unbounded growth in long-lived instances
  if (lastRecordedByUser.size > 2000) {
    lastRecordedByUser.clear();
    lastRecordedByUser.set(userId, now);
  }

  const geo = extractClientGeo(reqHeaders);

  void db
    .update(users)
    .set({
      lastCountry: geo.country ?? sql`${users.lastCountry}`,
      lastRegion: geo.region ?? sql`${users.lastRegion}`,
      lastCity: geo.city ?? sql`${users.lastCity}`,
      lastTimezone: geo.timezone ?? sql`${users.lastTimezone}`,
      lastIpAddress: geo.ipAddress ?? sql`${users.lastIpAddress}`,
      lastUserAgent: geo.userAgent ?? sql`${users.lastUserAgent}`,
      lastDeviceType: geo.deviceType,
      lastBrowser: geo.browser,
      lastOs: geo.os,
      lastLocale: geo.locale ?? sql`${users.lastLocale}`,
      lastLatitude: geo.latitude ?? sql`${users.lastLatitude}`,
      lastLongitude: geo.longitude ?? sql`${users.lastLongitude}`,
      lastAsn: geo.asn ?? sql`${users.lastAsn}`,
      lastSeenAt: new Date(now),
      signupCountry: sql`coalesce(${users.signupCountry}, ${geo.country})`,
      signupIp: sql`coalesce(${users.signupIp}, ${geo.ipAddress})`,
      firstReferrer: sql`coalesce(${users.firstReferrer}, ${geo.externalReferrer})`,
      totalRequests: sql`${users.totalRequests} + 1`,
    })
    .where(eq(users.id, userId))
    .catch(() => {});

  if (authSessionId) {
    void db
      .update(authSessions)
      .set({
        country: geo.country ?? sql`${authSessions.country}`,
        city: geo.city ?? sql`${authSessions.city}`,
        deviceType: geo.deviceType,
        browser: geo.browser,
        os: geo.os,
        ipAddress: geo.ipAddress ?? sql`${authSessions.ipAddress}`,
      })
      .where(eq(authSessions.id, authSessionId))
      .catch(() => {});
  }
}

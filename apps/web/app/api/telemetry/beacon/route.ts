import { createHash, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db/client";
import { clientTelemetryEvents, users } from "@/lib/db/schema";
import { getServerSession } from "@/lib/session/get-server-session";
import { extractClientGeo } from "@/lib/telemetry/client-geo";

const beaconSchema = z.object({
  eventType: z.enum(["page_view", "client_error", "web_vitals", "presence"]),
  path: z.string().min(1).max(240),
  referrer: z.string().max(240).optional(),
  utmSource: z.string().max(80).optional(),
  utmMedium: z.string().max(80).optional(),
  utmCampaign: z.string().max(120).optional(),
  viewport: z.string().max(32).optional(),
  screen: z.string().max(32).optional(),
  theme: z.enum(["dark", "light"]).optional(),
  networkType: z.string().max(24).optional(),
  errorMessage: z.string().max(500).optional(),
  ttfbMs: z.number().int().min(0).max(60_000).optional(),
  fcpMs: z.number().int().min(0).max(60_000).optional(),
  lcpMs: z.number().int().min(0).max(60_000).optional(),
  cls: z.number().min(0).max(10).optional(),
  inpMs: z.number().int().min(0).max(60_000).optional(),
  timeOnPageMs: z.number().int().min(0).max(3_600_000).optional(),
  cpuCores: z.number().int().min(1).max(256).optional(),
  memoryGb: z.number().min(0.25).max(512).optional(),
  pixelRatio: z.number().min(0.5).max(8).optional(),
  clientTimezone: z.string().max(64).optional(),
  reducedMotion: z.boolean().optional(),
});

function normalizeRoutePath(rawPath: string): string {
  const clean = rawPath.split("?")[0]?.split("#")[0]?.trim() || "/";
  return clean
    .replaceAll(/\/sessions\/[^/]+\/chats\/[^/]+/g, "/sessions/[id]/chats/[id]")
    .replaceAll(/\/sessions\/[^/]+/g, "/sessions/[id]")
    .replaceAll(/\/chats\/[^/]+/g, "/chats/[id]")
    .replaceAll(/\/share\/[^/]+/g, "/share/[id]")
    .replaceAll(
      /\/settings\/admin\/users\/[^/]+/g,
      "/settings/admin/users/[id]",
    )
    .replaceAll(/\/[0-9a-f]{8}-[0-9a-f-]{27}/gi, "/[id]")
    .slice(0, 160);
}

function normalizeReferrerHost(
  rawRef: string | undefined,
  host: string | null,
): string | null {
  if (!rawRef) return null;
  try {
    const parsed = new URL(rawRef);
    const refHost = parsed.hostname.toLowerCase();
    const selfHost = (host ?? "").split(":")[0]?.toLowerCase() ?? "";
    if (!refHost || refHost === selfHost || refHost === "localhost") {
      return null;
    }
    return refHost.slice(0, 120);
  } catch {
    return null;
  }
}

export async function POST(req: Request) {
  try {
    const raw = await req.json().catch(() => null);
    const parsed = beaconSchema.safeParse(raw);
    if (!parsed.success) {
      return new Response(null, { status: 204 });
    }

    const data = parsed.data;
    const geo = extractClientGeo(req.headers);
    const session = await getServerSession().catch(() => null);
    const userId = session?.user?.id ?? null;

    if (data.eventType === "presence") {
      if (userId) {
        await db
          .update(users)
          .set({ lastSeenAt: new Date() })
          .where(eq(users.id, userId))
          .catch(() => {});
      }
      return new Response(null, { status: 204 });
    }

    const daySalt = new Date().toISOString().slice(0, 10);
    const visitorHash = createHash("sha256")
      .update(
        `${daySalt}:${geo.ipAddress ?? "unknown"}:${geo.userAgent ?? "unknown"}`,
      )
      .digest("hex")
      .slice(0, 16);

    const path = normalizeRoutePath(data.path);
    const referrer = normalizeReferrerHost(
      data.referrer,
      req.headers.get("host"),
    );

    const writes: Array<Promise<unknown>> = [
      db
        .insert(clientTelemetryEvents)
        .values({
          id: randomUUID(),
          userId,
          visitorHash,
          eventType: data.eventType,
          path,
          referrer,
          utmSource: data.utmSource?.trim() || null,
          utmMedium: data.utmMedium?.trim() || null,
          utmCampaign: data.utmCampaign?.trim() || null,
          country: geo.country,
          city: geo.city,
          deviceType: geo.deviceType,
          browser: geo.browser,
          os: geo.os,
          viewport: data.viewport?.trim() || null,
          theme: data.theme ?? null,
          networkType: data.networkType?.trim() || null,
          errorMessage: data.errorMessage?.trim() || null,
          ttfbMs: data.ttfbMs ?? null,
          fcpMs: data.fcpMs ?? null,
          lcpMs: data.lcpMs ?? null,
          cls: data.cls ?? null,
          inpMs: data.inpMs ?? null,
          timeOnPageMs: data.timeOnPageMs ?? null,
          cpuCores: data.cpuCores ?? null,
          memoryGb: data.memoryGb ?? null,
          pixelRatio: data.pixelRatio ?? null,
          clientTimezone: data.clientTimezone?.trim() || null,
          reducedMotion: data.reducedMotion ?? null,
        })
        .catch(() => {}),
    ];

    if (userId) {
      writes.push(
        db
          .update(users)
          .set({
            lastViewport: data.viewport?.trim() || sql`${users.lastViewport}`,
            lastScreen: data.screen?.trim() || sql`${users.lastScreen}`,
            lastTheme: data.theme ?? sql`${users.lastTheme}`,
            lastNetworkType:
              data.networkType?.trim() || sql`${users.lastNetworkType}`,
            lastTimezone:
              data.clientTimezone?.trim() || sql`${users.lastTimezone}`,
            lastCpuCores: data.cpuCores ?? sql`${users.lastCpuCores}`,
            lastMemoryGb: data.memoryGb ?? sql`${users.lastMemoryGb}`,
            lastPixelRatio: data.pixelRatio ?? sql`${users.lastPixelRatio}`,
            utmSource: sql`coalesce(${users.utmSource}, ${data.utmSource?.trim() || null})`,
            utmMedium: sql`coalesce(${users.utmMedium}, ${data.utmMedium?.trim() || null})`,
            utmCampaign: sql`coalesce(${users.utmCampaign}, ${data.utmCampaign?.trim() || null})`,
          })
          .where(eq(users.id, userId))
          .catch(() => {}),
      );
    }

    await Promise.all(writes);
  } catch {
    // Telemetry must never surface errors to visitors
  }

  return new Response(null, { status: 204 });
}

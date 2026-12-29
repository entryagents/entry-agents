import type { NextRequest } from "next/server";
import { isUserAdmin } from "@/lib/db/users";
import { getSessionFromReq } from "@/lib/session/server";
import { getMetricsSnapshotFromDb } from "@/lib/gateway/metrics-db";
import { parseStagedImageModels } from "@/lib/media/staged-image-catalog";

/**
 * Server-side proxy for the entry-gateway's OIDC-verified metrics surface.
 *
 * The gateway verifies /metrics and /v1/debug/routes with a Vercel OIDC
 * token bound to this dashboard project (or a static METRICS_BEARER_KEY
 * fallback for self-hosted deployments). An OIDC token only exists in the
 * Vercel runtime (injected into x-vercel-oidc-token header).
 *
 * When the upstream metrics surface is unreachable, non-200 (e.g. 401 without
 * OIDC token), or undergoing deployment, only historical aggregate metrics
 * may fall back to shared Postgres tables. This cannot attest to gateway
 * health, live activity, current catalog or routing; those paths fail closed.
 */

const ALLOWED_PATHS = new Set([
  "/metrics",
  "/health",
  "/v1/debug/routes",
  "/v1/models",
  "/staged-image-models",
]);

const METRICS_AUTH_HEADER_NAME = "Authorization";
// A dashboard observation must not outlive its refresh cycle just because a
// provider is unavailable. The same abort signal covers headers and body.
const GATEWAY_OBSERVATION_TIMEOUT_MS = 3500;

export async function GET(req: NextRequest) {
  const session = await getSessionFromReq(req);
  if (!session?.user?.id) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const admin = await isUserAdmin(session.user.id);
  if (!admin) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const path = req.nextUrl.searchParams.get("path") ?? "/metrics";
  if (!ALLOWED_PATHS.has(path)) {
    return Response.json({ error: "Unknown metrics path" }, { status: 400 });
  }

  const rawBaseUrl = process.env.GATEWAY_BASE_URL || "";
  // Strip trailing slashes and /v1 suffix since paths already start with /health, /metrics, or /v1/*
  const baseUrl = rawBaseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");

  // Priority: Vercel runtime OIDC token from request header, then
  // environment VERCEL_OIDC_TOKEN, then static metrics key.
  const token =
    req.headers.get("x-vercel-oidc-token") ||
    process.env.VERCEL_OIDC_TOKEN ||
    process.env.GATEWAY_METRICS_BEARER_KEY;

  const headers: Record<string, string> = {};
  // For inference routes (/v1/models), use the inference GATEWAY_API_KEY.
  // For admin metrics (/metrics, /v1/debug/routes), use the OIDC or metrics token.
  if (path === "/v1/models" && process.env.GATEWAY_API_KEY) {
    headers[METRICS_AUTH_HEADER_NAME] = `Bearer ${process.env.GATEWAY_API_KEY}`;
  } else if (token) {
    headers[METRICS_AUTH_HEADER_NAME] = `Bearer ${token}`;
  }

  const stagedImages = path === "/staged-image-models";
  // This local admin projection is not a gateway inference route.
  const upstreamPath = stagedImages ? "/v1/debug/routes" : path;
  const daily = stagedImages ? null : req.nextUrl.searchParams.get("daily");
  const suffix = daily ? `?daily=${encodeURIComponent(daily)}` : "";

  // 1. Try upstream fetch first if baseUrl is available
  if (baseUrl) {
    try {
      const upstream = await fetch(`${baseUrl}${upstreamPath}${suffix}`, {
        headers,
        cache: "no-store",
        signal: AbortSignal.timeout(GATEWAY_OBSERVATION_TIMEOUT_MS),
      });

      if (upstream.ok) {
        if (stagedImages) {
          const models = parseStagedImageModels(await upstream.json());
          if (models === null) throw new Error("Invalid staged catalog");
          return Response.json(
            { models },
            { headers: { "Cache-Control": "no-store" } },
          );
        }
        const body = await upstream.text();
        return new Response(body, {
          status: upstream.status,
          headers: {
            "Content-Type":
              upstream.headers.get("content-type") ?? "application/json",
            "Cache-Control": "no-store",
          },
        });
      }
      void upstream.body?.cancel().catch(() => {});
    } catch {
      // Upstream is unreachable; only historical metrics may fall back.
    }
  }

  // 2. Historical metrics only; no synthetic live state.
  if (path === "/metrics") {
    const snapshot = await getMetricsSnapshotFromDb();
    if (snapshot) {
      return Response.json(snapshot, {
        headers: { "Cache-Control": "no-store" },
      });
    }
  }

  return Response.json(
    { error: "Gateway is unreachable" },
    { status: 502, headers: { "Cache-Control": "no-store" } },
  );
}

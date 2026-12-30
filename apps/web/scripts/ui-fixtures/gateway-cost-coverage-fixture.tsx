import React from "react";
import { createRoot } from "react-dom/client";
import { GatewayDashboard } from "@/components/gateway-dashboard";

const query = new URLSearchParams(location.search);
const kind = query.get("state") ?? "legacy";
document.documentElement.classList.toggle(
  "dark",
  query.get("theme") === "dark",
);
const coverage =
  kind === "complete"
    ? { completeEstimate: 123, partialLowerBound: 0, unknown: 0 }
    : kind === "mixed"
      ? { completeEstimate: 20, partialLowerBound: 10, unknown: 93 }
      : kind === "unknown"
        ? { completeEstimate: 0, partialLowerBound: 0, unknown: 123 }
        : kind === "invalid"
          ? { completeEstimate: 123, partialLowerBound: 1, unknown: 0 }
          : undefined;
const requests = kind === "empty" ? 0 : 123;
const bucket = {
  requests,
  requests2xx: requests,
  requests4xx: 0,
  requests5xx: 0,
  upstreamErrors: 0,
  fallbacks: 0,
  tokens: {
    input: 1000,
    output: 100,
    cacheRead: 900,
    cacheWrite: 0,
    total: 2000,
  },
  estimatedSpend: kind === "mixed" || kind === "legacy" ? 0.123 : 0,
  ...(coverage ? { costCoverage: coverage } : {}),
  latency: { p50: 100, p95: 200, p99: 300, min: 50, max: 400, count: requests },
  ttft: { p50: 30, p95: 50, p99: 80, min: 10, max: 100, count: requests },
  statusBreakdown: { "200": requests },
};
const daily = [{ ...bucket, day: "2026-12-29", scope: "global", name: "_" }];
if (kind === "mixed")
  daily.push(
    {
      ...bucket,
      day: "2026-12-28",
      scope: "global",
      name: "_",
      estimatedSpend: 0,
      costCoverage: { completeEstimate: 0, partialLowerBound: 0, unknown: 123 },
    },
    {
      ...bucket,
      day: "2026-12-27",
      scope: "global",
      name: "_",
      estimatedSpend: 0.5,
      costCoverage: { completeEstimate: 123, partialLowerBound: 0, unknown: 0 },
    },
  );
const calls: string[] = [];
Object.assign(window, { fixtureCalls: calls });
window.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      location.origin,
    );
    if (
      url.origin !== location.origin ||
      url.pathname !== "/api/settings/gateway-metrics" ||
      (init?.method ?? "GET") !== "GET"
    )
      throw new Error("Fixture blocks unexpected request");
    const path = url.searchParams.get("path");
    calls.push(path ?? "");
    if (path === "/metrics")
      return Response.json({
        uptime: 1000,
        activeRequests: 0,
        activeStreams: 0,
        global: bucket,
        byProvider: { fixture: bucket },
        byModel: { "fixture/model": bucket },
        providers: ["fixture"],
        modelCount: 1,
        providerCount: 1,
        circuitBreakers: {},
        daily,
      });
    if (path === "/health")
      return Response.json({
        ok: true,
        status: "ok",
        uptime: 1000,
        routes: 1,
        routedModels: ["fixture/model"],
        providers: ["fixture"],
        circuitBreakers: {},
        activeRequests: 0,
        activeStreams: 0,
      });
    if (path === "/v1/models")
      return Response.json({
        data: [
          {
            id: "fixture/model",
            owned_by: "fixture",
            protocols: ["openai-chat"],
          },
        ],
      });
    if (path === "/v1/debug/routes") return Response.json({ routes: [] });
    if (path === "/staged-image-models") return Response.json({ models: [] });
    throw new Error("Unknown Gateway fixture path");
  },
  { preconnect: () => {} },
);
createRoot(document.querySelector("#root")!).render(
  <main className="mx-auto min-w-0 max-w-7xl px-3 py-4 sm:px-6">
    <GatewayDashboard />
  </main>,
);

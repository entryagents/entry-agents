import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { NextRequest } from "next/server";

let actor: string | null = "fixture-admin";
let admin = true;
let upstream: "error" | "throw" | "ok" = "error";
let rows: unknown[] = [];
let dailyRows: unknown[] = [];
let calls: string[] = [];
let queries: string[] = [];
let databaseOptions: unknown;
const originalFetch = globalThis.fetch;
const envKeys = [
  "GATEWAY_BASE_URL",
  "POSTGRES_URL",
  "GATEWAY_API_KEY",
  "GATEWAY_METRICS_BEARER_KEY",
  "VERCEL_OIDC_TOKEN",
];
const savedEnv = Object.fromEntries(
  envKeys.map((key) => [key, process.env[key]]),
);

mock.module("@/lib/session/server", () => ({
  getSessionFromReq: async () => (actor ? { user: { id: actor } } : null),
}));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => admin }));
mock.module("postgres", () => ({
  default: (_url: string, options: unknown) => {
    databaseOptions = options;
    const query = async (parts: TemplateStringsArray) => {
      const sql = parts.join("");
      queries.push(sql);
      if (sql.includes("SET LOCAL statement_timeout")) return [];
      if (sql.includes("gw_metrics_buckets")) return rows;
      if (sql.includes("gw_metrics_daily")) return dailyRows;
      if (sql.includes("gw_circuit_breakers")) return [];
      throw new Error("Unexpected fixture query");
    };
    return Object.assign(query, {
      begin: async (callback: (tx: typeof query) => Promise<unknown>) =>
        callback(query),
    });
  },
}));
const { GET } = await import("./route");

const request = (path: string) =>
  new NextRequest(
    `https://fixture.invalid/api/settings/gateway-metrics?path=${encodeURIComponent(path)}`,
  );
const health = {
  ok: true,
  status: "healthy",
  activeRequests: 0,
  activeStreams: 0,
};
const knownZero = {
  scope: "global",
  name: "_",
  requests: 0,
  requests_2xx: 0,
  requests_4xx: 0,
  requests_5xx: 0,
  upstream_errors: 0,
  fallbacks: 0,
  tokens_input: 0,
  tokens_output: 0,
  tokens_cache_read: 0,
  tokens_cache_write: 0,
  tokens_reasoning: 0,
  estimated_spend: 0,
  status_breakdown: {},
};

beforeEach(() => {
  actor = "fixture-admin";
  admin = true;
  upstream = "error";
  rows = [];
  dailyRows = [];
  calls = [];
  queries = [];
  process.env.GATEWAY_BASE_URL = "https://gateway.fixture.invalid";
  process.env.POSTGRES_URL = "postgres://fixture.invalid/never-connect";
  process.env.GATEWAY_API_KEY = "fixture-only";
  process.env.GATEWAY_METRICS_BEARER_KEY = "fixture-only";
  delete process.env.VERCEL_OIDC_TOKEN;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname !== "gateway.fixture.invalid")
        throw new Error("Unexpected upstream");
      calls.push(url.pathname);
      if (upstream === "throw") throw new Error("Fixture unavailable");
      if (upstream === "error")
        return Response.json({ error: "Unavailable" }, { status: 503 });
      return Response.json(url.pathname === "/health" ? health : { data: [] });
    },
    { preconnect: () => {} },
  );
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

test.each(["/health", "/v1/models", "/v1/debug/routes"])(
  "unavailable %s never synthesizes live states",
  async (path) => {
    const response = await GET(request(path));
    const body = await response.json();
    expect({ path, status: response.status, body }).toEqual({
      path,
      status: 502,
      body: { error: "Gateway is unreachable" },
    });
    expect(calls).toEqual([path]);
    expect(queries).toEqual([]);
  },
);
test("a thrown transport error also fails closed, preserving successful zero live responses", async () => {
  upstream = "throw";
  expect((await GET(request("/health"))).status).toBe(502);
  upstream = "ok";
  const response = await GET(request("/health"));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(health);
  expect(await (await GET(request("/v1/models"))).json()).toEqual({ data: [] });
});
test("a slow gateway cannot keep the health request waiting for an unbounded upstream response", async () => {
  let aborted = false;
  globalThis.fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const timeout = setTimeout(() => resolve(Response.json(health)), 3950);
        init?.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            clearTimeout(timeout);
            reject(new Error("fixture aborted"));
          },
          { once: true },
        );
      }),
    { preconnect: () => {} },
  );
  const response = await GET(request("/health"));
  expect(response.status).toBe(502);
  expect(aborted).toBe(true);
  expect(queries).toEqual([]);
}, 6500);
test("database fallback must contain authoritative global aggregate, not fabricate zero", async () => {
  const response = await GET(request("/metrics"));
  expect(response.status).toBe(502);
  expect(queries).toHaveLength(3);
  expect(queries[0]).toBe("SET LOCAL statement_timeout = '3000ms'");
  expect(databaseOptions).toMatchObject({
    connect_timeout: 3,
  });
});
test("database aggregate retains confirmed zero but cannot claim live active requests or uptime", async () => {
  rows = [knownZero];
  const response = await GET(request("/metrics"));
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.global.requests).toBe(0);
  expect(body.global.estimatedSpend).toBe(0);
  expect(body.metricsSource).toBe("database-snapshot");
  expect(body.activeRequests).toBeUndefined();
  expect(body.activeStreams).toBeUndefined();
  expect(body.uptime).toBeUndefined();
  expect(body.circuitBreakers).toBeUndefined();
});
test("historical coverage uses the same existing two reads and tolerates legacy or partial schemas", async () => {
  const global = {
    ...knownZero,
    requests: "10",
    estimated_spend: 0.125,
    cost_priced_requests: "5",
    cost_partial_requests: "2",
  };
  rows = [
    global,
    {
      ...knownZero,
      scope: "provider",
      name: "legacy",
      requests: 3,
      estimated_spend: 0.125,
    },
    {
      ...knownZero,
      scope: "model",
      name: "partial-schema",
      requests: 3,
      cost_priced_requests: "1",
    },
  ];
  dailyRows = [
    { ...global, day: "2026-12-29" },
    { ...knownZero, day: "2026-12-28", requests: 3, estimated_spend: 0 },
  ];
  const body = await (await GET(request("/metrics"))).json();
  expect(body.global.costCoverage).toEqual({
    completeEstimate: 5,
    partialLowerBound: 2,
    unknown: 3,
  });
  expect(body.global.estimatedSpend).toBe(0.125);
  expect(body.byProvider.legacy.costCoverage).toBeUndefined();
  expect(body.byProvider.legacy.estimatedSpend).toBe(0.125);
  expect(body.byModel["partial-schema"].costCoverage).toBeUndefined();
  expect(body.daily[0].costCoverage).toEqual(body.global.costCoverage);
  expect(body.daily[1].costCoverage).toBeUndefined();
  expect(queries).toEqual([
    "SET LOCAL statement_timeout = '3000ms'",
    "SELECT * FROM gw_metrics_buckets",
    "SELECT * FROM gw_metrics_daily ORDER BY day DESC LIMIT 50",
  ]);
});

test("auth and route allowlist remain enforced before querying any source", async () => {
  actor = null;
  expect((await GET(request("/health"))).status).toBe(401);
  actor = "fixture-user";
  admin = false;
  expect((await GET(request("/health"))).status).toBe(403);
  admin = true;
  expect((await GET(request("/not-allowed"))).status).toBe(400);
  expect(calls).toEqual([]);
  expect(queries).toEqual([]);
});

test("staged image catalog is admin-only, sanitized and never an operational model catalog", async () => {
  const fixture = {
    routes: [
      {
        id: "gpt-image-fixture",
        protocol: "openai-images",
        source: "configured",
        enabled: false,
        provider: "fixture-provider",
        upstreamBaseURL: "https://private.invalid",
        upstreamApiKeyEnv: "PRIVATE_ENV",
        cost: { image: 0.025 },
        image_sizes: ["1536x1024"],
        image_default_size: "1536x1024",
        image_default_quality: "low",
        image_quote_version: "a".repeat(64),
        image_tariffs: [
          {
            size: "1536x1024",
            quality: "low",
            retail_cost_usd: 0.025,
            provider_max_cost_usd: 0.024,
          },
        ],
      },
      {
        id: "text-only",
        protocol: "openai-chat",
        source: "configured",
        enabled: true,
      },
      {
        id: "invalid-price",
        protocol: "openai-images",
        source: "configured",
        enabled: false,
        cost: { image: -1 },
      },
    ],
  };
  let header = "";
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(new URL(String(input)).pathname);
      header = new Headers(init?.headers).get("authorization") ?? "";
      return Response.json(fixture);
    },
    { preconnect: () => {} },
  );
  actor = null;
  expect((await GET(request("/staged-image-models"))).status).toBe(401);
  actor = "fixture-user";
  admin = false;
  expect((await GET(request("/staged-image-models"))).status).toBe(403);
  expect(calls).toEqual([]);
  admin = true;
  const result = await GET(request("/staged-image-models"));
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(calls).toEqual(["/v1/debug/routes"]);
  expect(header).toBe("Bearer fixture-only");
  expect(await result.json()).toEqual({
    models: [
      {
        id: "gpt-image-fixture",
        name: "gpt-image-fixture",
        provider: "Gateway",
        costMicros: 25000,
        sizes: ["1536x1024"],
        defaultSize: "1536x1024",
        quality: "low",
        quoteVersion: "a".repeat(64),
        tariffs: [{ size: "1536x1024", quality: "low", costMicros: 25000 }],
      },
    ],
  });
});

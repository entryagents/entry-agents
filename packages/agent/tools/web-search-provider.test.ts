import { describe, expect, test } from "bun:test";
import { webSearchTool } from "./web-search";
import { createSecretRedactor } from "../lib/secret-redactor";
import {
  executeWebSearch,
  MAX_SEARCH_RESPONSE_BYTES,
  planWebSearch,
  readWebSearchConfig,
} from "./web-search-provider";

const keys = { PARALLEL_API_KEY: "fake-parallel", EXA_API_KEY: "fake-exa" };
const costs = { parallel: 1_000, "exa-lite": 4_000, "exa-auto": 7_000 };
const policies = [
  undefined,
  "parallel",
  "dynamic",
  "exa-lite",
  "exa-auto",
  "invalid",
];
const budgets = [
  undefined,
  "0",
  "999",
  "1000",
  "4000",
  "5000",
  "7000",
  "8000",
  "100000",
  "-1",
  "bad",
];
const queries = [
  "Nigeria weather today",
  "React API documentation",
  "Compare storage benchmarks",
  "Nigeria independence date",
];
const creds = [
  keys,
  { PARALLEL_API_KEY: keys.PARALLEL_API_KEY },
  { EXA_API_KEY: keys.EXA_API_KEY },
  {},
];

function config(policy = "dynamic", budget = "8000") {
  return readWebSearchConfig({
    ...keys,
    WEB_SEARCH_POLICY: policy,
    WEB_SEARCH_MAX_COST_MICRO_USD: budget,
  });
}

function mockFetcher(responses: Array<Response | Error>) {
  const calls: Array<{
    url: string;
    body: Record<string, unknown>;
    key: string | null;
    signal: AbortSignal | null | undefined;
    redirect: RequestInit["redirect"];
  }> = [];
  const fetcher = async (url: string, options: RequestInit) => {
    calls.push({
      url: String(url),
      body: JSON.parse(String(options?.body)),
      key: new Headers(options?.headers).get("x-api-key"),
      signal: options?.signal,
      redirect: options?.redirect,
    });
    const item = responses.shift();
    if (!item || item instanceof Error)
      throw item ?? new Error("Unexpected call");
    return item;
  };
  return { calls, fetcher };
}

const exaResult = {
  url: "https://example.com/exa",
  title: "Exa result",
  publishedDate: "2026-01-02",
  highlights: ["excerpt"],
};
const parallelResult = {
  url: "https://example.com/parallel",
  title: "Parallel result",
  publish_date: "2026-02-03",
  excerpts: ["excerpt"],
};
const json = (data: unknown) => new Response(JSON.stringify(data));

describe("web search routing", () => {
  test.each([
    ["React API docs", "dynamic", "8000", ["exa-lite", "parallel"]],
    ["compare coding benchmarks", "dynamic", "8000", ["exa-auto", "parallel"]],
    ["compare coding benchmarks", "dynamic", "5000", ["exa-lite", "parallel"]],
    ["latest React documentation", "dynamic", "8000", ["parallel", "exa-lite"]],
    ["ordinary question", "dynamic", "4000", ["parallel"]],
    ["ordinary question", "exa-auto", "7000", ["exa-auto"]],
    ["ordinary question", "exa-lite", "5000", ["exa-lite", "parallel"]],
    ["ordinary question", "dynamic", "1000", ["parallel"]],
    ["ordinary question", "parallel", "8000", ["parallel"]],
  ] as const)("%s policy=%s budget=%s", (query, policy, budget, expected) => {
    expect(planWebSearch({ queries: [query] }, config(policy, budget))).toEqual(
      [...expected],
    );
  });

  test("1,056 combinations enforce provider availability, one fallback, distinct provider and spend limits", () => {
    let checked = 0;
    for (const policy of policies) {
      for (const budget of budgets) {
        for (const query of queries) {
          for (const credentials of creds) {
            const cfg = readWebSearchConfig({
              ...credentials,
              WEB_SEARCH_POLICY: policy,
              WEB_SEARCH_MAX_COST_MICRO_USD: budget,
            });
            const routes = planWebSearch({ queries: [query] }, cfg);
            expect(routes.length).toBeLessThanOrEqual(2);
            expect(
              new Set(
                routes.map((r) => (r === "parallel" ? "parallel" : "exa")),
              ).size,
            ).toBe(routes.length);
            expect(
              routes.reduce((sum, r) => sum + costs[r], 0),
            ).toBeLessThanOrEqual(cfg.maxCostMicroUsd);
            for (const route of routes) {
              expect(
                route === "parallel" ? cfg.parallelKey : cfg.exaKey,
              ).toBeTruthy();
              if (route !== "parallel")
                expect(["dynamic", "exa-auto", "exa-lite"]).toContain(
                  policy ?? "",
                );
            }
            checked++;
          }
        }
      }
    }
    expect(checked).toBe(1056);
  });

  test("legacy default never spends Exa credits, even when key exists", () => {
    const cfg = readWebSearchConfig(keys);
    expect(cfg.exaKey).toBeUndefined();
    expect(cfg.maxCostMicroUsd).toBe(1_000);
    expect(planWebSearch({ queries: ["API docs"] }, cfg)).toEqual(["parallel"]);
  });
});

describe("mocked provider contracts", () => {
  test("legacy request body remains exact and response shape unchanged", async () => {
    const { fetcher, calls } = mockFetcher([
      json({ results: [parallelResult] }),
    ]);
    const result = await executeWebSearch(
      { queries: ["test", "second"] },
      readWebSearchConfig(keys),
      undefined,
      fetcher,
    );
    expect(result).toEqual({ success: true, results: [parallelResult] });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: "https://api.parallel.ai/v1/search",
      key: keys.PARALLEL_API_KEY,
      redirect: "error",
      body: {
        search_queries: ["test", "second"],
        objective: null,
        mode: "fast",
        max_chars_total: 4000,
      },
    });
  });

  test.each(["exa-lite", "exa-auto"])(
    "Exa %s only requests 8 included highlights, never deep or summary",
    async (policy) => {
      const { fetcher, calls } = mockFetcher([
        json({ results: [exaResult], costDollars: { total: 0.004 } }),
      ]);
      const result = await executeWebSearch(
        { queries: ["API docs", "second"], objective: "Read primary sources" },
        config(policy),
        undefined,
        fetcher,
      );
      expect(result).toEqual({
        success: true,
        results: [
          {
            url: exaResult.url,
            title: exaResult.title,
            publish_date: exaResult.publishedDate,
            excerpts: exaResult.highlights,
          },
        ],
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        url: "https://api.exa.ai/search",
        key: keys.EXA_API_KEY,
        redirect: "error",
        body: {
          query: "API docs; second",
          objective: "Read primary sources",
          type: policy === "exa-lite" ? "lite" : "auto",
          numResults: 8,
          contents: { highlights: true },
        },
      });
    },
  );

  test.each([402, 408, 429, 500, 503])(
    "HTTP %d invokes alternate once, sharing deadline",
    async (status) => {
      const { fetcher, calls } = mockFetcher([
        new Response("fake-secret-from-provider", { status }),
        json({ results: [parallelResult] }),
      ]);
      const result = await executeWebSearch(
        { queries: ["API docs"] },
        config(),
        undefined,
        fetcher,
      );
      expect(result.success).toBe(true);
      expect(calls.map((c) => c.url)).toEqual([
        "https://api.exa.ai/search",
        "https://api.parallel.ai/v1/search",
      ]);
      expect(calls[0]?.signal).toBe(calls[1]?.signal);
    },
  );

  test.each([400, 401, 403, 404])(
    "HTTP %d is not retried or leaked",
    async (status) => {
      const { fetcher, calls } = mockFetcher([
        new Response("fake-secret-from-provider", { status }),
      ]);
      const result = await executeWebSearch(
        { queries: ["API docs"] },
        config(),
        undefined,
        fetcher,
      );
      expect(result).toEqual({
        success: false,
        error: `Search failed (HTTP ${status}).`,
      });
      expect(calls).toHaveLength(1);
    },
  );

  test.each([
    json({ results: [] }),
    json({ error: "fake-secret" }),
    new Error("fake-secret"),
  ])("empty/malformed/transport failure tries alternate", async (first) => {
    const { fetcher, calls } = mockFetcher([
      first,
      json({ results: [exaResult] }),
    ]);
    expect(
      (
        await executeWebSearch(
          { queries: ["general lookup"] },
          config(),
          undefined,
          fetcher,
        )
      ).success,
    ).toBe(true);
    expect(calls).toHaveLength(2);
  });

  test("budget forbids retry on paid ambiguous failure, and raw errors are hidden", async () => {
    const { fetcher, calls } = mockFetcher([new Error("fake-secret")]);
    expect(
      await executeWebSearch(
        { queries: ["API docs"] },
        config("dynamic", "4000"),
        undefined,
        fetcher,
      ),
    ).toEqual({ success: false, error: "Search request failed." });
    expect(calls).toHaveLength(1);
  });

  test("caller cancellation before start and between requests prevents paid fallback", async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    const mock = mockFetcher([]);
    expect(
      await executeWebSearch(
        { queries: ["API docs"] },
        config(),
        cancelled.signal,
        mock.fetcher,
      ),
    ).toEqual({ success: false, error: "Search was cancelled." });
    expect(mock.calls).toHaveLength(0);
    const during = new AbortController();
    let calls = 0;
    const fetcher = async () => {
      calls++;
      during.abort();
      return new Response("error", { status: 503 });
    };
    expect(
      await executeWebSearch(
        { queries: ["API docs"] },
        config(),
        during.signal,
        fetcher,
      ),
    ).toEqual({ success: false, error: "Search was cancelled." });
    expect(calls).toBe(1);
  });

  test("bounded excerpts, deduplication and invalid result filtering", async () => {
    const results = [
      null,
      { url: "file:///etc/passwd" },
      { url: "https://user:password@example.com" },
      { ...exaResult, highlights: ["x".repeat(2_000), 123, "y".repeat(2_000)] },
      exaResult,
      ...Array.from({ length: 30 }, (_, i) => ({
        ...exaResult,
        url: `https://example.com/${i}`,
        highlights: ["z".repeat(2_000)],
      })),
    ];
    const { fetcher } = mockFetcher([json({ results })]);
    const value = await executeWebSearch(
      { queries: ["API docs"] },
      config(),
      undefined,
      fetcher,
    );
    expect(value.success).toBe(true);
    if (!value.success) return;
    expect(value.results).toHaveLength(8);
    const snippets = value.results.flatMap((r) => r.excerpts);
    expect(snippets.every((s) => s.length <= 500)).toBe(true);
    expect(snippets.reduce((sum, s) => sum + s.length, 0)).toBeLessThanOrEqual(
      4_000,
    );
  });

  test("identical queries in distinct calls never reuse tenant response data", async () => {
    const { fetcher, calls } = mockFetcher([
      json({ results: [parallelResult] }),
      json({ results: [] }),
    ]);
    const input = { queries: ["same query"] };
    const first = await executeWebSearch(
      input,
      readWebSearchConfig(keys),
      undefined,
      fetcher,
    );
    const second = await executeWebSearch(
      input,
      readWebSearchConfig(keys),
      undefined,
      fetcher,
    );
    expect(first).not.toEqual(second);
    expect(calls).toHaveLength(2);
  });
});

describe("public search credential preflight and bounded response", () => {
  const secretSamples = [
    "Authorization: Bearer " + "a1".repeat(20),
    "API_KEY=" + "a2".repeat(16),
    "https://name:fake-password@example.com",
    "https://example.com?api_key=" + "a3".repeat(16),
    "-----BEGIN RSA PRIVATE KEY-----",
    "ghp_" + "a4".repeat(18),
    "github_pat_" + "a5".repeat(18),
    "sk-proj-" + "a6".repeat(18),
    "sk_live_" + "a7".repeat(12),
    "AIza" + "A".repeat(35),
    "AKIA" + "A".repeat(16),
    "eyJabcdefghij.abcdefghij.abcdefghij",
    "{{SECRET:GITHUB_TOKEN}}",
    keys.PARALLEL_API_KEY,
    keys.EXA_API_KEY,
    "https://opaque-token@example.com",
  ];

  test("credential-shaped strings in either query or objective never leave the server (64 cases)", async () => {
    let checked = 0;
    for (const candidate of secretSamples) {
      for (const cfg of [readWebSearchConfig(keys), config()]) {
        for (const field of ["query", "objective"]) {
          const input = {
            queries: [field === "query" ? candidate : "API documentation"],
            objective: field === "objective" ? candidate : undefined,
          };
          const { calls, fetcher } = mockFetcher([]);
          const result = await executeWebSearch(input, cfg, undefined, fetcher);
          expect(result.success).toBe(false);
          expect(JSON.stringify(result)).not.toContain(candidate);
          expect(calls).toHaveLength(0);
          checked++;
        }
      }
    }
    expect(checked).toBe(64);
  });

  test("ordinary credential documentation queries are allowed", async () => {
    const { fetcher, calls } = mockFetcher([
      json({ results: [parallelResult] }),
    ]);
    expect(
      (
        await executeWebSearch(
          {
            queries: [
              "how to set API key",
              "Bearer token authentication docs",
              "private key format",
            ],
            objective:
              "Explain password security and GitHub token documentation",
          },
          readWebSearchConfig(keys),
          undefined,
          fetcher,
        )
      ).success,
    ).toBe(true);
    expect(calls).toHaveLength(1);
  });

  test("known runtime credential variants are rejected even without provider-specific shapes", async () => {
    const secret = "synthetic-customer-specific-value";
    const redactor = createSecretRedactor([
      { name: "CUSTOM_KEY", value: secret },
    ]);
    for (const candidate of [secret, Buffer.from(secret).toString("base64")]) {
      const { calls, fetcher } = mockFetcher([]);
      const result = await executeWebSearch(
        { queries: [candidate] },
        config(),
        undefined,
        fetcher,
        redactor,
      );
      expect(result.success).toBe(false);
      expect(JSON.stringify(result)).not.toContain(candidate);
      expect(calls).toHaveLength(0);
    }
  });

  test("credential preflight precedes clipping and rejects oversize raw input", async () => {
    const { calls, fetcher } = mockFetcher([]);
    expect(
      (
        await executeWebSearch(
          { queries: ["x".repeat(1_022) + " " + secretSamples[0]] },
          config(),
          undefined,
          fetcher,
        )
      ).success,
    ).toBe(false);
    expect(
      (
        await executeWebSearch(
          { queries: ["x".repeat(64_001)] },
          config(),
          undefined,
          fetcher,
        )
      ).success,
    ).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test("provider output cannot echo its configured key or a credential-shaped value", async () => {
    const secret = secretSamples[0] ?? "";
    const { fetcher } = mockFetcher([
      json({
        results: [
          {
            ...parallelResult,
            url: "https://example.com?api_key=" + "z".repeat(20),
          },
          {
            ...parallelResult,
            title: keys.PARALLEL_API_KEY,
            excerpts: [secret, "public excerpt"],
          },
        ],
      }),
    ]);
    const result = await executeWebSearch(
      { queries: ["plain public terms"] },
      readWebSearchConfig(keys),
      undefined,
      fetcher,
    );
    expect(result).toEqual({
      success: true,
      results: [
        {
          ...parallelResult,
          title: "[REDACTED]",
          excerpts: ["[REDACTED]", "public excerpt"],
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain(keys.PARALLEL_API_KEY);
  });

  test("oversize decoded response cancels stream without parsing truncated JSON", async () => {
    let cancelled = false;
    const hugeResponse = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(MAX_SEARCH_RESPONSE_BYTES + 1));
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
    const { fetcher, calls } = mockFetcher([hugeResponse]);
    expect(
      await executeWebSearch(
        { queries: ["public query"] },
        readWebSearchConfig(keys),
        undefined,
        fetcher,
      ),
    ).toEqual({
      success: false,
      error: "Search response exceeded its size limit.",
    });
    expect(cancelled).toBe(true);
    expect(calls).toHaveLength(1);
  });

  test("oversize response fallback obeys existing two-attempt cap", async () => {
    const { fetcher, calls } = mockFetcher([
      new Response("x".repeat(MAX_SEARCH_RESPONSE_BYTES + 1)),
      json({ results: [exaResult] }),
    ]);
    expect(
      (
        await executeWebSearch(
          { queries: ["public query"] },
          config(),
          undefined,
          fetcher,
        )
      ).success,
    ).toBe(true);
    expect(calls).toHaveLength(2);
  });
});

describe("explicit Exa image mode", () => {
  test("model receives source metadata but no publisher image URL; text JSON output stays identical", async () => {
    const text = {
      success: true as const,
      results: [
        {
          url: "https://source.example.com",
          title: "Source",
          publish_date: null,
          excerpts: ["Original excerpt"],
        },
      ],
    };
    expect(
      await webSearchTool.toModelOutput?.({
        toolCallId: "text",
        input: { query: "text" },
        output: text,
      }),
    ).toEqual({ type: "json", value: text });
    const image = {
      ...text,
      images: [
        {
          sourcePageUrl: "https://source.example.com",
          sourceTitle: "Source",
          imageUrl: "https://images.example.com/private.png",
          alt: "Fixture",
        },
      ],
    };
    const output = await webSearchTool.toModelOutput?.({
      toolCallId: "img",
      input: { query: "images", mode: "images" },
      output: image,
    });
    expect(output).toEqual({
      type: "json",
      value: {
        success: true,
        results: [
          {
            url: "https://source.example.com",
            title: "Source",
            publish_date: null,
          },
        ],
        images: [
          {
            sourcePageUrl: "https://source.example.com",
            sourceTitle: "Source",
            alt: "Fixture",
          },
        ],
        imageCount: 1,
      },
    });
    expect(JSON.stringify(output)).not.toContain(image.images[0]!.imageUrl);
  });

  test("historical direct image and non-raster image aliases cannot leak through source metadata", async () => {
    const direct = "https://images.example.com/direct.png";
    const alias = "https://images.example.com/raw";
    const page = "https://source.example.com/gallery";
    const projected = await webSearchTool.toModelOutput?.({
      toolCallId: "aliases",
      input: { query: "images", mode: "images" },
      output: {
        success: true,
        results: [direct, alias, page].map((url) => ({
          url,
          title: "Source",
          publish_date: direct,
          excerpts: [alias],
        })),
        images: [
          { imageUrl: direct, sourcePageUrl: direct, sourceTitle: "Direct" },
          { imageUrl: alias, sourcePageUrl: alias, sourceTitle: "Alias" },
          {
            imageUrl: direct,
            sourcePageUrl: page,
            sourceTitle: "Page",
            alt: direct,
          },
        ],
      },
    });
    expect(JSON.stringify(projected)).not.toContain(direct);
    expect(JSON.stringify(projected)).not.toContain(alias);
    expect(projected).toEqual({
      type: "json",
      value: {
        success: true,
        results: [{ url: page, title: "Source", publish_date: null }],
        images: [{ sourcePageUrl: page, sourceTitle: "Page" }],
        imageCount: 1,
      },
    });
  });

  const input = {
    queries: ["Flight simulator screenshots"],
    mode: "images" as const,
  };
  test("one Exa Auto request with documented extras and actual source-attributed image metadata", async () => {
    const calls: unknown[] = [];
    const result = await executeWebSearch(
      input,
      readWebSearchConfig({
        ...keys,
        WEB_SEARCH_POLICY: "dynamic",
        WEB_SEARCH_MAX_COST_MICRO_USD: "7000",
      }),
      undefined,
      async (url, options) => {
        calls.push({
          url,
          body: JSON.parse(String(options.body)),
          redirect: options.redirect,
        });
        return Response.json({
          results: [
            {
              url: "https://source.example.com/gallery",
              title: "Publisher A",
              highlights: ["Actual source"],
              image: "https://source.example.com/og.png",
              extras: {
                richImageLinks: [
                  {
                    url: "https://images.example.com/flight.png",
                    alt: "Flight simulator",
                  },
                ],
                imageLinks: [
                  "https://images.example.com/flight.png",
                  "https://images.example.com/second.jpg",
                  "https://127.0.0.1/internal.png",
                  "https://images.example.com/icon.svg",
                  "https://images.example.com/private.png?token=fake-exa",
                ],
              },
            },
          ],
        });
      },
    );
    expect(calls).toEqual([
      {
        url: "https://api.exa.ai/search",
        body: {
          query: "Flight simulator screenshots",
          type: "auto",
          numResults: 8,
          contents: {
            highlights: true,
            extras: { imageLinks: 3, richImageLinks: 3 },
          },
        },
        redirect: "error",
      },
    ]);
    expect(result).toEqual({
      success: true,
      results: [
        {
          url: "https://source.example.com/gallery",
          title: "Publisher A",
          publish_date: null,
          excerpts: ["Actual source"],
        },
      ],
      images: [
        {
          imageUrl: "https://images.example.com/flight.png",
          sourcePageUrl: "https://source.example.com/gallery",
          sourceTitle: "Publisher A",
          alt: "Flight simulator",
        },
        {
          imageUrl: "https://images.example.com/second.jpg",
          sourcePageUrl: "https://source.example.com/gallery",
          sourceTitle: "Publisher A",
        },
      ],
    });
  });
  test("never calls or silently upgrades unavailable/underbudget policies; errors never fall back", async () => {
    for (const policy of ["parallel", "exa-lite", "exa-auto", "dynamic"]) {
      for (const budget of ["0", "6999"]) {
        let calls = 0;
        const result = await executeWebSearch(
          input,
          readWebSearchConfig({
            ...keys,
            WEB_SEARCH_POLICY: policy,
            WEB_SEARCH_MAX_COST_MICRO_USD: budget,
          }),
          undefined,
          async () => {
            calls++;
            return Response.json({ results: [] });
          },
        );
        expect(calls).toBe(0);
        expect(result.success).toBe(false);
      }
    }
    for (const policy of ["parallel", "exa-lite"]) {
      let calls = 0;
      const refused = await executeWebSearch(
        input,
        readWebSearchConfig({
          ...keys,
          WEB_SEARCH_POLICY: policy,
          WEB_SEARCH_MAX_COST_MICRO_USD: "8000",
        }),
        undefined,
        async () => {
          calls++;
          return Response.json({ results: [] });
        },
      );
      expect(refused.success).toBe(false);
      expect(calls).toBe(0);
    }
    const config = readWebSearchConfig({
      ...keys,
      WEB_SEARCH_POLICY: "dynamic",
      WEB_SEARCH_MAX_COST_MICRO_USD: "8000",
    });
    let calls = 0;
    expect(
      await executeWebSearch(input, config, undefined, async () => {
        calls++;
        return new Response("private key", { status: 429 });
      }),
    ).toEqual({ success: false, error: "Search failed (HTTP 429)." });
    expect(calls).toBe(1);
    expect(
      await executeWebSearch(input, config, undefined, async () =>
        Response.json({
          results: [
            {
              url: "https://source.example.com/page",
              image: "https://images.example.com/representative.png",
            },
          ],
        }),
      ),
    ).toEqual({
      success: true,
      results: [
        {
          url: "https://source.example.com/page",
          title: null,
          publish_date: null,
          excerpts: [],
        },
      ],
      images: [],
    });
  });
});

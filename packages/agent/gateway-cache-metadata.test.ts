import { afterEach, expect, test } from "bun:test";
import { generateText, streamText } from "ai";
import { sharedProvider } from "./models";
import { enrichUsageWithProviderCache } from "./usage";

const nativeFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = nativeFetch;
});

const wireUsage = {
  prompt_tokens: 2257,
  completion_tokens: 4,
  total_tokens: 2261,
  prompt_tokens_details: {
    cached_tokens: 0,
    cache_write_tokens: 2244,
    audio_tokens: 0,
    video_tokens: 0,
  },
};
const fixtureModel = () =>
  sharedProvider("claude-haiku-5-5", {
    protocol: "openai-chat",
    config: {
      baseURL: "https://fixture.invalid/v1",
      apiKey: "fixture-only-key",
    },
  });

test("actual Entry provider adapter preserves live-shaped Haiku nonstream cache-write metadata stripped by SDK", async () => {
  let requests = 0;
  globalThis.fetch = (async (url: Parameters<typeof fetch>[0]) => {
    expect(String(url)).toBe("https://fixture.invalid/v1/chat/completions");
    requests++;
    return Response.json({
      id: "fixture-id",
      object: "chat.completion",
      created: 1,
      model: "claude-haiku-5-5",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "ok" },
          finish_reason: "stop",
        },
      ],
      usage: wireUsage,
    });
  }) as unknown as typeof fetch;
  const result = await generateText({
    model: fixtureModel(),
    prompt: "synthetic",
    maxRetries: 0,
  });
  expect(requests).toBe(1);
  expect(result.text).toBe("ok");
  expect(result.usage.inputTokens).toBe(2257);
  expect(result.usage.inputTokenDetails.cacheWriteTokens).toBeUndefined();
  expect(result.providerMetadata?.gateway).toEqual({ cacheWriteTokens: 2244 });
  const enriched = enrichUsageWithProviderCache(
    result.usage,
    result.providerMetadata,
  );
  expect(enriched?.inputTokenDetails).toEqual({
    noCacheTokens: 13,
    cacheReadTokens: 0,
    cacheWriteTokens: 2244,
  });
  expect(enriched?.totalTokens).toBe(2261);
});

test("actual Entry streaming adapter preserves repeated/omitted cumulative write receipts once", async () => {
  const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
  const chunk = {
    id: "fixture-id",
    object: "chat.completion.chunk",
    created: 1,
    model: "claude-haiku-5-5",
  };
  const streamBody = [
    frame({
      ...chunk,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: "o" },
          finish_reason: null,
        },
      ],
    }),
    frame({
      ...chunk,
      choices: [{ index: 0, delta: { content: "k" }, finish_reason: null }],
      usage: wireUsage,
    }),
    frame({
      ...chunk,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: wireUsage,
    }),
    frame({
      ...chunk,
      choices: [],
      usage: {
        prompt_tokens: 2257,
        completion_tokens: 4,
        total_tokens: 2261,
        prompt_tokens_details: { cached_tokens: 0 },
      },
    }),
    "data: [DONE]\n\n",
  ].join("");
  let requests = 0;
  globalThis.fetch = (async (url: Parameters<typeof fetch>[0]) => {
    expect(String(url)).toBe("https://fixture.invalid/v1/chat/completions");
    requests++;
    return new Response(streamBody, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as unknown as typeof fetch;
  const result = streamText({
    model: fixtureModel(),
    prompt: "synthetic",
    maxRetries: 0,
  });
  expect(await result.text).toBe("ok");
  const usage = await result.usage;
  const metadata = await result.providerMetadata;
  expect(requests).toBe(1);
  expect(usage.inputTokens).toBe(2257);
  expect(metadata?.gateway).toEqual({ cacheWriteTokens: 2244 });
  const enriched = enrichUsageWithProviderCache(usage, metadata);
  expect(enriched?.inputTokenDetails).toEqual({
    noCacheTokens: 13,
    cacheReadTokens: 0,
    cacheWriteTokens: 2244,
  });
});

test("cache metadata extractor never infers writes from miss tokens or arbitrary text", async () => {
  const { gatewayCacheUsageMetadataExtractor } =
    await import("./gateway-cache-metadata");
  expect(
    await gatewayCacheUsageMetadataExtractor.extractMetadata({
      parsedBody: {
        usage: { prompt_tokens: 2000, prompt_cache_miss_tokens: 2000 },
        choices: [{ message: { content: "cache_write_tokens: 999" } }],
      },
    }),
  ).toBeUndefined();
  const stream = gatewayCacheUsageMetadataExtractor.createStreamExtractor();
  stream.processChunk({
    error: { message: "bad" },
    usage: { cache_write_tokens: 123 },
  });
  expect(stream.buildMetadata()).toBeUndefined();
});

test("gateway metadata retains explicit zero through missing streaming receipts", async () => {
  const { gatewayCacheUsageMetadataExtractor: extractor } =
    await import("./gateway-cache-metadata");
  const missing = {
    usage: { prompt_tokens: 2257, prompt_tokens_details: { cached_tokens: 0 } },
  };
  const explicit = {
    usage: {
      prompt_tokens: 2257,
      prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    },
  };
  expect(
    await extractor.extractMetadata({ parsedBody: missing }),
  ).toBeUndefined();
  expect(await extractor.extractMetadata({ parsedBody: explicit })).toEqual({
    gateway: { cacheWriteTokens: 0 },
  });
  const stream = extractor.createStreamExtractor();
  stream.processChunk(missing);
  expect(stream.buildMetadata()).toBeUndefined();
  stream.processChunk(explicit);
  stream.processChunk(missing);
  expect(stream.buildMetadata()).toEqual({ gateway: { cacheWriteTokens: 0 } });
});

test("actual gateway SDK transport retains validated lifetime splits for per-step billing", async () => {
  const { extractCacheWriteDetails } = await import("./cache-write-lifetimes");
  const details = { "5m": 1000, "1h": 1244 };
  const receipt = {
    ...wireUsage,
    prompt_tokens_details: {
      ...wireUsage.prompt_tokens_details,
      cache_creation: {
        ephemeral_5m_input_tokens: 1000,
        ephemeral_1h_input_tokens: 1244,
      },
    },
  };
  globalThis.fetch = (async (url: Parameters<typeof fetch>[0]) => {
    expect(String(url)).toBe("https://fixture.invalid/v1/chat/completions");
    return Response.json({
      id: "fixture",
      object: "chat.completion",
      created: 1,
      model: "claude-haiku-5-5",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "ok" },
          finish_reason: "stop",
        },
      ],
      usage: receipt,
    });
  }) as unknown as typeof fetch;
  const result = await generateText({
    model: fixtureModel(),
    prompt: "synthetic",
    maxRetries: 0,
  });
  expect(result.providerMetadata?.gateway).toEqual({
    cacheWriteTokens: 2244,
    cacheWriteDetails: details,
  });
  const enriched = enrichUsageWithProviderCache(
    result.usage,
    result.providerMetadata,
  );
  expect(extractCacheWriteDetails(enriched, undefined)).toEqual(details);
  // Provider raw usage remains the provider's own receipt, not rewritten.
  expect(enriched?.raw).toEqual(result.usage.raw);
});

test("stream lifetime receipts survive omitted fields, but conflicting or superseded counts cannot invent a split", async () => {
  const { gatewayCacheUsageMetadataExtractor: extractor } =
    await import("./gateway-cache-metadata");
  const receipt = (write: number, ttl?: object) => ({
    usage: {
      prompt_tokens: 10_000,
      prompt_tokens_details: {
        cache_write_tokens: write,
        ...(ttl ? { cache_write_tokens_details: ttl } : {}),
      },
    },
  });
  const stream = extractor.createStreamExtractor();
  stream.processChunk(
    receipt(2000, { ttl_30m_tokens: 500, ttl_12h_tokens: 1500 }),
  );
  stream.processChunk(receipt(2000));
  expect(stream.buildMetadata()).toEqual({
    gateway: {
      cacheWriteTokens: 2000,
      cacheWriteDetails: { "30m": 500, "12h": 1500 },
    },
  });
  stream.processChunk(
    receipt(2000, { ttl_30m_tokens: 1500, ttl_12h_tokens: 500 }),
  );
  expect(stream.buildMetadata()).toEqual({
    gateway: { cacheWriteTokens: 2000 },
  });
  stream.processChunk(
    receipt(3000, { ttl_30m_tokens: 1000, ttl_12h_tokens: 2000 }),
  );
  expect(stream.buildMetadata()).toEqual({
    gateway: {
      cacheWriteTokens: 3000,
      cacheWriteDetails: { "30m": 1000, "12h": 2000 },
    },
  });
  stream.processChunk(receipt(4000));
  expect(stream.buildMetadata()).toEqual({
    gateway: { cacheWriteTokens: 4000 },
  });
  stream.processChunk(receipt(4000, { ttl_30m_tokens: 2000 }));
  stream.processChunk(
    receipt(4000, { ttl_30m_tokens: 2000, ttl_12h_tokens: 2000 }),
  );
  expect(stream.buildMetadata()).toEqual({
    gateway: { cacheWriteTokens: 4000 },
  });
});

test("malformed lifetime receipt without aggregate cannot leave a prior split billable", async () => {
  const { gatewayCacheUsageMetadataExtractor: extractor } =
    await import("./gateway-cache-metadata");
  const stream = extractor.createStreamExtractor();
  stream.processChunk({
    usage: {
      cache_write_tokens: 2000,
      cache_write_tokens_details: { ttl_30m_tokens: 500, ttl_12h_tokens: 1500 },
    },
  });
  stream.processChunk({
    usage: { cache_write_tokens_details: { ttl_30m_tokens: 900 } },
  });
  expect(stream.buildMetadata()).toEqual({
    gateway: { cacheWriteTokens: 2000 },
  });
});

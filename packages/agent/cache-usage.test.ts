import { describe, expect, test } from "bun:test";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, type LanguageModelUsage } from "ai";
import {
  enrichUsageWithProviderCache,
  extractCachedInputTokens,
  extractCacheWriteTokens,
  extractReportedCacheWriteTokens,
  addLanguageModelUsage,
} from "./usage";

const usage = (raw?: LanguageModelUsage["raw"]): LanguageModelUsage => ({
  inputTokens: 10_000,
  inputTokenDetails: {
    noCacheTokens: 10_000,
    cacheReadTokens: 0,
    cacheWriteTokens: undefined,
  },
  outputTokens: 100,
  outputTokenDetails: { textTokens: 100, reasoningTokens: 0 },
  totalTokens: 10_100,
  cachedInputTokens: 0,
  ...(raw ? { raw } : {}),
});

describe("reported provider cache usage fallback", () => {
  test.each([
    { cache_write_tokens: 2000 },
    { cacheWriteTokens: 2000 },
    { prompt_tokens_details: { cache_write_tokens: 2000 } },
    { input_tokens_details: { cache_write_tokens: 2000 } },
    {
      openai: { usage: { input_tokens_details: { cache_write_tokens: 2000 } } },
    },
    { gateway: { cache_write_input_tokens: 2000 } },
    {
      gateway: {
        usage: { prompt_tokens_details: { cache_write_tokens: 2000 } },
      },
    },
    { gateway: { promptTokensDetails: { cacheWriteTokens: 2000 } } },
  ])(
    "preserves explicitly reported cache write aliases %j",
    (providerMetadata) => {
      expect(extractCacheWriteTokens(usage(), providerMetadata)).toBe(2000);
    },
  );

  test.each([
    { cache_read_tokens: 3000 },
    { input_tokens_details: { cached_tokens: 3000 } },
    { prompt_tokens_details: { cached_tokens: 3000 } },
    { openai: { usage: { input_tokens_details: { cached_tokens: 3000 } } } },
    { gateway: { usage: { prompt_tokens_details: { cached_tokens: 3000 } } } },
    { gateway: { promptTokensDetails: { cachedTokens: 3000 } } },
  ])(
    "preserves explicitly reported cache read aliases %j",
    (providerMetadata) => {
      expect(extractCachedInputTokens(usage(), providerMetadata)).toBe(3000);
    },
  );

  test("AI SDK raw provider usage survives normalization; aliases never add", () => {
    const raw = usage({
      cache_write_tokens: 2000,
      cacheWriteTokens: 2000,
      prompt_tokens_details: { cached_tokens: 3000, cache_write_tokens: 2000 },
      input_tokens_details: { cached_tokens: 3000, cache_write_tokens: 2000 },
    });
    const enriched = enrichUsageWithProviderCache(raw, {
      gateway: { cache_write_tokens: 2000, cache_read_tokens: 3000 },
    });
    expect(enriched?.cachedInputTokens).toBe(3000);
    expect(enriched?.inputTokenDetails).toEqual({
      noCacheTokens: 5000,
      cacheReadTokens: 3000,
      cacheWriteTokens: 2000,
    });
    expect(enriched?.inputTokens).toBe(10_000);
    expect(enrichUsageWithProviderCache(enriched)).toEqual(enriched);
  });

  test("positive normalized SDK counters are authoritative, metadata does not add or replace", () => {
    const native = usage({ cache_write_tokens: 3000, cached_tokens: 4000 });
    native.inputTokenDetails = {
      noCacheTokens: 7000,
      cacheReadTokens: 2000,
      cacheWriteTokens: 1000,
    };
    native.cachedInputTokens = 2000;
    expect(
      enrichUsageWithProviderCache(native, {
        cache_write_tokens: 9000,
        cache_read_tokens: 9000,
      }),
    ).toBe(native);
  });

  test("missing, malformed and inconsistent raw counts do not invent cache writes", () => {
    for (const invalid of [
      null,
      -1,
      1.5,
      Number.NaN,
      Infinity,
      "5000",
      20_000,
    ]) {
      expect(
        extractCacheWriteTokens(usage(), { cache_write_tokens: invalid }),
      ).toBe(0);
    }
    expect(
      extractCacheWriteTokens(usage({ prompt_cache_miss_tokens: 8000 })),
    ).toBe(0);
    expect(
      enrichUsageWithProviderCache(usage(), {
        cached_tokens: 8000,
        cache_write_tokens: 4000,
      })?.inputTokenDetails?.cacheWriteTokens ?? 0,
    ).toBe(0);
  });

  test("exact disjoint documented TTL fields are summed once only when aggregate is missing", () => {
    expect(
      extractCacheWriteTokens(usage(), {
        openai: {
          usage: {
            input_tokens_details: {
              cache_write_tokens_details: {
                ttl_30m_tokens: 1200,
                ttl_12h_tokens: 800,
              },
            },
          },
        },
      }),
    ).toBe(2000);
    expect(
      extractCacheWriteTokens(usage(), {
        anthropic: {
          usage: {
            cache_creation: {
              ephemeral_5m_input_tokens: 1500,
              ephemeral_1h_input_tokens: 500,
            },
          },
        },
      }),
    ).toBe(2000);
    expect(
      extractCacheWriteTokens(usage(), {
        cache_write_tokens: 2000,
        input_tokens_details: {
          cache_write_tokens_details: {
            ttl_30m_tokens: 1200,
            ttl_12h_tokens: 800,
          },
        },
      }),
    ).toBe(2000);
    expect(
      extractCacheWriteTokens(usage(), {
        input_tokens_details: {
          cache_write_tokens_details: { ttl_30m_tokens: 1200 },
        },
      }),
    ).toBe(0);
  });

  test("actual installed OpenAI-compatible SDK retains top-level raw write count but does not normalize it", async () => {
    let calls = 0;
    const provider = createOpenAICompatible({
      name: "openai",
      baseURL: "https://fixture.invalid/v1",
      apiKey: "not-a-real-key",
      fetch: (async () => {
        calls++;
        return Response.json({
          id: "synthetic",
          model: "fixture",
          created: 1,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 10_000,
            completion_tokens: 100,
            total_tokens: 10_100,
            cache_write_tokens: 2000,
            prompt_tokens_details: {
              cached_tokens: 3000,
              cache_write_tokens: 2000,
            },
          },
        });
      }) as unknown as typeof fetch,
    });
    const result = await generateText({
      model: provider.chatModel("fixture"),
      prompt: "fixture",
      maxRetries: 0,
    });
    expect(calls).toBe(1);
    expect(result.usage.raw?.cache_write_tokens).toBe(2000);
    // This installed SDK's nested schema strips provider-specific write
    // fields; the top-level loose raw usage above is the recoverable anchor.
    expect(result.usage.raw?.prompt_tokens_details).toEqual({
      cached_tokens: 3000,
    });
    expect(result.usage.inputTokenDetails.cacheWriteTokens).toBeUndefined();
    expect(
      enrichUsageWithProviderCache(result.usage, result.providerMetadata)
        ?.inputTokenDetails?.cacheWriteTokens,
    ).toBe(2000);
  });
});

test("raw Responses nested details are recognized if retained by the adapter", () => {
  const native = usage({
    input_tokens_details: { cached_tokens: 3000, cache_write_tokens: 2000 },
  });
  expect(enrichUsageWithProviderCache(native)?.inputTokenDetails).toEqual({
    noCacheTokens: 5000,
    cacheReadTokens: 3000,
    cacheWriteTokens: 2000,
  });
});

test("enrichment must not invent a cache-write zero when only cache reads were reported", () => {
  const enriched = enrichUsageWithProviderCache(usage(), {
    gateway: { cacheReadTokens: 3000 },
  });
  expect(enriched?.inputTokenDetails?.cacheWriteTokens).toBeUndefined();
  expect(enriched?.inputTokenDetails?.cacheReadTokens).toBe(3000);
});
test("an explicitly reported raw cache-write zero is preserved by enrichment", () => {
  const enriched = enrichUsageWithProviderCache(
    usage({ prompt_tokens_details: { cache_write_tokens: 0 } }),
  );
  expect(enriched?.inputTokenDetails?.cacheWriteTokens).toBe(0);
});

test("reported-cache-write resolver differentiates absent, explicit zero, synthesized SDK zero, invalid and positive receipts", () => {
  expect(extractReportedCacheWriteTokens(usage())).toBeUndefined();
  const synthesized = usage();
  synthesized.inputTokenDetails.cacheWriteTokens = 0;
  expect(extractReportedCacheWriteTokens(synthesized)).toBeUndefined();
  expect(
    enrichUsageWithProviderCache(synthesized)?.inputTokenDetails
      ?.cacheWriteTokens,
  ).toBeUndefined();
  expect(
    extractReportedCacheWriteTokens(usage({ cache_write_tokens: 0 })),
  ).toBe(0);
  expect(
    extractReportedCacheWriteTokens(synthesized, {
      gateway: { cacheWriteTokens: 0 },
    }),
  ).toBe(0);
  expect(
    extractReportedCacheWriteTokens(usage(), { cache_write_tokens: -1 }),
  ).toBeUndefined();
  expect(
    extractReportedCacheWriteTokens(usage(), {
      cached_tokens: 8000,
      cache_write_tokens: 4000,
    }),
  ).toBeUndefined();
  expect(
    extractReportedCacheWriteTokens(usage({ cache_write_tokens: 2000 })),
  ).toBe(2000);
  expect(
    extractReportedCacheWriteTokens(usage(), {
      input_tokens_details: {
        cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 0 },
      },
    }),
  ).toBe(0);
  expect(
    extractReportedCacheWriteTokens(usage(), {
      input_tokens_details: {
        cache_write_tokens_details: { ttl_30m_tokens: 0 },
      },
    }),
  ).toBeUndefined();
});
test("aggregating normalized cache-write evidence does not turn a mixed unknown/zero into a proven zero", () => {
  const zero = enrichUsageWithProviderCache(usage(), {
    gateway: { cacheWriteTokens: 0 },
  })!;
  const missing = enrichUsageWithProviderCache(usage())!;
  const positive = enrichUsageWithProviderCache(usage(), {
    gateway: { cacheWriteTokens: 2000 },
  })!;
  expect(
    addLanguageModelUsage(zero, zero).inputTokenDetails.cacheWriteTokens,
  ).toBe(0);
  expect(
    addLanguageModelUsage(zero, missing).inputTokenDetails.cacheWriteTokens,
  ).toBeUndefined();
  expect(
    addLanguageModelUsage(missing, zero).inputTokenDetails.cacheWriteTokens,
  ).toBeUndefined();
  expect(
    addLanguageModelUsage(missing, missing).inputTokenDetails.cacheWriteTokens,
  ).toBeUndefined();
  expect(
    addLanguageModelUsage(missing, positive).inputTokenDetails.cacheWriteTokens,
  ).toBe(2000);
});

test("serializable aggregate retains complete zero and marks positive incomplete receipt as a lower bound", () => {
  const zero = enrichUsageWithProviderCache(usage(), {
    gateway: { cacheWriteTokens: 0 },
  })!;
  const unknown = enrichUsageWithProviderCache(usage())!;
  const positive = enrichUsageWithProviderCache(usage(), {
    gateway: { cacheWriteTokens: 2000 },
  })!;
  const serializedZero = JSON.stringify(addLanguageModelUsage(zero, zero));
  const completeZero = JSON.parse(serializedZero);
  expect(extractReportedCacheWriteTokens(completeZero)).toBe(0);
  const serializedPartial = JSON.stringify(
    addLanguageModelUsage(positive, unknown),
  );
  const partial = JSON.parse(serializedPartial);
  expect(partial.inputTokenDetails.cacheWriteTokens).toBe(2000);
  expect(partial.entryCacheWritePartial).toBe(true);
  const stillPartial = addLanguageModelUsage(partial, positive);
  expect(stillPartial.inputTokenDetails.cacheWriteTokens).toBe(4000);
  expect(stillPartial).toHaveProperty("entryCacheWritePartial", true);
});

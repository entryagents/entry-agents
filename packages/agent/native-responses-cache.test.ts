import { afterEach, expect, test } from "bun:test";
import { generateText, streamText } from "ai";
import { sharedProvider } from "./models";
import { extractCacheWriteDetails } from "./cache-write-lifetimes";
import {
  enrichUsageWithProviderCache,
  extractReportedCacheWriteTokens,
} from "./cache-usage";

const previousFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = previousFetch;
});
const fixtureModel = () =>
  sharedProvider("gpt-6-luna", {
    protocol: "openai-responses",
    config: {
      baseURL: "https://fixture.invalid/v1",
      apiKey: "fixture-only-key",
    },
  });
const responseUsage = {
  input_tokens: 12000,
  output_tokens: 10,
  input_tokens_details: {
    cached_tokens: 4000,
    cache_write_tokens: 7000,
    cache_write_tokens_details: { ttl_30m_tokens: 3000, ttl_12h_tokens: 4000 },
  },
  output_tokens_details: { reasoning_tokens: 0 },
};
const responseIdentity = {
  id: "resp_fixture",
  object: "response",
  created_at: 1,
  model: "gpt-6-luna",
  status: "completed",
};
const completeResponse = (usage: object) => ({
  ...responseIdentity,
  output: [
    {
      id: "msg_fixture",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "ok", annotations: [] }],
    },
  ],
  usage,
});
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
function streamBody(usage: object) {
  return [
    { type: "response.created", response: responseIdentity },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "msg_fixture", type: "message" },
    },
    { type: "response.output_text.delta", item_id: "msg_fixture", delta: "ok" },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { id: "msg_fixture", type: "message" },
    },
    { type: "response.completed", response: { ...responseIdentity, usage } },
  ]
    .map(frame)
    .join("");
}

test("actual native Responses doGenerate preserves reported aggregate and lifetime split", async () => {
  let calls = 0;
  globalThis.fetch = (async (url: Parameters<typeof fetch>[0]) => {
    expect(String(url)).toBe("https://fixture.invalid/v1/responses");
    calls++;
    return Response.json(completeResponse(responseUsage));
  }) as unknown as typeof fetch;
  const result = await generateText({
    model: fixtureModel(),
    prompt: "synthetic",
    maxRetries: 0,
  });
  expect(calls).toBe(1);
  expect(result.text).toBe("ok");
  expect(result.usage.inputTokens).toBe(12000);
  const enriched = enrichUsageWithProviderCache(
    result.usage,
    result.providerMetadata,
  );
  expect(enriched?.inputTokenDetails).toEqual({
    noCacheTokens: 1000,
    cacheReadTokens: 4000,
    cacheWriteTokens: 7000,
  });
  expect(extractCacheWriteDetails(enriched, undefined)).toEqual({
    "30m": 3000,
    "12h": 4000,
  });
});

test("actual native Responses doStream preserves final receipt without exposing raw chunks", async () => {
  let calls = 0;
  globalThis.fetch = (async (url: Parameters<typeof fetch>[0]) => {
    expect(String(url)).toBe("https://fixture.invalid/v1/responses");
    calls++;
    return new Response(streamBody(responseUsage), {
      headers: { "content-type": "text/event-stream" },
    });
  }) as unknown as typeof fetch;
  const result = streamText({
    model: fixtureModel(),
    prompt: "synthetic",
    maxRetries: 0,
  });
  const parts = [];
  for await (const part of result.fullStream) parts.push(part.type);
  expect(calls).toBe(1);
  expect(await result.text).toBe("ok");
  expect(parts).not.toContain("raw");
  const usage = await result.usage;
  const metadata = await result.providerMetadata;
  const enriched = enrichUsageWithProviderCache(usage, metadata);
  expect(enriched?.inputTokenDetails).toEqual({
    noCacheTokens: 1000,
    cacheReadTokens: 4000,
    cacheWriteTokens: 7000,
  });
  expect(extractCacheWriteDetails(enriched, undefined)).toEqual({
    "30m": 3000,
    "12h": 4000,
  });
});

test("explicit reported zero survives persisted usage without provider metadata but omission is unknown", async () => {
  const base = {
    input_tokens: 100,
    output_tokens: 10,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  };
  let receipt: object = {
    ...base,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  };
  globalThis.fetch = (async () =>
    Response.json(completeResponse(receipt))) as unknown as typeof fetch;
  const reported = await generateText({
    model: fixtureModel(),
    prompt: "synthetic",
    maxRetries: 0,
  });
  const enriched = enrichUsageWithProviderCache(
    reported.usage,
    reported.providerMetadata,
  );
  expect(extractReportedCacheWriteTokens(enriched)).toBe(0);
  receipt = base;
  const absent = await generateText({
    model: fixtureModel(),
    prompt: "synthetic",
    maxRetries: 0,
  });
  expect(
    extractReportedCacheWriteTokens(
      enrichUsageWithProviderCache(absent.usage, absent.providerMetadata),
    ),
  ).toBeUndefined();
});

test("native raw chunk consumers retain requested chunks; malformed receipt never invents writes", async () => {
  const badUsage = {
    ...responseUsage,
    input_tokens_details: {
      cached_tokens: 4000,
      cache_write_tokens: 9000,
      cache_write_tokens_details: {
        ttl_30m_tokens: 3000,
        ttl_12h_tokens: 4000,
      },
    },
  };
  globalThis.fetch = (async () =>
    new Response(streamBody(badUsage), {
      headers: { "content-type": "text/event-stream" },
    })) as unknown as typeof fetch;
  const model = fixtureModel();
  if (typeof model === "string" || model.specificationVersion !== "v3")
    throw new Error("Expected native V3 model");
  const result = await model.doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "synthetic" }] }],
    includeRawChunks: true,
  });
  const parts = [];
  for await (const part of result.stream) parts.push(part);
  expect(parts.some((part) => part.type === "raw")).toBe(true);
  const finish = parts.find((part) => part.type === "finish");
  expect(finish?.providerMetadata?.gateway?.cacheWriteDetails).toBeUndefined();
  const semantic = streamText({
    model: fixtureModel(),
    prompt: "synthetic",
    maxRetries: 0,
  });
  await semantic.text;
  const enriched = enrichUsageWithProviderCache(
    await semantic.usage,
    await semantic.providerMetadata,
  );
  expect(extractReportedCacheWriteTokens(enriched)).toBeUndefined();
  expect(enriched?.inputTokens).toBe(12000);
});

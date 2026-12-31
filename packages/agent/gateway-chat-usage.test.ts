import { expect, test } from "bun:test";
import { generateText, streamText } from "ai";
import { sharedProvider } from "./models";
import { enrichUsageWithProviderCache } from "./usage";

const cases = [
  {
    name: "canonical",
    raw: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
    input: 100,
    output: 5,
    read: 0,
  },
  {
    name: "explicit zeros",
    raw: { prompt_tokens: 0, completion_tokens: 0 },
    input: 0,
    output: 0,
    read: 0,
  },
  {
    name: "snake alias and cache",
    raw: {
      input_tokens: 100,
      output_tokens: 5,
      total_tokens: 105,
      prompt_cache_hit_tokens: 80,
    },
    input: 100,
    output: 5,
    read: 80,
  },
  {
    name: "camel aliases and verified aggregate",
    raw: {
      promptTokenCount: 100,
      candidatesTokenCount: 5,
      totalTokenCount: 105,
    },
    input: 100,
    output: 5,
    read: undefined,
  },
  {
    name: "only canonical output",
    raw: { completion_tokens: 5 },
    input: undefined,
    output: 5,
  },
  { name: "empty receipt", raw: {}, input: undefined, output: undefined },
  {
    name: "cache only receipt",
    raw: { prompt_cache_hit_tokens: 80 },
    input: undefined,
    output: undefined,
  },
  {
    name: "alias missing total",
    raw: { input_tokens: 100, output_tokens: 5 },
    input: undefined,
    output: undefined,
  },
  {
    name: "alias bad total",
    raw: { input_tokens: 100, output_tokens: 5, total_tokens: 99 },
    input: undefined,
    output: undefined,
  },
  {
    name: "alias negative",
    raw: { input_tokens: -1, output_tokens: 5, total_tokens: 4 },
    input: undefined,
    output: undefined,
  },
  {
    name: "alias conflict",
    raw: {
      input_tokens: 100,
      output_tokens: 5,
      total_tokens: 105,
      promptTokenCount: 90,
      candidatesTokenCount: 5,
      totalTokenCount: 95,
    },
    input: undefined,
    output: undefined,
  },
  {
    name: "canonical preserves contract precedence",
    raw: {
      prompt_tokens: 100,
      completion_tokens: 5,
      input_tokens: 99,
      output_tokens: 9,
      total_tokens: 108,
    },
    input: 100,
    output: 5,
    read: 0,
  },
  {
    name: "invalid canonical cannot be masked",
    raw: {
      prompt_tokens: -1,
      input_tokens: 100,
      output_tokens: 5,
      total_tokens: 105,
    },
    input: -1,
    output: undefined,
  },
  {
    name: "native additive cache ambiguous",
    raw: {
      input_tokens: 100,
      output_tokens: 5,
      total_tokens: 105,
      cache_read_input_tokens: 80,
    },
    input: undefined,
    output: undefined,
  },
  ...[
    { cacheReadInputTokens: 80 },
    { cacheCreationInputTokens: 80 },
    { cacheWriteInputTokens: 80 },
    { cache_write_input_tokens: 80 },
    { cacheReadInputTokens: 0 },
    { prompt_cache_hit_tokens: 20, cacheCreationInputTokens: 60 },
    {
      cache_creation: {
        ephemeral_5m_input_tokens: 80,
        ephemeral_1h_input_tokens: 0,
      },
    },
    { input_tokens_details: { cacheReadInputTokens: 80 } },
    { inputTokensDetails: { cacheCreationInputTokens: 80 } },
  ].map((ambiguous, index) => ({
    name: `additive cache alias ambiguity ${index}`,
    raw: {
      input_tokens: 100,
      output_tokens: 5,
      total_tokens: 105,
      ...ambiguous,
    },
    input: undefined,
    output: undefined,
  })),
  ...[
    { prompt_tokens_details: { cached_tokens: 180 } },
    { input_tokens_details: { cache_write_tokens: 180 } },
    { prompt_tokens_details: { cached_tokens: 70, cache_write_tokens: 40 } },
    { prompt_tokens_details: { cached_tokens: -1 } },
    { cache_read_tokens: "80" },
    { prompt_tokens_details: { cached_tokens: 20 }, cacheReadTokens: 80 },
    { cache_write_tokens: 20, cacheWriteTokens: 80 },
    { output_tokens_details: { reasoning_tokens: 6 } },
    { input_tokens_details: "bad" },
    {
      cache_write_tokens: 20,
      cache_write_tokens_details: { ttl_30m_tokens: 15, ttl_12h_tokens: 15 },
    },
    { cache_write_tokens_details: { ttl_30m_tokens: 70 } },
    { cache_write_tokens_details: { ttl_30m_tokens: 70, ttl_12h_tokens: 70 } },
    {
      cache_write_tokens_details: { ttl_30m_tokens: 40, ttl_12h_tokens: 20 },
      input_tokens_details: {
        cache_write_tokens_details: { ttl_30m_tokens: 20, ttl_12h_tokens: 40 },
      },
    },
  ].map((ambiguous, index) => ({
    name: `invalid or mixed cache/usage partition ${index}`,
    raw: {
      input_tokens: 100,
      output_tokens: 5,
      total_tokens: 105,
      ...ambiguous,
    },
    input: undefined,
    output: undefined,
  })),
  {
    name: "valid bounded alias cache read and write with exact TTLs",
    raw: {
      input_tokens: 100,
      output_tokens: 5,
      total_tokens: 105,
      prompt_cache_hit_tokens: 60,
      cache_write_tokens: 30,
      cache_write_tokens_details: { ttl_30m_tokens: 20, ttl_12h_tokens: 10 },
    },
    input: 100,
    output: 5,
    read: 60,
    write: 30,
  },
  {
    name: "alias explicit zero with complete zero TTLs",
    raw: {
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      cache_write_tokens: 0,
      cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 0 },
    },
    input: 0,
    output: 0,
    read: 0,
    write: 0,
  },
  {
    name: "snake pair with inconsistent camel aggregate only",
    raw: {
      input_tokens: 100,
      output_tokens: 5,
      total_tokens: 105,
      totalTokenCount: 205,
    },
    input: undefined,
    output: undefined,
  },
  {
    name: "camel pair with inconsistent snake aggregate only",
    raw: {
      promptTokenCount: 100,
      candidatesTokenCount: 5,
      totalTokenCount: 105,
      total_tokens: 205,
    },
    input: undefined,
    output: undefined,
  },
  {
    name: "matching redundant aggregate only",
    raw: {
      input_tokens: 100,
      output_tokens: 5,
      total_tokens: 105,
      totalTokenCount: 105,
    },
    input: 100,
    output: 5,
    read: undefined,
  },
  {
    name: "canonical totals survive native-named cache evidence",
    raw: {
      prompt_tokens: 100,
      completion_tokens: 5,
      total_tokens: 105,
      cacheReadInputTokens: 80,
    },
    input: 100,
    output: 5,
    read: 80,
  },
  {
    name: "native separate thoughts ambiguous",
    raw: {
      promptTokenCount: 100,
      candidatesTokenCount: 5,
      totalTokenCount: 105,
      thoughtsTokenCount: 2,
    },
    input: undefined,
    output: undefined,
  },
  {
    name: "no usage frame",
    raw: undefined,
    input: undefined,
    output: undefined,
  },
] as const;

for (const fixture of cases) {
  for (const mode of ["stream", "nonstream"] as const) {
    test(`actual shared OpenAI-compatible ${mode} usage: ${fixture.name}`, async () => {
      const originalFetch = globalThis.fetch;
      const modelId = "deepseek-v4.1-flash-1214";
      const envelope = { id: "fixture", created: 1, model: modelId };
      const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
      const body =
        frame({
          ...envelope,
          choices: [
            { index: 0, delta: { content: "ok" }, finish_reason: null },
          ],
        }) +
        frame({
          ...envelope,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        }) +
        (fixture.raw === undefined
          ? ""
          : frame({ ...envelope, choices: [], usage: fixture.raw })) +
        "data: [DONE]\n\n";
      let calls = 0;
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0]) => {
        expect(String(url)).toBe("https://fixture.invalid/v1/chat/completions");
        calls++;
        return mode === "stream"
          ? new Response(body, {
              headers: { "content-type": "text/event-stream" },
            })
          : Response.json({
              ...envelope,
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "ok" },
                  finish_reason: "stop",
                },
              ],
              usage: fixture.raw,
            });
      }) as unknown as typeof fetch;
      try {
        const model = sharedProvider(modelId, {
          protocol: "openai-chat",
          config: {
            baseURL: "https://fixture.invalid/v1",
            apiKey: "fixture-only-key",
          },
        });
        const result =
          mode === "stream"
            ? streamText({ model, prompt: "fixture", maxRetries: 0 })
            : await generateText({ model, prompt: "fixture", maxRetries: 0 });
        expect(await result.text).toBe("ok");
        const [step] = await result.steps;
        if (!step) throw new Error("Missing fixture model step");
        const enriched = enrichUsageWithProviderCache(
          step.usage,
          step.providerMetadata,
        );
        expect(calls).toBe(1);
        expect(enriched?.inputTokens).toBe(fixture.input);
        expect(enriched?.outputTokens).toBe(fixture.output);
        if ("read" in fixture)
          expect(enriched?.inputTokenDetails.cacheReadTokens).toBe(
            fixture.read,
          );
        if ("write" in fixture)
          expect(enriched?.inputTokenDetails.cacheWriteTokens).toBe(
            fixture.write,
          );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }
}

test.each([
  {
    name: "prior cache receipt omitted from final alias",
    prior: {
      input_tokens: 100,
      output_tokens: 1,
      total_tokens: 101,
      prompt_cache_hit_tokens: 80,
    },
    final: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
    finish: "stop",
    input: undefined,
    output: undefined,
  },
  {
    name: "prior cache receipt restated in final alias",
    prior: {
      input_tokens: 100,
      output_tokens: 1,
      total_tokens: 101,
      prompt_cache_hit_tokens: 80,
    },
    final: {
      input_tokens: 100,
      output_tokens: 5,
      total_tokens: 105,
      prompt_cache_hit_tokens: 80,
    },
    finish: "stop",
    input: 100,
    output: 5,
  },
  {
    name: "prior cache write conflicts with final alias",
    prior: {
      input_tokens: 100,
      output_tokens: 1,
      total_tokens: 101,
      cache_write_tokens: 80,
    },
    final: {
      input_tokens: 100,
      output_tokens: 5,
      total_tokens: 105,
      cache_write_tokens: 20,
    },
    finish: "stop",
    input: undefined,
    output: undefined,
  },
  {
    name: "canonical keeps prior cache evidence",
    prior: {
      prompt_tokens: 100,
      completion_tokens: 1,
      total_tokens: 101,
      prompt_cache_hit_tokens: 80,
    },
    final: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
    finish: "stop",
    input: 100,
    output: 5,
  },
  {
    name: "alias without terminal finish reason",
    prior: undefined,
    final: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
    finish: undefined,
    input: undefined,
    output: undefined,
  },
])("actual cumulative alias stream $name", async (fixture) => {
  const originalFetch = globalThis.fetch;
  const id = "deepseek-v4.1-flash-1214";
  const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
  const envelope = { id: "fixture", created: 1, model: id };
  const body =
    frame({
      ...envelope,
      choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }],
    }) +
    (fixture.prior
      ? frame({ ...envelope, choices: [], usage: fixture.prior })
      : "") +
    (fixture.finish
      ? frame({
          ...envelope,
          choices: [{ index: 0, delta: {}, finish_reason: fixture.finish }],
        })
      : "") +
    frame({ ...envelope, choices: [], usage: fixture.final }) +
    (fixture.finish ? "data: [DONE]\n\n" : "");
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(body, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as unknown as typeof fetch;
  try {
    const model = sharedProvider(id, {
      protocol: "openai-chat",
      config: {
        baseURL: "https://fixture.invalid/v1",
        apiKey: "fixture-only-key",
      },
    });
    // The middleware can inspect raw frames without exposing them by default.
    const result = streamText({ model, prompt: "fixture", maxRetries: 0 });
    let rawParts = 0;
    for await (const part of result.fullStream)
      if (part.type === "raw") rawParts++;
    expect(rawParts).toBe(0);
    const [step] = await result.steps;
    if (!step) throw new Error("Missing fixture model step");
    expect(step.usage.inputTokens).toBe(fixture.input);
    expect(step.usage.outputTokens).toBe(fixture.output);
    expect(calls).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

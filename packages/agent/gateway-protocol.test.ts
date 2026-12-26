import { describe, expect, test } from "bun:test";
import { generateText } from "ai";
import { getProviderOptionsForModel, sharedProvider } from "./models";
import { resolveGatewayProtocol } from "./gateway-protocol";

describe("gateway catalog protocol selection", () => {
  const affected = [
    "gemini-helium",
    "claude-opus-5-5",
    "claude-haiku-5-5",
    "muse-ember",
    "gpt-6-luna",
    "mistral-5-0-flash",
  ];
  test("all live conifer aliases use only the advertised chat protocol", () => {
    for (const modelId of affected)
      expect(resolveGatewayProtocol(modelId, ["openai-chat"])).toBe(
        "openai-chat",
      );
    expect(
      resolveGatewayProtocol("claude-opus-5-5", [
        "openai-chat",
        "anthropic-messages",
      ]),
    ).toBe("anthropic-messages");
    expect(
      resolveGatewayProtocol("gemini-helium", [
        "openai-chat",
        "gemini-generate",
      ]),
    ).toBe("gemini-generate");
    expect(resolveGatewayProtocol("gpt-6-luna", ["openai-responses"])).toBe(
      "openai-responses",
    );
    expect(() =>
      resolveGatewayProtocol("claude-opus-5-5", ["unknown"]),
    ).toThrow("no supported");
    expect(() => resolveGatewayProtocol("claude-opus-5-5", [])).toThrow(
      "no supported",
    );
    expect(resolveGatewayProtocol("claude-opus-5-5")).toBe(
      "anthropic-messages",
    );
  });
  test("native provider defaults do not follow model aliases into chat protocol", () => {
    expect(
      getProviderOptionsForModel(
        "claude-opus-5-5",
        undefined,
        undefined,
        "openai-chat",
      ),
    ).toEqual({});
    expect(
      getProviderOptionsForModel(
        "gemini-helium",
        undefined,
        undefined,
        "openai-chat",
      ),
    ).toEqual({});
    expect(
      getProviderOptionsForModel(
        "mistral-5-0-flash",
        undefined,
        "chat-test",
        "openai-chat",
        "conifer",
      ),
    ).toEqual({ openai: { user: "chat-test" } });
    expect(
      getProviderOptionsForModel(
        "gpt-6-luna",
        undefined,
        "chat-test",
        "openai-chat",
        "conifer",
      ),
    ).toEqual({ openai: { user: "chat-test", promptCacheKey: "chat-test" } });
  });
  test("actual SDK requests use chat URL, Mistral omits unsupported option, other model preserves affinity", async () => {
    const hits: Array<{ path: string; body: Record<string, unknown> }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as Record<string, unknown>;
        hits.push({ path: new URL(req.url).pathname, body });
        if (body.model === "mistral-5-0-flash" && "promptCacheKey" in body)
          return new Response("unsupported", { status: 400 });
        return Response.json({
          id: "mock",
          object: "chat.completion",
          created: 1,
          model: body.model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      },
    });
    try {
      for (const modelId of affected) {
        const model = sharedProvider(modelId, {
          config: {
            baseURL: `http://127.0.0.1:${server.port}/v1`,
            apiKey: "fake",
          },
          protocol: resolveGatewayProtocol(modelId, ["openai-chat"]),
          ownedBy: "conifer",
          promptCacheKey: "chat-test",
        });
        expect(
          (await generateText({ model, prompt: "test", maxRetries: 0 })).text,
        ).toBe("ok");
      }
      expect(hits).toHaveLength(6);
      expect(hits.every((hit) => hit.path === "/v1/chat/completions")).toBe(
        true,
      );
      expect(hits.at(-1)?.body.promptCacheKey).toBeUndefined();
      expect(hits.at(-1)?.body.user).toBe("chat-test");
      expect(hits[4]?.body.promptCacheKey).toBe("chat-test");
    } finally {
      server.stop(true);
    }
  });
});

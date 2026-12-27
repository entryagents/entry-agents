import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as realAgentModule from "@entry-agents/agent";
import * as realAiModule from "ai";
import * as realSessionGetServerSession from "@/lib/session/get-server-session";

const actualGenerateText = realAiModule.generateText;
const actualSharedProvider = realAgentModule.sharedProvider;
const originalFetch = globalThis.fetch;
const resolvedModelIds: string[] = [];
let wireModel: ReturnType<typeof actualSharedProvider> | undefined;
let configuredTitleModel: string | null = null;
afterEach(() => {
  globalThis.fetch = originalFetch;
  wireModel = undefined;
  configuredTitleModel = null;
  resolvedModelIds.length = 0;
});

mock.module("server-only", () => ({}));
mock.module("@/lib/db/platform-settings", () => ({
  getTitleModelId: async () => configuredTitleModel,
}));
mock.module("@/lib/models-with-context", () => ({
  resolveLatestGatewayModelId: async () => "latest-gateway-model",
  resolveGatewayModel: async (modelId: string) => {
    resolvedModelIds.push(modelId);
    return wireModel ?? modelId;
  },
}));

const generateTextCalls: Array<{
  prompt: string;
  model: string;
  hasAbortSignal: boolean;
  maxOutputTokens?: number;
}> = [];

let currentSession: { user: { id: string } } | null = {
  user: { id: "user-1" },
};

let generateTextResult: { text: string; finishReason: string } | Error = {
  text: "Generated session title",
  finishReason: "stop",
};

mock.module("ai", () => ({
  ...realAiModule,
  generateText: async (input: Parameters<typeof actualGenerateText>[0]) => {
    if (wireModel) return actualGenerateText(input);
    generateTextCalls.push({
      prompt: String(input.prompt),
      model: String(input.model),
      hasAbortSignal: input.abortSignal instanceof AbortSignal,
      maxOutputTokens: input.maxOutputTokens,
    });

    if (generateTextResult instanceof Error) {
      throw generateTextResult;
    }

    return generateTextResult;
  },
}));

// route.ts's `gateway` comes from "@entry-agents/agent" (it's
// packages/agent/models.ts's sharedProvider re-export), not from "ai"
// -- mocking "ai".gateway alone never touches the function route.ts
// actually calls, and the real one needs GATEWAY_BASE_URL/GATEWAY_API_KEY
// env vars this test doesn't set.
mock.module("@entry-agents/agent", () => ({
  ...realAgentModule,
  gateway: (modelId: string) => modelId,
}));

mock.module("@/lib/session/get-server-session", () => ({
  ...realSessionGetServerSession,
  getServerSession: async () => currentSession,
}));

const routeModulePromise = import("./route");

function createJsonRequest(body: unknown): Request {
  return new Request("http://localhost/api/generate-title", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("/api/generate-title", () => {
  beforeEach(() => {
    currentSession = { user: { id: "user-1" } };
    generateTextResult = {
      text: "Generated session title",
      finishReason: "stop",
    };
    generateTextCalls.length = 0;
  });

  test("returns 401 when user is not authenticated", async () => {
    currentSession = null;
    const { POST } = await routeModulePromise;

    const response = await POST(createJsonRequest({ message: "hello" }));
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(401);
    expect(body.error).toBe("Not authenticated");
  });

  test("returns 400 for invalid JSON", async () => {
    const { POST } = await routeModulePromise;

    const response = await POST(
      new Request("http://localhost/api/generate-title", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
      }),
    );
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(400);
    expect(body.error).toBe("Invalid JSON body");
  });

  test("returns 400 when message is missing or blank", async () => {
    const { POST } = await routeModulePromise;

    const missingResponse = await POST(createJsonRequest({}));
    const missingBody = (await missingResponse.json()) as { error: string };

    expect(missingResponse.status).toBe(400);
    expect(missingBody.error).toBe("Missing required field: message");

    const blankResponse = await POST(createJsonRequest({ message: "   " }));
    const blankBody = (await blankResponse.json()) as { error: string };

    expect(blankResponse.status).toBe(400);
    expect(blankBody.error).toBe("Missing required field: message");
  });

  test("returns generated title when request is valid", async () => {
    generateTextResult = {
      text: "  Fix API Validation\nIgnore this line",
      finishReason: "stop",
    };

    const { POST } = await routeModulePromise;

    const response = await POST(
      createJsonRequest({ message: "  hello world  " }),
    );
    const body = (await response.json()) as { title: string };

    expect(response.status).toBe(200);
    expect(body.title).toBe("Fix API Validation");
    expect(generateTextCalls).toHaveLength(1);
    expect(generateTextCalls[0]?.prompt).toContain("hello world");
    // Owner request 2026-09-13: titles go through the cheap fast
    // qwen3.8-flash model (api.b.ai via gateway), NOT the app default
    // -- and always with a hard abort signal so a hung upstream call
    // can never pin a serverless slot.
    expect(generateTextCalls[0]?.model).toBe("latest-gateway-model");
    expect(generateTextCalls[0]?.hasAbortSignal).toBe(true);
    expect(generateTextCalls[0]?.maxOutputTokens).toBe(128);
  });

  test.each([
    { text: "  ", finishReason: "stop" },
    { text: "...", finishReason: "stop" },
    { text: "Partial result", finishReason: "content-filter" },
  ])("falls back for unusable title %j", async (output) => {
    generateTextResult = output;
    const { generateSessionTitle } = await routeModulePromise;
    expect(await generateSessionTitle("hello")).toBe("Hello");
  });

  test("falls back to clean prompt title when model title generation fails", async () => {
    generateTextResult = new Error("failed");
    const { POST } = await routeModulePromise;

    const response = await POST(createJsonRequest({ message: "hello" }));
    const body = (await response.json()) as { title: string };

    expect(response.status).toBe(200);
    expect(body.title).toBe("Hello");
  });
});

const wireFixtures = [
  {
    protocol: "openai-chat",
    modelId: "fixture-chat",
    endpoint: "/v1/chat/completions",
    cap: (body: Record<string, unknown>) => body.max_tokens,
    response: (text: string, incomplete: boolean) => ({
      id: "fixture-id",
      object: "chat.completion",
      created: 1,
      model: "fixture-chat",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: text },
          finish_reason: incomplete ? "length" : "stop",
        },
      ],
      usage: { prompt_tokens: 25, completion_tokens: 4, total_tokens: 29 },
    }),
  },
  {
    protocol: "openai-responses",
    modelId: "fixture-responses",
    endpoint: "/v1/responses",
    cap: (body: Record<string, unknown>) => body.max_output_tokens,
    response: (text: string, incomplete: boolean) => ({
      id: "resp_fixture",
      object: "response",
      created_at: 1,
      model: "fixture-responses",
      status: incomplete ? "incomplete" : "completed",
      incomplete_details: incomplete ? { reason: "max_output_tokens" } : null,
      output: [
        {
          id: "msg_fixture",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text, annotations: [] }],
        },
      ],
      usage: {
        input_tokens: 25,
        output_tokens: 4,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    }),
  },
  {
    protocol: "anthropic-messages",
    modelId: "claude-fixture",
    endpoint: "/v1/messages",
    cap: (body: Record<string, unknown>) => body.max_tokens,
    response: (text: string, incomplete: boolean) => ({
      id: "fixture-id",
      type: "message",
      role: "assistant",
      model: "claude-fixture",
      content: [{ type: "text", text }],
      stop_reason: incomplete ? "max_tokens" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 25, output_tokens: 4 },
    }),
  },
  {
    protocol: "gemini-generate",
    modelId: "gemini-fixture",
    endpoint: "/v1beta/models/gemini-fixture:generateContent",
    cap: (body: Record<string, unknown>) =>
      (body.generationConfig as Record<string, unknown>)?.maxOutputTokens,
    response: (text: string, incomplete: boolean) => ({
      candidates: [
        {
          content: { role: "model", parts: [{ text }] },
          finishReason: incomplete ? "MAX_TOKENS" : "STOP",
        },
      ],
      usageMetadata: {
        promptTokenCount: 25,
        candidatesTokenCount: 4,
        totalTokenCount: 29,
      },
    }),
  },
] as const;

describe("title output cap on actual pinned SDK gateway wire", () => {
  test.each(
    wireFixtures.flatMap((fixture) =>
      [false, true].map(
        (incomplete) =>
          [
            `${fixture.protocol}: ${incomplete ? "truncated fallback" : "completed title"}`,
            fixture,
            incomplete,
          ] as const,
      ),
    ),
  )("%s", async (_name, fixture, incomplete) => {
    configuredTitleModel = fixture.modelId;
    wireModel = actualSharedProvider(fixture.modelId, {
      protocol: fixture.protocol,
      config: {
        baseURL: "https://fixture.invalid/v1",
        apiKey: "synthetic",
      },
    });
    const requests: Record<string, unknown>[] = [];
    globalThis.fetch = Object.assign(
      async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        expect(String(url)).toBe("https://fixture.invalid" + fixture.endpoint);
        requests.push(JSON.parse(String(init?.body)));
        return Response.json(
          fixture.response("Fix API Validation", incomplete),
        );
      },
      { preconnect: () => {} },
    );
    const { generateSessionTitle } = await routeModulePromise;
    const title = await generateSessionTitle("hello");
    expect(requests).toHaveLength(1);
    expect(resolvedModelIds).toEqual([fixture.modelId]);
    expect(requests[0]!.anthropic).toBeUndefined();
    expect(fixture.cap(requests[0]!)).toBe(128);
    if (fixture.protocol === "anthropic-messages") {
      expect(requests[0]!.thinking).toBeUndefined();
    }
    expect(title).toBe(incomplete ? "Hello" : "Fix API Validation");
  });
});

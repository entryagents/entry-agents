import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { LanguageModelUsage } from "ai";
import type { WebAgentUIMessage } from "@/app/types";
import { addLanguageModelUsage } from "./usage-utils";
import * as realDbSessions from "@/lib/db/sessions";
import * as realDbUsage from "@/lib/db/usage";
import * as realDbWorkflowRuns from "@/lib/db/workflow-runs";

function makeUsage(
  partial: Partial<LanguageModelUsage> &
    Pick<LanguageModelUsage, "inputTokens" | "outputTokens" | "totalTokens">,
): LanguageModelUsage {
  return {
    cachedInputTokens: 0,
    reasoningTokens: 0,
    inputTokenDetails: undefined,
    outputTokenDetails: undefined,
    ...partial,
  } as LanguageModelUsage;
}

function makeAssistantMessage(
  overrides?: Partial<WebAgentUIMessage>,
): WebAgentUIMessage {
  return {
    id: "msg-2",
    role: "assistant",
    parts: [{ type: "text", text: "Response" }],
    ...overrides,
  } as WebAgentUIMessage;
}

const spies = {
  recordUsage: mock(() => Promise.resolve()),
  recordWorkflowRun: mock(() => Promise.resolve()),
  collectTaskToolUsageEvents: mock(
    (_message?: unknown) =>
      [] as Array<{
        modelId?: string;
        toolCallId?: string;
        usage: LanguageModelUsage;
      }>,
  ),
  sumLanguageModelUsage: mock(
    (a: LanguageModelUsage | undefined, b: LanguageModelUsage) =>
      a ? addLanguageModelUsage(a, b) : b,
  ),
};

mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  claimChatActiveStreamId: mock(() => Promise.resolve(true)),
  compareAndSetChatActiveStreamId: mock(() => Promise.resolve(true)),
  createChatMessageIfNotExists: mock(() => Promise.resolve(undefined)),
  touchChat: mock(() => Promise.resolve()),
  updateChat: mock(() => Promise.resolve()),
  updateSession: mock(() => Promise.resolve()),
  isFirstChatMessage: mock(() => Promise.resolve(false)),
  upsertChatMessageScoped: mock(() => Promise.resolve({ status: "inserted" })),
  updateChatAssistantActivity: mock(() => Promise.resolve()),
}));

mock.module("@/lib/sandbox/lifecycle", () => ({
  buildActiveLifecycleUpdate: mock(() => ({})),
  buildLifecycleActivityUpdate: mock(() => ({})),
}));

mock.module("@/lib/db/usage", () => ({
  ...realDbUsage,
  recordUsage: spies.recordUsage,
}));

mock.module("@/lib/db/workflow-runs", () => ({
  ...realDbWorkflowRuns,
  recordWorkflowRun: spies.recordWorkflowRun,
}));

mock.module("@entry-agents/agent", () => ({
  collectTaskToolUsageEvents: spies.collectTaskToolUsageEvents,
  sumLanguageModelUsage: spies.sumLanguageModelUsage,
}));

// Added later (per-user billing-turn lock, released at end of every
// turn) -- chat-post-finish.ts imports this for real now but this test
// file predated that and never mocked it, so any import of the module
// under test dragged in the real "server-only"-guarded DB client.
mock.module("@/lib/billing/credit-ledger", () => ({
  releaseUserBillingTurn: mock(() => Promise.resolve()),
  debitUsage: mock(() => Promise.resolve(0)),
  recordBillableUsage: mock(() =>
    Promise.resolve({ balanceCents: 100, chargedCents: 0, duplicate: false }),
  ),
  heartbeatUserBillingTurn: mock(() => Promise.resolve(true)),
  claimUserBillingTurn: mock(() => Promise.resolve(true)),
}));

// fetchAvailableLanguageModels() is already wrapped in a .catch(() =>
// []) at the call site in chat-post-finish.ts, so leaving this real
// would just be harmless-but-noisy (same GATEWAY_BASE_URL/API_KEY gap
// as models-with-context.ts elsewhere) -- mocked directly for a clean
// test run.
mock.module("@/lib/models-with-context", () => ({
  fetchAvailableLanguageModels: mock(() => Promise.resolve([])),
  // chat-post-finish.ts switched its billing-catalog lookup to the
  // unfiltered pricing catalog on 2026-09-15.
  fetchModelCostCatalog: mock(() =>
    Promise.resolve([
      {
        id: "anthropic/claude-haiku",
        cost: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
      },
    ]),
  ),
}));

const { recordWorkflowUsage } = await import("./chat-post-finish");

beforeEach(() => {
  Object.values(spies).forEach((spy) => spy.mockClear());
});

describe("recordWorkflowUsage", () => {
  test("records main agent usage", async () => {
    const usage = makeUsage({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      cachedInputTokens: 10,
    });

    await recordWorkflowUsage("user-1", "gpt-4", usage, makeAssistantMessage());

    expect(spies.recordUsage).toHaveBeenCalledTimes(1);
    const calls = spies.recordUsage.mock.calls as unknown[][];
    expect(calls[0][0]).toBe("user-1");
    expect(calls[0][1]).toMatchObject({
      source: "web",
      agentType: "main",
      model: "gpt-4",
    });
  });

  test("records provider-reported cache writes as prompt detail, priced once", async () => {
    const usage = makeUsage({
      inputTokens: 2257,
      outputTokens: 4,
      totalTokens: 2261,
      inputTokenDetails: {
        noCacheTokens: 13,
        cacheReadTokens: 0,
        cacheWriteTokens: 2244,
      },
    });
    await recordWorkflowUsage(
      "user-1",
      "anthropic/claude-haiku",
      usage,
      makeAssistantMessage(),
    );
    expect((spies.recordUsage.mock.calls as unknown[][])[0][1]).toMatchObject({
      usage: {
        inputTokens: 2257,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 2244,
        outputTokens: 4,
      },
    });
    const row = (spies.recordUsage.mock.calls as unknown[][])[0][1] as {
      usage: { costUsd: number };
    };
    expect(row.usage.costUsd).toBeCloseTo(
      (13 + 2244 * 1.25 + 4 * 5) / 1_000_000,
      9,
    );
  });
  test("records unknown rather than inventing cache-write evidence", async () => {
    for (const write of [undefined, -1, Infinity, 500]) {
      const usage = makeUsage({
        inputTokens: 100,
        outputTokens: 4,
        totalTokens: 104,
        inputTokenDetails: {
          noCacheTokens: undefined,
          cacheReadTokens: 20,
          cacheWriteTokens: write,
        },
      });
      await recordWorkflowUsage(
        "user-1",
        "gpt-4",
        usage,
        makeAssistantMessage(),
      );
    }
    for (const call of spies.recordUsage.mock.calls as unknown[][]) {
      expect(call[1]).toMatchObject({
        usage: {
          inputTokens: 100,
          cachedInputTokens: 20,
          cacheWriteInputTokens: null,
        },
      });
    }
  });
  test("preserves explicit normalized zero independently from missing receipts", async () => {
    const usage = makeUsage({
      inputTokens: 100,
      outputTokens: 4,
      totalTokens: 104,
      inputTokenDetails: {
        noCacheTokens: 80,
        cacheReadTokens: 20,
        cacheWriteTokens: 0,
      },
    });
    await recordWorkflowUsage("user-1", "gpt-4", usage, makeAssistantMessage());
    expect((spies.recordUsage.mock.calls as unknown[][])[0][1]).toMatchObject({
      usage: {
        inputTokens: 100,
        cachedInputTokens: 20,
        cacheWriteInputTokens: 0,
      },
    });
  });
  test("preserves a subagent's cache-write receipt alongside cache reads", async () => {
    spies.collectTaskToolUsageEvents.mockReturnValueOnce([
      {
        modelId: "anthropic/claude-haiku",
        toolCallId: "sub-1",
        usage: makeUsage({
          inputTokens: 100,
          outputTokens: 5,
          totalTokens: 105,
          inputTokenDetails: {
            noCacheTokens: 20,
            cacheReadTokens: 30,
            cacheWriteTokens: 50,
          },
        }),
      },
    ]);
    await recordWorkflowUsage(
      "user-1",
      undefined,
      undefined,
      makeAssistantMessage(),
    );
    expect((spies.recordUsage.mock.calls as unknown[][])[0][1]).toMatchObject({
      agentType: "subagent",
      usage: {
        inputTokens: 100,
        cachedInputTokens: 30,
        cacheWriteInputTokens: 50,
        outputTokens: 5,
      },
    });
  });
  test("aggregates subagent cache-write receipts by model without duplicate input", async () => {
    spies.collectTaskToolUsageEvents.mockReturnValueOnce([
      {
        modelId: "anthropic/claude-haiku",
        toolCallId: "sub-a",
        usage: makeUsage({
          inputTokens: 100,
          outputTokens: 5,
          totalTokens: 105,
          inputTokenDetails: {
            noCacheTokens: 20,
            cacheReadTokens: 30,
            cacheWriteTokens: 50,
          },
        }),
      },
      {
        modelId: "anthropic/claude-haiku",
        toolCallId: "sub-b",
        usage: makeUsage({
          inputTokens: 200,
          outputTokens: 2,
          totalTokens: 202,
          inputTokenDetails: {
            noCacheTokens: 100,
            cacheReadTokens: 80,
            cacheWriteTokens: 20,
          },
        }),
      },
      {
        modelId: "anthropic/claude-haiku",
        toolCallId: "sub-c",
        usage: makeUsage({
          inputTokens: 30,
          outputTokens: 1,
          totalTokens: 31,
        }),
      },
    ]);
    await recordWorkflowUsage(
      "user-1",
      undefined,
      undefined,
      makeAssistantMessage(),
    );
    expect((spies.recordUsage.mock.calls as unknown[][])[0][1]).toMatchObject({
      agentType: "subagent",
      toolCallCount: 3,
      usage: {
        inputTokens: 330,
        cachedInputTokens: 110,
        cacheWriteInputTokens: 70,
        outputTokens: 8,
      },
    });
  });
  test("records workflow run timing when provided", async () => {
    await recordWorkflowUsage(
      "user-1",
      "gpt-4",
      undefined,
      makeAssistantMessage(),
      undefined,
      {
        workflowRunId: "wrun-1",
        chatId: "chat-1",
        sessionId: "session-1",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:05.000Z",
        totalDurationMs: 5000,
        stepTimings: [
          {
            stepNumber: 1,
            startedAt: "2026-01-01T00:00:00.000Z",
            finishedAt: "2026-01-01T00:00:02.000Z",
            durationMs: 2000,
            finishReason: "tool-calls",
            rawFinishReason: "provider_tool_use",
          },
          {
            stepNumber: 2,
            startedAt: "2026-01-01T00:00:02.000Z",
            finishedAt: "2026-01-01T00:00:05.000Z",
            durationMs: 3000,
            finishReason: "stop",
            rawFinishReason: "provider_stop",
          },
        ],
      },
    );

    expect(spies.recordWorkflowRun).toHaveBeenCalledTimes(1);
    const calls = spies.recordWorkflowRun.mock.calls as unknown[][];
    expect(calls[0][0]).toMatchObject({
      id: "wrun-1",
      chatId: "chat-1",
      sessionId: "session-1",
      userId: "user-1",
      modelId: "gpt-4",
      status: "completed",
      totalDurationMs: 5000,
      stepTimings: [
        expect.objectContaining({ stepNumber: 1, durationMs: 2000 }),
        expect.objectContaining({ stepNumber: 2, durationMs: 3000 }),
      ],
    });
  });

  test("continues recording usage when workflow run persistence fails", async () => {
    spies.recordWorkflowRun.mockImplementationOnce(() =>
      Promise.reject(new Error("workflow runs table missing")),
    );

    const usage = makeUsage({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    });

    await recordWorkflowUsage(
      "user-1",
      "gpt-4",
      usage,
      makeAssistantMessage(),
      undefined,
      {
        workflowRunId: "wrun-1",
        chatId: "chat-1",
        sessionId: "session-1",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:05.000Z",
        totalDurationMs: 5000,
        stepTimings: [],
      },
    );

    expect(spies.recordWorkflowRun).toHaveBeenCalledTimes(1);
    expect(spies.recordUsage).toHaveBeenCalledTimes(1);
    expect((spies.recordUsage.mock.calls as unknown[][])[0][1]).toMatchObject({
      agentType: "main",
      model: "gpt-4",
    });
  });

  test("skips main recording when totalUsage is undefined", async () => {
    await recordWorkflowUsage(
      "user-1",
      "gpt-4",
      undefined,
      makeAssistantMessage(),
    );

    expect(spies.recordUsage).not.toHaveBeenCalled();
  });

  test("records subagent usage grouped by model", async () => {
    const subEvents = [
      {
        modelId: "claude-3",
        toolCallId: "task-1",
        usage: makeUsage({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }),
      },
      {
        modelId: "claude-3",
        toolCallId: "task-2",
        usage: makeUsage({
          inputTokens: 20,
          outputTokens: 10,
          totalTokens: 30,
        }),
      },
      {
        modelId: "gpt-4",
        toolCallId: "task-3",
        usage: makeUsage({
          inputTokens: 30,
          outputTokens: 15,
          totalTokens: 45,
        }),
      },
    ];
    spies.collectTaskToolUsageEvents.mockReturnValueOnce(subEvents);

    const usage = makeUsage({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    });

    await recordWorkflowUsage("user-1", "gpt-4", usage, makeAssistantMessage());

    expect(spies.recordUsage).toHaveBeenCalledTimes(3);

    const calls = spies.recordUsage.mock.calls as unknown[][];
    const subCalls = calls.filter(
      (c) => (c[1] as { agentType: string }).agentType === "subagent",
    );
    expect(subCalls).toHaveLength(2);

    const models = subCalls.map((c) => (c[1] as { model: string }).model);
    expect(models.toSorted()).toEqual(["claude-3", "gpt-4"]);

    const claudeCall = subCalls.find(
      (c) => (c[1] as { model: string }).model === "claude-3",
    );
    const gptCall = subCalls.find(
      (c) => (c[1] as { model: string }).model === "gpt-4",
    );

    expect(claudeCall?.[1]).toMatchObject({
      toolCallCount: 2,
      usage: {
        inputTokens: 30,
        outputTokens: 15,
      },
    });
    expect(gptCall?.[1]).toMatchObject({
      toolCallCount: 1,
      usage: {
        inputTokens: 30,
        outputTokens: 15,
      },
    });
  });

  test("records only new subagent usage when continuing an existing assistant message", async () => {
    const previousMessage = makeAssistantMessage({ id: "msg-prev" });
    const responseMessage = makeAssistantMessage({ id: "msg-next" });

    const existingEvent = {
      modelId: "claude-3",
      toolCallId: "task-existing",
      usage: makeUsage({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }),
    };
    const newEvent = {
      modelId: "claude-3",
      toolCallId: "task-new",
      usage: makeUsage({ inputTokens: 7, outputTokens: 3, totalTokens: 10 }),
    };

    spies.collectTaskToolUsageEvents.mockImplementation((message?: unknown) => {
      const messageId = (message as { id?: string } | undefined)?.id;

      if (messageId === "msg-prev") {
        return [existingEvent];
      }

      if (messageId === "msg-next") {
        return [existingEvent, newEvent];
      }

      return [];
    });

    await recordWorkflowUsage(
      "user-1",
      "gpt-4",
      undefined,
      responseMessage,
      previousMessage,
    );

    expect(spies.recordUsage).toHaveBeenCalledTimes(1);
    const calls = spies.recordUsage.mock.calls as unknown[][];
    expect(calls[0][1]).toMatchObject({
      source: "web",
      agentType: "subagent",
      model: "claude-3",
      toolCallCount: 1,
      usage: {
        inputTokens: 7,
        outputTokens: 3,
      },
    });
  });

  test("falls back to main modelId when event has no modelId", async () => {
    spies.collectTaskToolUsageEvents.mockReturnValueOnce([
      {
        modelId: undefined,
        usage: makeUsage({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }),
      },
    ]);

    await recordWorkflowUsage(
      "user-1",
      "gpt-4",
      undefined,
      makeAssistantMessage(),
    );

    expect(spies.recordUsage).toHaveBeenCalledTimes(1);
    const calls = spies.recordUsage.mock.calls as unknown[][];
    expect((calls[0][1] as { model: string }).model).toBe("gpt-4");
  });

  test("does not throw on error", async () => {
    spies.recordUsage.mockImplementationOnce(() =>
      Promise.reject(new Error("Usage DB down")),
    );

    const usage = makeUsage({
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
    });

    await recordWorkflowUsage("user-1", "gpt-4", usage, makeAssistantMessage());
  });
});

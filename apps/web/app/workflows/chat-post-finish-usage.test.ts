import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { LanguageModelUsage } from "ai";
import type { WebAgentUIMessage } from "@/app/types";
import { addLanguageModelUsage } from "./usage-utils";
import * as realDbSessions from "@/lib/db/sessions";
import * as realDbUsage from "@/lib/db/usage";
import * as realDbWorkflowRuns from "@/lib/db/workflow-runs";
import { estimateModelUsageCost, type AvailableModelCost } from "@/lib/models";
const mixedCost: AvailableModelCost = {
  input: 1,
  output: 2,
  cache_read: 0.1,
  cache_write: 1.25,
  cache_write_5m: 1.25,
  cache_write_1h: 2,
  context_over_1k: {
    input: 3,
    output: 6,
    cache_read: 0.3,
    cache_write: 3.75,
    cache_write_5m: 3.75,
    cache_write_1h: 6,
  },
};
const mixedModel = "fixture/mixed-cost";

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
      { id: mixedModel, cost: mixedCost },
    ]),
  ),
}));

const recordTrainingExecution = mock(async (_input: unknown) => true);
mock.module("@/lib/model-routing/snap-training-store", () => ({
  recordOwnSnapExecutionObservation: recordTrainingExecution,
}));
const { recordWorkflowUsage } = await import("./chat-post-finish");

beforeEach(() => {
  Object.values(spies).forEach((spy) => spy.mockClear());
});

describe("recordWorkflowUsage", () => {
  test("actual terminal usage boundary projects only scoped native execution observations even without billable usage", async () => {
    recordTrainingExecution.mockClear();
    const message = makeAssistantMessage({
      parts: [{ type: "text", text: "RAW_PRIVATE_TASK" }],
      metadata: {
        stepBreakdown: [
          {
            stepNumber: 1,
            modelId: "fixture/model",
            toolCallNames: ["PRIVATE_TOOL_NAME"],
            finishReason: "stop",
            rawFinishReason: "RAW_PROVIDER_TEXT",
            usage: makeUsage({
              inputTokens: 100,
              outputTokens: 10,
              totalTokens: 110,
              inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 20 },
            } as LanguageModelUsage),
            cost: 0.002,
            gatewayRouteEvidence: {
              routeIdentity: "gre1_route_" + "a".repeat(64),
              revision: "gre1_rev_" + "b".repeat(64),
              tariffIdentity: "gre1_tariff_" + "c".repeat(64),
            },
          },
        ],
      },
    });
    const workflowRun = {
      workflowRunId: "run",
      chatId: "chat",
      sessionId: "session",
      status: "failed" as const,
      startedAt: "2026-12-30T00:00:00Z",
      finishedAt: "2026-12-30T00:00:01Z",
      totalDurationMs: 1000,
      stepTimings: [],
    };
    await recordWorkflowUsage(
      "owner",
      "fixture/model",
      undefined,
      message,
      undefined,
      workflowRun,
    );
    expect(recordTrainingExecution).not.toHaveBeenCalled();
    await recordWorkflowUsage(
      "owner",
      "fixture/model",
      undefined,
      message,
      undefined,
      {
        ...workflowRun,
        snapTrainingExecution: { userMessageId: "input", outcome: "failed" },
      },
    );
    expect(recordTrainingExecution).toHaveBeenCalledTimes(1);
    const call = recordTrainingExecution.mock.calls[0]?.[0];
    expect(call).toMatchObject({
      userId: "owner",
      chatId: "chat",
      sessionId: "session",
      userMessageId: "input",
      assistantMessageId: "msg-2",
      workflowRunId: "run",
      observation: {
        outcome: "failed",
        steps: [
          {
            modelId: "fixture/model",
            inputTokens: 100,
            outputTokens: 10,
            cacheReadTokens: 0,
            cacheWriteTokens: 20,
            cacheReadState: "zero_observed",
            estimatedCostMicros: 2000,
          },
        ],
      },
    });
    expect(JSON.stringify(call)).not.toContain("RAW_PRIVATE_TASK");
    expect(JSON.stringify(call)).not.toContain("PRIVATE_TOOL_NAME");
    expect(JSON.stringify(call)).not.toContain("RAW_PROVIDER_TEXT");
    expect(spies.recordWorkflowRun).toHaveBeenCalledTimes(2);
  });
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

function mixedStep(input: number, output: number, short: number, long: number) {
  const write = short + long;
  const usage = makeUsage({
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output,
    inputTokenDetails: {
      noCacheTokens: input - 100 - write,
      cacheReadTokens: 100,
      cacheWriteTokens: write,
    },
    raw: {
      input_tokens: input - 100 - write,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: write,
      cache_creation: {
        ephemeral_5m_input_tokens: short,
        ephemeral_1h_input_tokens: long,
      },
    },
  });
  const cost = estimateModelUsageCost(
    {
      inputTokens: input,
      outputTokens: output,
      cachedInputTokens: 100,
      cacheWriteInputTokens: write,
      cacheWriteDetails: { "5m": short, "1h": long },
    },
    mixedCost,
  )!;
  return { usage, cost };
}
function rowCost(): number | null {
  return (
    (spies.recordUsage.mock.calls as unknown[][])[0]![1] as {
      usage: { costUsd: number | null };
    }
  ).usage.costUsd;
}

test("admin main estimated spend uses cost snapshots per model step, not aggregate context tier or flat TTL price", async () => {
  const a = mixedStep(800, 10, 100, 100),
    b = mixedStep(900, 20, 100, 200);
  spies.collectTaskToolUsageEvents.mockReturnValueOnce([]);
  const response = makeAssistantMessage({
    metadata: {
      stepBreakdown: [
        { stepNumber: 1, finishReason: "stop", modelId: mixedModel, ...a },
        { stepNumber: 2, finishReason: "stop", modelId: mixedModel, ...b },
      ],
    },
  });
  await recordWorkflowUsage(
    "user-1",
    mixedModel,
    addLanguageModelUsage(a.usage, b.usage),
    response,
  );
  expect(rowCost()).toBeCloseTo(a.cost + b.cost, 12);
});

test("continuation matches baseline prefix and records only new main per-step costs; missing or mismatched receipts are unpriced", async () => {
  const a = mixedStep(800, 10, 100, 100),
    b = mixedStep(900, 20, 100, 200);
  const first = {
    stepNumber: 1,
    finishReason: "stop" as const,
    modelId: mixedModel,
    ...a,
  };
  const second = {
    stepNumber: 2,
    finishReason: "stop" as const,
    modelId: mixedModel,
    ...b,
  };
  const previous = makeAssistantMessage({
    metadata: { stepBreakdown: [first] },
  });
  const current = makeAssistantMessage({
    metadata: { stepBreakdown: [first, second] },
  });
  spies.collectTaskToolUsageEvents
    .mockReturnValueOnce([])
    .mockReturnValueOnce([]);
  await recordWorkflowUsage("user-1", mixedModel, b.usage, current, previous);
  expect(rowCost()).toBeCloseTo(b.cost, 12);
  spies.recordUsage.mockClear();
  spies.collectTaskToolUsageEvents
    .mockReturnValueOnce([])
    .mockReturnValueOnce([]);
  await recordWorkflowUsage(
    "user-1",
    mixedModel,
    b.usage,
    makeAssistantMessage({
      metadata: { stepBreakdown: [{ ...first, cost: first.cost * 2 }, second] },
    }),
    previous,
  );
  expect(rowCost()).toBeNull();
  spies.recordUsage.mockClear();
  spies.collectTaskToolUsageEvents.mockReturnValueOnce([]);
  await recordWorkflowUsage(
    "user-1",
    mixedModel,
    b.usage,
    makeAssistantMessage({
      metadata: { stepBreakdown: [{ ...second, cost: undefined }] },
    }),
  );
  expect(rowCost()).toBeNull();
});

test("subagent estimated pricing is per new task, not regrouped model-context tier", async () => {
  const a = mixedStep(800, 10, 100, 100),
    b = mixedStep(900, 20, 100, 200);
  spies.collectTaskToolUsageEvents.mockReturnValueOnce([
    { modelId: mixedModel, toolCallId: "a", usage: a.usage },
    { modelId: mixedModel, toolCallId: "b", usage: b.usage },
  ]);
  await recordWorkflowUsage(
    "user-1",
    undefined,
    undefined,
    makeAssistantMessage(),
  );
  expect(spies.recordUsage).toHaveBeenCalledTimes(1);
  expect(rowCost()).toBeCloseTo(a.cost + b.cost, 12);
});

test("subagent continuation excludes baseline and duplicate tool IDs from estimated spend", async () => {
  const old = mixedStep(800, 10, 100, 100);
  const fresh = mixedStep(900, 20, 100, 200);
  const oldEvent = {
    modelId: mixedModel,
    toolCallId: "old-task",
    usage: old.usage,
  };
  const freshEvent = {
    modelId: mixedModel,
    toolCallId: "new-task",
    usage: fresh.usage,
  };
  spies.collectTaskToolUsageEvents
    .mockReturnValueOnce([oldEvent])
    .mockReturnValueOnce([oldEvent, freshEvent, freshEvent]);
  await recordWorkflowUsage(
    "user-1",
    undefined,
    undefined,
    makeAssistantMessage(),
    makeAssistantMessage(),
  );
  expect(spies.recordUsage).toHaveBeenCalledTimes(1);
  expect((spies.recordUsage.mock.calls as unknown[][])[0]![1]).toMatchObject({
    toolCallCount: 1,
    usage: { inputTokens: 900, outputTokens: 20 },
  });
  expect(rowCost()).toBeCloseTo(fresh.cost, 12);
});

test("duplicate or incomplete main step receipt cannot become an exact current-run estimate", async () => {
  const step = mixedStep(800, 10, 100, 100);
  const receipt = {
    stepNumber: 1,
    finishReason: "stop" as const,
    modelId: mixedModel,
    ...step,
  };
  spies.collectTaskToolUsageEvents.mockReturnValueOnce([]);
  await recordWorkflowUsage(
    "user-1",
    mixedModel,
    addLanguageModelUsage(step.usage, step.usage),
    makeAssistantMessage({ metadata: { stepBreakdown: [receipt, receipt] } }),
  );
  expect(rowCost()).toBeNull();
  spies.recordUsage.mockClear();
  spies.collectTaskToolUsageEvents.mockReturnValueOnce([]);
  await recordWorkflowUsage(
    "user-1",
    mixedModel,
    addLanguageModelUsage(step.usage, step.usage),
    makeAssistantMessage({ metadata: { stepBreakdown: [receipt] } }),
  );
  expect(rowCost()).toBeNull();
});

test("actual high-context step receives its own tier and cumulative subagent/previous total is never used", async () => {
  const a = mixedStep(800, 10, 100, 100),
    b = mixedStep(1500, 20, 100, 200);
  spies.collectTaskToolUsageEvents.mockReturnValueOnce([]);
  await recordWorkflowUsage(
    "user-1",
    mixedModel,
    addLanguageModelUsage(a.usage, b.usage),
    makeAssistantMessage({
      metadata: {
        totalMessageCost: 99,
        stepBreakdown: [
          { stepNumber: 1, finishReason: "stop", modelId: mixedModel, ...a },
          { stepNumber: 2, finishReason: "stop", modelId: mixedModel, ...b },
        ],
      },
    }),
  );
  expect(rowCost()).toBeCloseTo(a.cost + b.cost, 12);
});

test("modern attributed workflow with missing step breakdown stays unpriced", async () => {
  const a = mixedStep(800, 10, 100, 100);
  spies.collectTaskToolUsageEvents.mockReturnValueOnce([]);
  await recordWorkflowUsage(
    "user-1",
    mixedModel,
    a.usage,
    makeAssistantMessage(),
    undefined,
    {
      workflowRunId: "run",
      chatId: "chat",
      sessionId: "session",
      status: "completed",
      startedAt: "2026-01-01T00:00:00Z",
      finishedAt: "2026-01-01T00:00:01Z",
      totalDurationMs: 1000,
      stepTimings: [],
    },
  );
  expect(rowCost()).toBeNull();
});

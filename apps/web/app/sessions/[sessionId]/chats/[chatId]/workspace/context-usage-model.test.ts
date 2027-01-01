import { describe, expect, test } from "bun:test";
import type { WebAgentUIMessage } from "@/app/types";
import { dedupeMessageList } from "@/lib/chat/dedupe-message-reasoning";
import type { ModelOption } from "@/lib/model-options";
import {
  AUTO_COMPACT_BUFFER_RATIO,
  deriveContextWindowBreakdown,
  contextEstimateDescription,
  formatCostUsd,
  getSessionCostDisplay,
  formatCacheWriteTotal,
  formatPercentDisplay,
  formatShare,
} from "./context-usage-model";

const MODELS: ModelOption[] = [
  {
    id: "anthropic/claude-sonnet-4.5",
    provider: "anthropic",
    label: "Claude Sonnet 4.5",
    shortLabel: "Sonnet 4.5",
    contextWindow: 200_000,
    cost: {
      input: 3,
      output: 15,
      cache_read: 0.3,
      cache_write: 3.75,
    },
  },
  {
    id: "deepseek/deepseek-v4.1-flash:free",
    provider: "deepseek",
    label: "DeepSeek V4.1 Flash",
    shortLabel: "V4.1 Flash",
    contextWindow: 1_000_000,
    compactionThreshold: 0.85,
  },
];

function makeAssistantMessage(
  id: string,
  metadata: NonNullable<WebAgentUIMessage["metadata"]>,
): WebAgentUIMessage {
  return {
    id,
    role: "assistant",
    parts: [],
    metadata,
  };
}

function makeUserMessage(id: string): WebAgentUIMessage {
  return {
    id,
    role: "user",
    parts: [{ type: "text", text: "hello" }],
  };
}

describe("Sable 1:1 context usage formatters", () => {
  test("formatPercentDisplay renders <1 for tiny non-zero percentages", () => {
    expect(formatPercentDisplay(0)).toBe("0");
    expect(formatPercentDisplay(0.42)).toBe("<1");
    expect(formatPercentDisplay(0.99)).toBe("<1");
    expect(formatPercentDisplay(1)).toBe("1");
    expect(formatPercentDisplay(84.6)).toBe("85");
  });

  test("formatShare matches Sable's share() semantics", () => {
    expect(formatShare(0, 200_000)).toBe("0%");
    expect(formatShare(500, 200_000)).toBe("<1%");
    expect(formatShare(40_000, 200_000)).toBe("20%");
  });

  test("formatCostUsd matches Sable's money() semantics", () => {
    expect(formatCostUsd(undefined)).toBe("—");
    expect(formatCostUsd(0.004)).toBe("<$0.01");
    expect(formatCostUsd(0.42)).toBe("$0.42");
    expect(formatCostUsd(124.8)).toBe("$125");
  });
});

describe("deriveContextWindowBreakdown", () => {
  test("unverified usage cost never reprices missing model charges from the current catalog", () => {
    const meta = {
      modelId: MODELS[0]!.id,
      lastStepUsage: {
        inputTokens: 100_000,
        outputTokens: 1_000,
        totalTokens: 101_000,
        inputTokenDetails: {
          noCacheTokens: undefined,
          cacheReadTokens: undefined,
          cacheWriteTokens: undefined,
        },
        outputTokenDetails: {
          textTokens: undefined,
          reasoningTokens: undefined,
        },
      },
      usageCostUnverified: true as const,
    };
    for (const totalMessageCost of [undefined, 0]) {
      const view = deriveContextWindowBreakdown(
        [makeAssistantMessage("unverified", { ...meta, totalMessageCost })],
        MODELS[0]!.id,
        MODELS,
      );
      expect(view.sessionTotals.costUsd).toBeUndefined();
      expect(view.sessionTotals.costUnverified).toBe(true);
      expect(view.sessionTotals.totalTokens).toBe(101_000);
    }
  });

  test("positive partial receipts remain visible once and a flagged step never triggers catalog pricing", () => {
    const usage = {
      inputTokens: 100_000,
      outputTokens: 1_000,
      totalTokens: 101_000,
      inputTokenDetails: {
        noCacheTokens: undefined,
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
      },
      outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
    };
    const steps = [
      { stepNumber: 1, finishReason: "tool-calls" as const, usage, cost: 0.04 },
      {
        stepNumber: 2,
        finishReason: "error" as const,
        usage,
        usageCostUnverified: true as const,
      },
      { stepNumber: 3, finishReason: "stop" as const, usage, cost: 0.01 },
    ];
    const mk = (totalMessageCost?: number) =>
      deriveContextWindowBreakdown(
        [
          makeAssistantMessage("partial", {
            modelId: MODELS[0]!.id,
            stepBreakdown: steps,
            totalMessageCost,
          }),
        ],
        MODELS[0]!.id,
        MODELS,
      ).sessionTotals;
    const direct = mk(0.05);
    expect(direct.costUsd).toBe(0.05);
    expect(direct.costUnverified).toBe(true);
    expect(getSessionCostDisplay(direct)).toMatchObject({
      label: "Recorded cost (incomplete)",
      value: "$0.05",
    });
    for (const directCost of [undefined, 0]) {
      expect(mk(directCost).costUsd).toBe(0.05);
      expect(mk(directCost).costUnverified).toBe(true);
    }
  });

  test("mixed estimates and unverified costs are incomplete, not exact or a guaranteed lower bound", () => {
    const usage = {
      inputTokens: 100_000,
      outputTokens: 1_000,
      totalTokens: 101_000,
      inputTokenDetails: {
        noCacheTokens: undefined,
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
      },
      outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
    };
    const view = deriveContextWindowBreakdown(
      [
        makeAssistantMessage("recorded", {
          modelId: MODELS[0]!.id,
          totalMessageCost: 0.05,
        }),
        makeAssistantMessage("legacy", {
          modelId: MODELS[0]!.id,
          totalMessageUsage: usage,
        }),
        makeAssistantMessage("unknown", {
          modelId: MODELS[0]!.id,
          usageCostUnverified: true,
          totalMessageUsage: usage,
          totalMessageCost: 0,
        }),
      ],
      MODELS[0]!.id,
      MODELS,
    );
    expect(view.sessionTotals.costUsd).toBeCloseTo(0.365, 8);
    expect(view.sessionTotals.costSource).toBe("mixed");
    expect(view.sessionTotals.costUnverified).toBe(true);
    expect(getSessionCostDisplay(view.sessionTotals)).toMatchObject({
      label: "Estimated cost (incomplete)",
    });
    expect(getSessionCostDisplay(view.sessionTotals).label).not.toContain(
      "lower bound",
    );
  });

  test("known explicit zero stays zero; unverified zero without usage remains unknown", () => {
    const totals = (unverified: boolean) =>
      deriveContextWindowBreakdown(
        [
          makeAssistantMessage("zero", {
            totalMessageCost: 0,
            ...(unverified ? { usageCostUnverified: true as const } : {}),
          }),
        ],
        MODELS[0]!.id,
        MODELS,
      ).sessionTotals;
    expect(getSessionCostDisplay(totals(false))).toMatchObject({
      label: "Cost",
      value: "$0.00",
    });
    expect(getSessionCostDisplay(totals(true))).toMatchObject({
      label: "Cost unverified",
      value: "—",
    });
  });

  test("does not double-count cached tokens in Input + Cached for ring or session totals", () => {
    const messages: WebAgentUIMessage[] = [
      makeUserMessage("u1"),
      makeAssistantMessage("a1", {
        modelId: "anthropic/claude-sonnet-4.5",
        lastStepUsage: {
          inputTokens: 150_000,
          outputTokens: 14_000,
          totalTokens: 164_000,
          cachedInputTokens: 120_000,
          inputTokenDetails: {
            noCacheTokens: 30_000,
            cacheReadTokens: 120_000,
            cacheWriteTokens: 0,
          },
          outputTokenDetails: {
            textTokens: 14_000,
            reasoningTokens: 0,
          },
        },
        totalMessageUsage: {
          inputTokens: 150_000,
          outputTokens: 14_000,
          totalTokens: 164_000,
          cachedInputTokens: 120_000,
          inputTokenDetails: {
            noCacheTokens: 30_000,
            cacheReadTokens: 120_000,
            cacheWriteTokens: 0,
          },
          outputTokenDetails: {
            textTokens: 14_000,
            reasoningTokens: 0,
          },
        },
        totalMessageCost: 0.55,
      }),
    ];

    const view = deriveContextWindowBreakdown(
      messages,
      "anthropic/claude-sonnet-4.5",
      MODELS,
    );

    expect(view.total).toBe(164_000);
    expect(view.max).toBe(200_000);
    expect(view.buffer).toBe(Math.round(200_000 * AUTO_COMPACT_BUFFER_RATIO));
    expect(view.free).toBe(26_000);
    expect(view.pct).toBeCloseTo(82, 4);
    expect(view.warn).toBe(true);
    expect(view.modelName).toBe("Claude Sonnet 4.5");
    expect(view.segments.map((s) => [s.name, s.tokens])).toEqual([
      ["Cache read", 120_000],
      ["Other input", 30_000],
      ["Output", 14_000],
    ]);
    // Sum of all segments equals exact total tokens in context.
    expect(view.segments.reduce((n, s) => n + s.tokens, 0)).toBe(view.total);
    expect(view.segments[0]?.color).toBe("rgb(var(--cx-step-rgb) / 0.9)");
    expect(view.segments[1]?.color).toBe("rgb(var(--cx-step-rgb) / 0.66)");
    expect(view.segments[2]?.color).toBe("rgb(var(--cx-step-rgb) / 0.48)");

    // Session totals split Input (uncached), Cache read, Cache write, and Reasoning cleanly without double-counting.
    expect(view.sessionTotals).toEqual({
      totalInputTokens: 150_000,
      inputTokens: 30_000,
      outputTokens: 14_000,
      cacheReadTokens: 120_000,
      cacheWriteTokens: 0,
      cacheWriteCoverage: "unknown",
      reasoningTokens: 0,
      totalTokens: 164_000,
      cacheHitRate: 80,
      turns: 1,
      costUsd: 0.55,
      costSource: "gateway",
    });
  });

  test("preserves context meter on trailing 0-token aborted message and tracks active selected model", () => {
    const messages: WebAgentUIMessage[] = [
      makeUserMessage("u1"),
      makeAssistantMessage("a1", {
        modelId: "anthropic/claude-sonnet-4.5",
        stepBreakdown: [
          {
            stepNumber: 1,
            finishReason: "stop",
            usage: {
              inputTokens: 40_000,
              outputTokens: 2_000,
              totalTokens: 42_000,
              inputTokenDetails: {
                noCacheTokens: 40_000,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
              },
              outputTokenDetails: {
                textTokens: 2_000,
                reasoningTokens: 0,
              },
            },
          },
        ],
      }),
      makeUserMessage("u2"),
      makeAssistantMessage("a2", {
        modelId: "deepseek/deepseek-v4.1-flash:free",
        lastStepUsage: {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          inputTokenDetails: {
            noCacheTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
          outputTokenDetails: {
            textTokens: 0,
            reasoningTokens: 0,
          },
        },
      }),
    ];

    const view = deriveContextWindowBreakdown(
      messages,
      "deepseek/deepseek-v4.1-flash:free",
      MODELS,
    );

    expect(view.total).toBe(42_000);
    expect(view.max).toBe(1_000_000);
    expect(view.buffer).toBe(150_000); // 1 - 0.85 compactionThreshold
    expect(view.modelName).toBe("DeepSeek V4.1 Flash");
    expect(view.sessionTotals.turns).toBe(2);
    expect(view.sessionTotals.inputTokens).toBe(40_000);
  });

  test("drops active context window on compaction notice without inflating session totals", () => {
    const messages: WebAgentUIMessage[] = [
      makeUserMessage("u1"),
      makeAssistantMessage("a1", {
        modelId: "anthropic/claude-sonnet-4.5",
        lastStepUsage: {
          inputTokens: 160_000,
          outputTokens: 4_000,
          totalTokens: 164_000,
          inputTokenDetails: {
            noCacheTokens: 160_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
          outputTokenDetails: { textTokens: 4_000, reasoningTokens: 0 },
        },
        totalMessageUsage: {
          inputTokens: 160_000,
          outputTokens: 4_000,
          totalTokens: 164_000,
          inputTokenDetails: {
            noCacheTokens: 160_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
          outputTokenDetails: { textTokens: 4_000, reasoningTokens: 0 },
        },
        totalMessageCost: 0.48,
      }),
      makeAssistantMessage("compact_1", {
        isCompactionNotice: true,
        compactionMeta: { preTokens: 164_000, postTokens: 20_000 },
        lastStepUsage: {
          inputTokens: 20_000,
          outputTokens: 0,
          totalTokens: 20_000,
          inputTokenDetails: {
            noCacheTokens: 20_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
          outputTokenDetails: { textTokens: 0, reasoningTokens: 0 },
        },
      }),
    ];

    const view = deriveContextWindowBreakdown(
      messages,
      "anthropic/claude-sonnet-4.5",
      MODELS,
    );
    expect(view.total).toBe(20_000);
    expect(view.pct).toBeCloseTo(10, 4);
    expect(view.warn).toBe(false);
    expect(view.sessionTotals).toEqual({
      totalInputTokens: 160_000,
      inputTokens: 160_000,
      outputTokens: 4_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWriteCoverage: "unknown",
      reasoningTokens: 0,
      totalTokens: 164_000,
      cacheHitRate: 0,
      turns: 1,
      costUsd: 0.48,
      costSource: "gateway",
    });
  });

  test("honors runtime contextLimitOverride when provided", () => {
    const messages: WebAgentUIMessage[] = [
      makeUserMessage("u1"),
      makeAssistantMessage("a1", {
        lastStepUsage: {
          inputTokens: 50_000,
          outputTokens: 2_000,
          totalTokens: 52_000,
          inputTokenDetails: {
            noCacheTokens: 50_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
          outputTokenDetails: {
            textTokens: 2_000,
            reasoningTokens: 0,
          },
        },
      }),
    ];

    const view = deriveContextWindowBreakdown(
      messages,
      "anthropic/claude-sonnet-4.5",
      MODELS,
      100_000,
    );
    expect(view.max).toBe(100_000);
    expect(view.buffer).toBe(5_000);
    expect(view.free).toBe(43_000);
    expect(view.warn).toBe(false);
  });
});

describe("provider-reported cache writes and context occupancy", () => {
  const haikuReceipt = {
    inputTokens: 2257,
    outputTokens: 4,
    totalTokens: 2261,
    inputTokenDetails: {
      noCacheTokens: 13,
      cacheReadTokens: 0,
      cacheWriteTokens: 2244,
    },
    outputTokenDetails: { textTokens: 4, reasoningTokens: 0 },
    raw: {
      prompt_tokens: 2257,
      completion_tokens: 4,
      total_tokens: 2261,
      prompt_tokens_details: {
        cached_tokens: 0,
        cache_write_tokens: 2244,
        audio_tokens: 0,
        video_tokens: 0,
      },
    },
  };
  test("live Haiku receipt splits reported writes without duplicating input or step total", () => {
    const view = deriveContextWindowBreakdown(
      [
        makeAssistantMessage("haiku", {
          lastStepUsage: haikuReceipt,
          totalMessageUsage: haikuReceipt,
          stepBreakdown: [
            { stepNumber: 1, finishReason: "stop", usage: haikuReceipt },
          ],
        }),
      ],
      MODELS[0]!.id,
      MODELS,
    );
    expect(view.total).toBe(2261);
    expect(view.segments.map((s) => [s.name, s.tokens])).toEqual([
      ["Cache write", 2244],
      ["New input", 13],
      ["Output", 4],
    ]);
    expect(view.sessionTotals).toMatchObject({
      totalInputTokens: 2257,
      inputTokens: 13,
      cacheReadTokens: 0,
      cacheWriteTokens: 2244,
      cacheWriteCoverage: "complete",
      totalTokens: 2261,
      outputTokens: 4,
    });
    expect(formatCacheWriteTotal(view.sessionTotals)).toBe("2.2k");
  });
  test("missing synthetic zero is unknown, explicit provider zero is zero, mixed evidence is lower bound", () => {
    const zero = {
      ...haikuReceipt,
      inputTokenDetails: {
        noCacheTokens: 2257,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    };
    const known = {
      ...zero,
      raw: {
        ...zero.raw,
        prompt_tokens_details: {
          ...zero.raw.prompt_tokens_details,
          cache_write_tokens: 0,
        },
      },
    };
    const unknown = { ...zero, raw: undefined };
    const view = (receipts: import("ai").LanguageModelUsage[]) =>
      deriveContextWindowBreakdown(
        receipts.map((usage, i) =>
          makeAssistantMessage(String(i), { lastStepUsage: usage }),
        ),
        MODELS[0]!.id,
        MODELS,
      );
    expect(formatCacheWriteTotal(view([unknown]).sessionTotals)).toBe("—");
    expect(formatCacheWriteTotal(view([known]).sessionTotals)).toBe("0");
    expect(view([haikuReceipt, unknown]).sessionTotals.cacheWriteCoverage).toBe(
      "partial",
    );
    expect(
      formatCacheWriteTotal(view([haikuReceipt, unknown]).sessionTotals),
    ).toBe("≥2,244");
    expect(view([haikuReceipt, unknown]).sessionTotals.totalTokens).toBe(4522);
  });
  test("shared deduped chat snapshot counts a streamed/server receipt only once", () => {
    const message = makeAssistantMessage("same", {
      lastStepUsage: haikuReceipt,
      totalMessageCost: 0.01,
    });
    const messages = dedupeMessageList([message, { ...message }]);
    expect(messages).toHaveLength(1);
    const view = deriveContextWindowBreakdown(messages, MODELS[0]!.id, MODELS);
    expect(view.sessionTotals.totalTokens).toBe(2261);
    expect(view.sessionTotals.cacheWriteTokens).toBe(2244);
    expect(view.sessionTotals.costUsd).toBe(0.01);
  });
  test("cumulative receipt never masquerades as an active context step", () => {
    const cumulative = {
      ...haikuReceipt,
      inputTokens: 30_000,
      totalTokens: 30_004,
    };
    const previous = makeAssistantMessage("a", { lastStepUsage: haikuReceipt });
    const later = makeAssistantMessage("b", { totalMessageUsage: cumulative });
    const view = deriveContextWindowBreakdown(
      [previous, later],
      MODELS[0]!.id,
      MODELS,
    );
    expect(view.total).toBe(2261);
    expect(view.sessionTotals.totalInputTokens).toBe(32257);
    expect(
      deriveContextWindowBreakdown([later], MODELS[0]!.id, MODELS).total,
    ).toBe(0);
  });
  test("trailing empty step does not obscure the previous measured step", () => {
    const zero = {
      ...haikuReceipt,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      raw: undefined,
      inputTokenDetails: {
        noCacheTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    };
    const view = deriveContextWindowBreakdown(
      [
        makeAssistantMessage("a", {
          lastStepUsage: zero,
          stepBreakdown: [
            { stepNumber: 1, finishReason: "tool-calls", usage: haikuReceipt },
            { stepNumber: 2, finishReason: "stop", usage: zero },
          ],
        }),
      ],
      MODELS[0]!.id,
      MODELS,
    );
    expect(view.total).toBe(2261);
    expect(view.sessionTotals.cacheWriteTokens).toBe(2244);
    expect(view.sessionTotals.cacheWriteCoverage).toBe("complete");
  });
});

test("aggregate-only historical context shows partial write lower bound, not exact total", () => {
  const total = {
    inputTokens: 20_000,
    outputTokens: 200,
    totalTokens: 20_200,
    inputTokenDetails: {
      noCacheTokens: 18_766,
      cacheReadTokens: 0,
      cacheWriteTokens: 1234,
    },
    outputTokenDetails: { textTokens: 200, reasoningTokens: 0 },
    entryCacheWritePartial: true as const,
  };
  const result = deriveContextWindowBreakdown(
    [makeAssistantMessage("aggregate", { totalMessageUsage: total })],
    MODELS[0]!.id,
    MODELS,
  );
  expect(result.sessionTotals.totalInputTokens).toBe(20_000);
  expect(result.sessionTotals.cacheWriteTokens).toBe(1234);
  expect(result.sessionTotals.cacheWriteCoverage).toBe("partial");
  expect(formatCacheWriteTotal(result.sessionTotals)).toBe("≥1,234");
});

describe("active context measurement provenance", () => {
  const a: ModelOption = {
    id: "a",
    provider: "fixture",
    label: "Model A",
    shortLabel: "A",
    contextWindow: 1_000_000,
  };
  const b: ModelOption = {
    id: "b",
    provider: "fixture",
    label: "Model B",
    shortLabel: "B",
    contextWindow: 128_000,
  };
  const opts = [a, b];
  const usage = (inputTokens: number) => ({
    inputTokens,
    outputTokens: 0,
    totalTokens: inputTokens,
    inputTokenDetails: {
      noCacheTokens: inputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    outputTokenDetails: { textTokens: 0, reasoningTokens: 0 },
  });
  const receipt = (id: string, modelId: string, inputTokens: number) =>
    makeAssistantMessage(id, { modelId, lastStepUsage: usage(inputTokens) });
  test("selected window can change before measured tokens; new receipt replaces only then", () => {
    const first = receipt("1", "a", 110_000);
    const selectedA = deriveContextWindowBreakdown([first], "a", opts);
    expect(selectedA.pct).toBe(11);
    expect(selectedA.provenance).toEqual({ kind: "measured", modelId: "a" });
    const selectedB = deriveContextWindowBreakdown([first], "b", opts);
    expect(selectedB.max).toBe(128_000);
    expect(selectedB.total).toBe(110_000);
    expect(selectedB.provenance).toEqual({
      kind: "estimate",
      reason: "model-changed",
      measuredModelName: "Model A",
    });
    expect(contextEstimateDescription(selectedB.provenance)).toContain(
      "Last measured on Model A",
    );
    const second = receipt("2", "b", 51_000);
    const measured = deriveContextWindowBreakdown(
      [first, second, receipt("zero", "b", 0)],
      "b",
      opts,
    );
    expect(measured.total).toBe(51_000);
    expect(measured.provenance).toEqual({ kind: "measured", modelId: "b" });
    expect(
      deriveContextWindowBreakdown([first, second], "a", opts).provenance,
    ).toEqual({
      kind: "estimate",
      reason: "model-changed",
      measuredModelName: "Model B",
    });
  });
  test("actual step model beats message-level model after a zero-token fallback", () => {
    const message = makeAssistantMessage("step", {
      modelId: "b",
      lastStepUsage: usage(0),
      stepBreakdown: [
        {
          stepNumber: 1,
          modelId: "a",
          finishReason: "tool-calls",
          usage: usage(110_000),
        },
        { stepNumber: 2, modelId: "b", finishReason: "error", usage: usage(0) },
      ],
    });
    const result = deriveContextWindowBreakdown([message], "b", opts);
    expect(result.total).toBe(110_000);
    expect(result.provenance).toEqual({
      kind: "estimate",
      reason: "model-changed",
      measuredModelName: "Model A",
    });
  });
  test("explicit unknown or invalid windows do not invent a measured ratio", () => {
    const missing = receipt("missing", "missing", 51_000);
    const unknown = deriveContextWindowBreakdown([missing], "missing", opts);
    expect(unknown.max).toBe(0);
    expect(unknown.total).toBe(51_000);
    expect(unknown.provenance).toEqual({
      kind: "estimate",
      reason: "unknown-window",
      measuredModelName: "missing",
    });
    const override = deriveContextWindowBreakdown(
      [missing],
      "missing",
      opts,
      128_000,
    );
    expect(override.max).toBe(128_000);
    expect(override.provenance).toEqual({
      kind: "measured",
      modelId: "missing",
    });
    for (const invalid of [0, -1, NaN, Infinity]) {
      const result = deriveContextWindowBreakdown(
        [receipt("bad", "b", 51_000)],
        "b",
        [a, { ...b, contextWindow: invalid }],
        invalid,
      );
      expect(result.max).toBe(0);
      expect(result.provenance.kind).toBe("estimate");
    }
    const fallback = deriveContextWindowBreakdown(
      [receipt("known", "b", 51_000)],
      "b",
      opts,
      Infinity,
    );
    expect(fallback.max).toBe(128_000);
    expect(fallback.provenance).toEqual({ kind: "measured", modelId: "b" });
  });
  test("a legacy fallback step lacking a producing model ID is not attributed to the current message model", () => {
    const legacy = makeAssistantMessage("legacy", {
      modelId: "b",
      lastStepUsage: usage(0),
      stepBreakdown: [
        { stepNumber: 1, finishReason: "tool-calls", usage: usage(110_000) },
        { stepNumber: 2, modelId: "b", finishReason: "error", usage: usage(0) },
      ],
    });
    const result = deriveContextWindowBreakdown([legacy], "b", opts);
    expect(result.total).toBe(110_000);
    expect(result.provenance).toEqual({
      kind: "estimate",
      reason: "unknown-model",
    });
    expect(
      deriveContextWindowBreakdown(
        [receipt("direct-only", "b", 51_000)],
        "b",
        opts,
      ).provenance,
    ).toEqual({ kind: "measured", modelId: "b" });
  });
  test("Auto uses actual step catalog window only; unknown catalog has no invented denominator", () => {
    const auto = makeAssistantMessage("auto", {
      modelId: "auto",
      lastStepUsage: usage(51_000),
      stepBreakdown: [
        {
          stepNumber: 1,
          modelId: "b",
          finishReason: "stop",
          usage: usage(51_000),
        },
      ],
    });
    const known = deriveContextWindowBreakdown([auto], "auto", opts, 1_000_000);
    expect(known.max).toBe(128_000);
    expect(known.provenance).toEqual({
      kind: "estimate",
      reason: "auto-route",
      measuredModelName: "Model B",
    });
    const unknown = deriveContextWindowBreakdown(
      [receipt("unknown", "unlisted", 42_000)],
      "auto",
      opts,
    );
    expect(unknown.total).toBe(42_000);
    expect(unknown.max).toBe(0);
    expect(unknown.provenance).toEqual({
      kind: "estimate",
      reason: "auto-route",
      measuredModelName: "unlisted",
    });
    const alias = deriveContextWindowBreakdown(
      [receipt("alias", "auto", 42_000)],
      "auto",
      [...opts, { ...a, id: "auto" }],
    );
    expect(alias.max).toBe(0);
    expect(alias.provenance).toEqual({
      kind: "estimate",
      reason: "unknown-model",
    });
    const invalid = deriveContextWindowBreakdown(
      [receipt("bad", "b", 42_000)],
      "auto",
      [a, { ...b, contextWindow: Infinity }],
    );
    expect(invalid.max).toBe(0);
  });
  test("unknown identity, inconsistent direct/step receipts and synthetic compaction are never measured", () => {
    const unknown = deriveContextWindowBreakdown(
      [makeAssistantMessage("no-id", { lastStepUsage: usage(51_000) })],
      "a",
      opts,
    );
    expect(unknown.provenance).toEqual({
      kind: "estimate",
      reason: "unknown-model",
    });
    const mismatch = deriveContextWindowBreakdown(
      [
        makeAssistantMessage("mismatch", {
          modelId: "b",
          lastStepUsage: usage(51_000),
          stepBreakdown: [
            {
              stepNumber: 1,
              modelId: "a",
              finishReason: "stop",
              usage: usage(110_000),
            },
          ],
        }),
      ],
      "b",
      opts,
    );
    expect(mismatch.total).toBe(51_000);
    expect(mismatch.provenance).toEqual({
      kind: "estimate",
      reason: "unknown-model",
    });
    const compaction = deriveContextWindowBreakdown(
      [
        receipt("1", "a", 110_000),
        makeAssistantMessage("compact", {
          isCompactionNotice: true,
          lastStepUsage: usage(10_000),
        }),
      ],
      "a",
      opts,
    );
    expect(compaction.total).toBe(10_000);
    expect(compaction.provenance).toEqual({
      kind: "estimate",
      reason: "compaction",
    });
    expect(compaction.sessionTotals.totalInputTokens).toBe(110_000);
    expect(deriveContextWindowBreakdown([], "a", opts).provenance).toEqual({
      kind: "awaiting",
    });
  });
});

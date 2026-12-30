import { describe, expect, test } from "bun:test";
import { estimateStepCost } from "./gateway-metadata";

const catalog = [
  {
    id: "test-model",
    cost: {
      input: 3,
      output: 15,
      cache_read: 0.3,
      cache_write: 3.75,
    },
  },
];

describe("estimateStepCost cache accounting", () => {
  test("reads cacheReadTokens/cacheWriteTokens from inputTokenDetails (current AI SDK shape)", () => {
    // 50k uncached + 20k cache-write + 30k cache-read + 1k output.
    // (50_000*3 + 30_000*0.3 + 20_000*3.75 + 1_000*15) / 1e6 = 0.24
    const cost = estimateStepCost(
      undefined,
      "test-model",
      {
        inputTokens: 100_000,
        outputTokens: 1_000,
        inputTokenDetails: {
          cacheReadTokens: 30_000,
          cacheWriteTokens: 20_000,
        },
      },
      catalog,
    );
    expect(cost).toBeCloseTo(0.249, 6);
  });

  test("does not silently zero out the cache discount when inputTokenDetails is absent (deprecated fallback)", () => {
    // Older-shaped usage object with only the deprecated flat field --
    // should still apply the cache-read discount via the fallback.
    // (80_000*3 + 20_000*0.3 + 1_000*15) / 1e6 = 0.261
    const cost = estimateStepCost(
      undefined,
      "test-model",
      {
        inputTokens: 100_000,
        outputTokens: 1_000,
        cachedInputTokens: 20_000,
      },
      catalog,
    );
    expect(cost).toBeCloseTo(0.261, 6);
  });

  test("prefers inputTokenDetails over the deprecated flat field when both are present", () => {
    // inputTokenDetails says 40k cached; the stale deprecated field says 0 --
    // the current field should win, not the deprecated one.
    // (60_000*3 + 40_000*0.3 + 1_000*15) / 1e6 = 0.207
    const cost = estimateStepCost(
      undefined,
      "test-model",
      {
        inputTokens: 100_000,
        outputTokens: 1_000,
        cachedInputTokens: 0,
        inputTokenDetails: {
          cacheReadTokens: 40_000,
          cacheWriteTokens: 0,
        },
      },
      catalog,
    );
    expect(cost).toBeCloseTo(0.207, 6);
  });

  test("returns undefined when there's no usage", () => {
    const cost = estimateStepCost(undefined, "test-model", undefined, catalog);
    expect(cost).toBeUndefined();
  });

  test("returns undefined with no fallback pricing when model is absent from live catalog", () => {
    const cost = estimateStepCost(
      { gateway: { cost: "2.92" } },
      "deepseek-v4.1-flash",
      {
        inputTokens: 145_665,
        outputTokens: 7_314,
        inputTokenDetails: { cacheReadTokens: 145_024 },
      },
      [],
    );
    expect(cost).toBeUndefined();
  });
});

test("real main-step estimator uses native lifetime details only when matched to usage and catalog", () => {
  const receipt = {
    inputTokens: 100_000,
    outputTokens: 1000,
    inputTokenDetails: { cacheReadTokens: 30_000, cacheWriteTokens: 20_000 },
    raw: {
      cache_creation_input_tokens: 20_000,
      cache_creation: {
        ephemeral_5m_input_tokens: 5000,
        ephemeral_1h_input_tokens: 15000,
      },
    },
  };
  const priced = [
    {
      id: "test-model",
      cost: { ...catalog[0]!.cost, cache_write_5m: 3.75, cache_write_1h: 6 },
    },
  ];
  expect(
    estimateStepCost(undefined, "test-model", receipt, priced),
  ).toBeCloseTo(0.28275, 8);
  expect(
    estimateStepCost(
      undefined,
      "test-model",
      { ...receipt, raw: { cache_creation_input_tokens: 20_000 } },
      priced,
    ),
  ).toBeCloseTo(0.249, 8);
  expect(
    estimateStepCost(
      undefined,
      "test-model",
      {
        ...receipt,
        raw: {
          cache_creation_input_tokens: 19_000,
          cache_creation: receipt.raw.cache_creation,
        },
      },
      priced,
    ),
  ).toBeCloseTo(0.249, 8);
});

test("main-step cost can price validated gateway metadata after SDK raw details disappear", () => {
  const receipt = {
    inputTokens: 100_000,
    outputTokens: 1000,
    inputTokenDetails: { cacheReadTokens: 30_000, cacheWriteTokens: 20_000 },
  };
  const priced = [
    {
      id: "test-model",
      cost: {
        ...catalog[0]!.cost,
        cache_write_30m: 3.75,
        cache_write_12h: 7.5,
      },
    },
  ];
  expect(
    estimateStepCost(
      {
        gateway: {
          cacheWriteTokens: 20_000,
          cacheWriteDetails: { "30m": 5000, "12h": 15000 },
        },
      },
      "test-model",
      receipt,
      priced,
    ),
  ).toBeCloseTo(0.30525, 8);
  expect(
    estimateStepCost(
      {
        gateway: {
          cacheWriteTokens: 20_000,
          cacheWriteDetails: { "30m": 5000, "12h": 14000 },
        },
      },
      "test-model",
      receipt,
      priced,
    ),
  ).toBeCloseTo(0.249, 8);
});

test("unknown totals are not a reported zero; valid zero and partial lower bounds remain distinct", () => {
  expect(
    estimateStepCost(undefined, "test-model", {}, catalog),
  ).toBeUndefined();
  expect(
    estimateStepCost(
      undefined,
      "test-model",
      { inputTokens: 0, outputTokens: 0 },
      catalog,
    ),
  ).toBe(0);
  expect(
    estimateStepCost(undefined, "test-model", { outputTokens: 10 }, catalog),
  ).toBeCloseTo(0.00015, 10);
  expect(
    estimateStepCost(undefined, "test-model", { inputTokens: 10 }, catalog),
  ).toBeCloseTo(0.00003, 10);
  expect(
    estimateStepCost(
      undefined,
      "test-model",
      { inputTokens: 1, outputTokens: 1 },
      [{ id: "test-model", cost: { input: -3, output: 15 } }],
    ),
  ).toBeUndefined();
});

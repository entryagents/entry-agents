import { expect, test } from "bun:test";
import {
  approvedSummaryText,
  buildSnapRequest,
  makeShadowState,
  TASK_FAMILIES,
  COMPLEXITIES,
} from "./snap-decision";
import {
  evaluateGoldenSnap,
  goldenSnapFixtures,
  summarizeGoldenSnap,
} from "./snap-evaluation";
const fixtures = goldenSnapFixtures();
const runId = "fixture_benchmark_001";
const mkAnswer = (choice: string, options: readonly string[]) => ({
  type: "choice",
  choice,
  confidence: 0.9,
  probabilities: Object.fromEntries(
    options.map((k) => [k, k === choice ? 0.9 : 0.1 / (options.length - 1)]),
  ),
});
function response(index: number) {
  const f = fixtures[index];
  return {
    model: "subq-snap-1.3",
    answers: {
      family: mkAnswer(f.expected.family, TASK_FAMILIES),
      complexity: mkAnswer(f.expected.complexity, COMPLEXITIES),
    },
    usage: { input_tokens: 100, output_tokens: 0 },
    gateway: {
      request_id: `mock_receipt_${index.toString().padStart(6, "0")}`,
      cost_basis: "known_input_tokens",
      estimated_cost_usd: 0.000004,
    },
  };
}
test("1k canonical fixtures, 100 unique tasks, ten budget conditions per task", () => {
  expect(fixtures).toHaveLength(1000);
  expect(new Set(fixtures.map((f) => f.id)).size).toBe(1000);
  expect(new Set(fixtures.map((f) => f.summary)).size).toBe(100);
  for (const summary of new Set(fixtures.map((f) => f.summary))) {
    expect(
      new Set(
        fixtures
          .filter((f) => f.summary === summary)
          .map((f) => JSON.stringify(f.state.budget)),
      ).size,
    ).toBe(10);
  }
  for (const f of fixtures)
    expect(
      approvedSummaryText({ source: "synthetic_fixture", text: f.summary }),
    ).toBe(f.summary);
});
test("each paired round covers all task summaries and balances even if stopped", () => {
  for (let round = 0; round < 10; round++) {
    const group = fixtures.slice(round * 100, (round + 1) * 100);
    expect(new Set(group.map((f) => f.summary)).size).toBe(100);
    const byBudget = new Map<string, number>();
    for (const f of group) {
      const budget = f.id.split("_").at(-1)!;
      byBudget.set(budget, (byBudget.get(budget) ?? 0) + 1);
    }
    expect([...byBudget.values()]).toEqual(
      Array.from({ length: 10 }, () => 10),
    );
    for (let offset = 0; offset < 100; offset += 10) {
      const block = group.slice(offset, offset + 10);
      expect(new Set(block.map((f) => JSON.stringify(f.expected))).size).toBe(
        10,
      );
      expect(new Set(block.map((f) => f.id.split("_").at(-1))).size).toBe(10);
    }
  }
});
test("a partial 100-call prefix covers each distinct summary once", async () => {
  let index = 0;
  // One reservation plus 99 known four-micro receipts, then no next call.
  const report = await evaluateGoldenSnap({
    maxSpendMicros: 16_396,
    runId,
    send: async () => response(index++),
  });
  expect(report.stopReason).toBe("budget");
  expect(report.rows).toHaveLength(100);
  expect(
    new Set(report.rows.map((r) => r.id.split("_").slice(0, 3).join("_"))).size,
  ).toBe(100);
});
test("consent receipt is not serialized; raw prompts are never copied", () => {
  const state = makeShadowState({
    prompt: "my secret original prompt",
    balanceCents: 320,
  });
  expect(buildSnapRequest(state).state).not.toContain("secret original prompt");
  const summary = {
    source: "user_reviewed" as const,
    localConsentReceipt: "local_private_receipt",
    text: "Summarize the UI interaction.",
  };
  const wire = buildSnapRequest(state, summary).state;
  expect(wire).toContain(summary.text);
  expect(wire).not.toContain(summary.localConsentReceipt);
  expect(
    approvedSummaryText({ ...summary, localConsentReceipt: "invalid" }),
  ).toBeNull();
  for (const text of [
    "contact person@example.invalid",
    "token API_KEY=SECRET",
    "https://private.invalid/path",
    "read /private/file",
    "x".repeat(3000),
    "password: not-a-real-password",
  ])
    expect(approvedSummaryText({ ...summary, text })).toBeNull();
});
test("1,000 mock model calls via sequential golden harness; no network", async () => {
  let index = 0;
  const report = await evaluateGoldenSnap({
    maxSpendMicros: 1_000_000,
    runId,
    send: async (request, key) => {
      expect(JSON.parse(request.state).taskSummary).toBe(
        fixtures[index].summary,
      );
      expect(key).toBe(`${runId}_${fixtures[index].id}`);
      return response(index++);
    },
  });
  expect(report.stopReason).toBe("completed");
  expect(report.rows).toHaveLength(1000);
  expect(report.rows.every((row) => row.correct)).toBe(true);
  expect(report.accountedMicros).toBe(4000);
  expect(summarizeGoldenSnap(report)).toMatchObject({
    completedReceipts: 1000,
    uniqueTaskSummaries: 100,
    verifiedLabels: 1000,
    correctLabels: 1000,
    completeBudgetPairs: 100,
    verifiedBudgetPairs: 100,
    invariantBudgetPairs: 100,
  });
  report.rows[0].observed = { family: "other", complexity: "uncertain" };
  report.rows[1].observed = null;
  expect(summarizeGoldenSnap(report)).toMatchObject({
    verifiedLabels: 999,
    correctLabels: 998,
    completeBudgetPairs: 100,
    verifiedBudgetPairs: 99,
    invariantBudgetPairs: 98,
  });
});
test("budget reserves before each dispatch and stops on missing/duplicate receipt", async () => {
  let calls = 0;
  const spend = await evaluateGoldenSnap({
    maxSpendMicros: 16_000,
    runId,
    send: async () => response(calls++),
  });
  expect(calls).toBe(1);
  expect(spend.stopReason).toBe("budget");
  calls = 0;
  const malformed = await evaluateGoldenSnap({
    maxSpendMicros: 1_000_000,
    runId,
    send: async () => {
      calls++;
      return null;
    },
  });
  expect(calls).toBe(1);
  expect(malformed.accountedMicros).toBe(16_000);
  expect(malformed.stopReason).toBe("uncertain_receipt");
  calls = 0;
  const duplicate = await evaluateGoldenSnap({
    maxSpendMicros: 1_000_000,
    runId,
    send: async () => {
      calls++;
      return response(0);
    },
  });
  expect(calls).toBe(2);
  expect(duplicate.accountedMicros).toBe(16_004);
  expect(duplicate.stopReason).toBe("uncertain_receipt");
});
test("test overrides cannot substitute private fixture text", async () => {
  const f = {
    ...fixtures[0],
    summary: "secret data from an unapproved production prompt",
  };
  const report = await evaluateGoldenSnap({
    maxSpendMicros: 16_000,
    runId,
    fixtures: [f],
    send: async (request) => {
      expect(request.state).not.toContain("secret data");
      expect(request.state).toContain(fixtures[0].summary);
      return response(0);
    },
  });
  expect(report.rows).toHaveLength(1);
});

test("durable receipt sink runs before dispatching next case and failure stops", async () => {
  let calls = 0;
  const persisted: string[] = [];
  await expect(
    evaluateGoldenSnap({
      maxSpendMicros: 1_000_000,
      runId,
      send: async () => response(calls++),
      onReceipt: async (row, accountedMicros) => {
        expect(calls).toBe(persisted.length + 1);
        expect(row.requestId).toBe(response(calls - 1).gateway.request_id);
        expect(accountedMicros).toBe(calls * 4);
        persisted.push(row.id);
        if (persisted.length === 2)
          throw new Error("synthetic report write failed");
      },
    }),
  ).rejects.toThrow("synthetic report write failed");
  expect(calls).toBe(2);
  expect(persisted).toEqual([fixtures[0].id, fixtures[1].id]);
});

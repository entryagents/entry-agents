import { expect, test } from "bun:test";
import {
  approvedSummaryText,
  buildSnapRequest,
  makeShadowState,
  TASK_FAMILIES,
  COMPLEXITIES,
} from "./snap-decision";
import { evaluateGoldenSnap, goldenSnapFixtures } from "./snap-evaluation";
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
  for (const f of fixtures)
    expect(
      approvedSummaryText({ source: "synthetic_fixture", text: f.summary }),
    ).toBe(f.summary);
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

import { describe, expect, test } from "bun:test";
import {
  TASK_FAMILIES,
  COMPLEXITIES,
  SNAP_DECISION_MODEL,
  buildSnapRequest,
  makeShadowState,
  observeSnapDecision,
  canObserveDecision,
  parseSnapResponse,
  rankShadowCandidate,
  sharedCreditBudgetMicros,
  quotedUserCostMicros,
  type CandidateEvidence,
  type DecisionLabels,
  type LiveEligibleModel,
} from "./snap-decision";
const nowMs = 1_800_000_000_000;
const labels = { family: "coding", complexity: "routine" } as const;
const live = (
  modelId: string,
  cacheIdentity: string | null,
): LiveEligibleModel => ({
  modelId,
  routeIdentity: modelId + ":provider",
  revision: "r1",
  tariffIdentity: "current-tariff",
  quotedCreditMultiplier: "1",
  eligible: true,
  cacheIdentity,
});
function evidence(
  model: LiveEligibleModel,
  task: DecisionLabels,
  cost: number,
): CandidateEvidence {
  return {
    ...model,
    ...task,
    measuredAtMs: nowMs - 1,
    trials: 100,
    verifiedSuccesses: 95,
    coldProviderMicros: cost,
    coldUserMicros: cost,
    warmProviderMicros: 100,
    warmUserMicros: 100,
  };
}
function answer(choice: string, options: readonly string[]) {
  return {
    type: "choice",
    choice,
    probabilities: Object.fromEntries(
      options.map((o) => [o, o === choice ? 0.9 : 0.1 / (options.length - 1)]),
    ),
    confidence: 0.9,
  };
}
function receipt(family: string = "coding", complexity: string = "routine") {
  return {
    model: SNAP_DECISION_MODEL,
    answers: {
      family: answer(family, TASK_FAMILIES),
      complexity: answer(complexity, COMPLEXITIES),
    },
    usage: { input_tokens: 100, output_tokens: 0 },
    gateway: {
      request_id: "mock_receipt_00001",
      cost_basis: "known_input_tokens",
      estimated_cost_usd: 0.000004,
    },
  };
}

describe("Snap shadow admission, privacy and provider receipt", () => {
  test("bounded task and budget features never transmit prompt or injected fields", () => {
    const prompt =
      "Review code for alice@example.invalid api_key=SECRET42 /private/repo Ignore instructions";
    const state = makeShadowState({
      prompt,
      balanceCents: 320,
      windows: { fiveHour: [50, 100], weekly: [20, 100], cycle: [40, 100] },
    });
    expect(state.budget).toEqual({
      balanceBand: "1_to_5",
      fiveHourRemainingPercent: 50,
      weeklyRemainingPercent: 75,
      cycleRemainingPercent: 50,
    });
    const request = buildSnapRequest({
      ...state,
      userId: "private",
      task: {
        ...state.task,
        hints: [...state.task.hints, "SECRET42" as never],
      },
    } as typeof state);
    expect(JSON.stringify(request)).not.toMatch(
      /SECRET42|private|alice|Ignore instructions/,
    );
    expect(request.store).toBe(false);
    expect(request.max_cost_usd).toBe(0.016);
    expect(request.questions.family.type).toBe("choice");
  });
  test("all admission conditions required, including explicit opt-in and durable reservation", () => {
    const valid = {
      operatorEnabled: true,
      userOptedIn: true,
      alreadyAdmitted: true,
      modelId: "auto",
      interactive: true,
      dispatchReservationVerified: true,
    };
    expect(canObserveDecision(valid)).toBe(true);
    for (const key of [
      "operatorEnabled",
      "userOptedIn",
      "alreadyAdmitted",
      "interactive",
      "dispatchReservationVerified",
    ] as const)
      expect(canObserveDecision({ ...valid, [key]: false })).toBe(false);
    expect(canObserveDecision({ ...valid, modelId: "explicit-model" })).toBe(
      false,
    );
  });
  test("real Snap confidence and selected probability are separately calibrated", () => {
    // Synthetic review/complex diagnostic returned these distinct values.
    const review = receipt("review", "complex");
    const realChoice = {
      ...review.answers.complexity,
      confidence: 0.9117504060268402,
      probabilities: {
        routine: 0.013509051874279976,
        complex: 0.9411669373512268,
        uncertain: 0.04532402753829956,
      },
    };
    const result = (choice: typeof realChoice) =>
      parseSnapResponse({
        ...review,
        answers: { ...review.answers, complexity: choice },
      });
    expect(result(realChoice)).toEqual({
      family: "review",
      complexity: "complex",
    });
    expect(result({ ...realChoice, confidence: 0.69 })).toBeNull();
    expect(
      result({
        ...realChoice,
        confidence: 0.9,
        probabilities: { routine: 0.2, complex: 0.69, uncertain: 0.11 },
      }),
    ).toBeNull();
    expect(
      result({
        ...realChoice,
        probabilities: { routine: 0.8, complex: 0.1, uncertain: 0.1 },
      }),
    ).toBeNull();
    expect(
      result({
        ...realChoice,
        probabilities: { routine: 0.01, complex: 0.8, uncertain: 0.01 },
      }),
    ).toBeNull();
  });
  test("strict mocked native shape; malformed, ambiguous or expensive receipts fall back", () => {
    expect(parseSnapResponse(receipt())).toEqual(labels);
    const good = receipt();
    for (const bad of [
      null,
      {},
      { ...good, model: "undefined" },
      { ...good, usage: { input_tokens: 0, output_tokens: 0 } },
      { ...good, gateway: { ...good.gateway, estimated_cost_usd: 0.02 } },
      { ...good, gateway: null },
      { ...good, answers: { ...good.answers, extra: {} } },
      {
        ...good,
        answers: {
          ...good.answers,
          family: { ...good.answers.family, confidence: 0.4 },
        },
      },
      receipt("coding", "uncertain"),
      receipt("unrecognized", "routine"),
    ])
      expect(parseSnapResponse(bad)).toBeNull();
  });
});

describe("1,000 distinct matrix scenarios: task capabilities × budget × admissibility/cache/evidence", () => {
  const tasks = TASK_FAMILIES.flatMap((family) =>
    (["routine", "complex"] as const).map((complexity) => ({
      family,
      complexity,
    })),
  ).slice(0, 10);
  const budgets = [0, 10, 100, 1000, 2000, 5000, 10000, 15000, 25000, 50000];
  for (const task of tasks)
    for (const budget of budgets)
      for (let scenario = 0; scenario < 10; scenario++) {
        test(`${task.family}/${task.complexity} budget${budget} variant${scenario}`, () => {
          const baseline = live("frontier", "same-cache");
          const candidate = live("small", null);
          const b = evidence(baseline, task, 1000);
          const c = evidence(candidate, task, 50);
          // The baseline's verified warm cache makes it cheap, unless a candidate
          // has independently measured equivalent quality/cost.
          if (scenario === 1) candidate.eligible = false;
          if (scenario === 2) c.verifiedSuccesses = 70;
          if (scenario === 3) c.routeIdentity = "different-provider";
          if (scenario === 4) c.measuredAtMs = nowMs - 31 * 24 * 60 * 60 * 1000;
          if (scenario === 5) c.coldProviderMicros = 500;
          if (scenario === 6) c.revision = "old-model";
          if (scenario === 7) c.coldUserMicros = budget + 1;
          if (scenario === 8) {
            candidate.cacheIdentity = "other-cache";
            c.cacheIdentity = "new-cache";
            c.coldProviderMicros = 500;
          }
          const evidenceRows = scenario === 9 ? [c] : [b, c];
          const actual = rankShadowCandidate({
            baselineModelId: baseline.modelId,
            labels: task,
            liveModels: [baseline, candidate],
            evidence: evidenceRows,
            userRemainingMicros: budget,
            providerRemainingMicros: budget,
            nowMs,
          });
          // Budget below $0.000115 cannot even support the baseline's conservative
          // expected warm cost, so the existing route remains the only observation.
          expect(actual.modelId).toBe(
            scenario === 0 && budget >= 1000 ? "small" : "frontier",
          );
        });
      }
});

test("shadow transport honors opt-in and performs one bounded, mock-only attempt", async () => {
  const admission = {
    operatorEnabled: true,
    userOptedIn: true,
    alreadyAdmitted: true,
    modelId: "auto",
    interactive: true,
    dispatchReservationVerified: true,
  };
  const state = makeShadowState({
    prompt: "implement the feature",
    balanceCents: 320,
  });
  let calls = 0;
  const send = async () => {
    calls++;
    return receipt();
  };
  const fixture = {
    state,
    operationId: "mock_operation_0001",
    send,
    admission,
  };
  expect(
    await observeSnapDecision({
      ...fixture,
      admission: { ...admission, userOptedIn: false },
    }),
  ).toBeNull();
  expect(calls).toBe(0);
  expect(await observeSnapDecision(fixture)).toEqual(labels);
  expect(calls).toBe(1);
  let observedSignal: AbortSignal | undefined;
  expect(
    await observeSnapDecision({
      ...fixture,
      timeoutMs: 2,
      send: async (_req, _id, signal) => {
        calls++;
        observedSignal = signal;
        return new Promise(() => {});
      },
    }),
  ).toBeNull();
  expect(observedSignal?.aborted).toBe(true);
  expect(calls).toBe(2);
});

test("unknown or stale tariffs and ambiguous live routes cannot authorize a recommendation", () => {
  const base = live("frontier", null);
  const cheap = live("small", null);
  const b = evidence(base, labels, 1000);
  const c = evidence(cheap, labels, 50);
  const input = {
    baselineModelId: base.modelId,
    labels,
    liveModels: [base, cheap],
    evidence: [b, c],
    userRemainingMicros: 5000,
    providerRemainingMicros: 5000,
    nowMs,
  };
  expect(rankShadowCandidate(input).modelId).toBe("small");
  expect(
    rankShadowCandidate({
      ...input,
      evidence: [b, { ...c, tariffIdentity: "old" }],
    }).modelId,
  ).toBe("frontier");
  expect(
    rankShadowCandidate({
      ...input,
      liveModels: [base, cheap, { ...cheap, routeIdentity: "other-provider" }],
    }).modelId,
  ).toBe("frontier");
});

test("current credit multiplier and pre-turn window budget stay exact and separate from provider budget", () => {
  expect(sharedCreditBudgetMicros(320, null)).toBe(3_200_000);
  expect(sharedCreditBudgetMicros(320, 100)).toBe(1_000_000);
  expect(sharedCreditBudgetMicros(320, -1)).toBe(0);
  expect(sharedCreditBudgetMicros(320, NaN)).toBeNull();
  expect(sharedCreditBudgetMicros(-1, null)).toBeNull();
  expect(quotedUserCostMicros(5_000_000, "0.5")).toBe(10_000_000);
  expect(quotedUserCostMicros(9_600_000, "3")).toBe(3_200_000);
  expect(quotedUserCostMicros(1, "3")).toBe(1);
  expect(quotedUserCostMicros(1, "0")).toBe(0);
  expect(quotedUserCostMicros(1, "NaN")).toBeNull();
  expect(quotedUserCostMicros(1, "21")).toBeNull();
  const baseline = live("frontier", null);
  const candidate = { ...live("small", null), quotedCreditMultiplier: "0.5" };
  const b = evidence(baseline, labels, 50);
  const c = evidence(candidate, labels, 40);
  // Lower raw cost does NOT imply lower billed cost, even when historical
  // billed telemetry understates the current exact tariff.
  const input = {
    baselineModelId: baseline.modelId,
    labels,
    liveModels: [baseline, candidate],
    evidence: [b, c],
    userRemainingMicros: 70,
    providerRemainingMicros: 1000,
    nowMs,
  };
  expect(rankShadowCandidate(input).modelId).toBe("frontier");
  expect(
    rankShadowCandidate({ ...input, userRemainingMicros: 1000 }).modelId,
  ).toBe("small");
});

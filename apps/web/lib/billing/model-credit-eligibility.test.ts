import { expect, mock, test } from "bun:test";
import {
  evaluateFreeTierCapacity,
  evaluateNonAdminModelCredit,
  evaluateResolvedFreeModelAccess,
} from "./model-credit-eligibility";
import {
  evaluatePersistedFreeDailyAllowance,
  FREE_DAILY_MESSAGE_LIMIT,
  isFreeDailyLimitExceeded,
} from "./free-daily-message-policy";
import { getPlanDefinition, PLAN_IDS } from "./plans";

mock.module("server-only", () => ({}));
const { parseAdminFreeTierModels } = await import("@/lib/db/platform-settings");
const blockedModel = {
  blockedCode: "MODEL_PLAN_REQUIRED",
  blockedNotice:
    "This model requires a paid plan. Upgrade your plan to chat with paid models.",
} as const;
const selectedIds = [
  null,
  "",
  "auto",
  "fixture/a",
  "fixture/b",
  "fixture/other",
] as const;
const denied = Symbol("denied");

test("source-preserving non-admin requested-model and balance decisions across actual plan and parsed config states", () => {
  const fixtures: readonly {
    raw: string | null;
    expected: readonly (string | null | typeof denied)[];
  }[] = [
    { raw: null, expected: [denied, denied, denied, denied, denied, denied] },
    { raw: "", expected: [denied, denied, denied, denied, denied, denied] },
    {
      raw: "__none__",
      expected: [denied, denied, denied, denied, denied, denied],
    },
    { raw: "__all__", expected: selectedIds },
    {
      raw: "fixture/a",
      expected: ["fixture/a", "fixture/a", denied, "fixture/a", denied, denied],
    },
    {
      raw: " fixture/b, fixture/a, , ",
      expected: [
        "fixture/b",
        "fixture/b",
        denied,
        "fixture/a",
        "fixture/b",
        denied,
      ],
    },
    {
      raw: "auto,fixture/a",
      expected: ["auto", "auto", "auto", "fixture/a", denied, denied],
    },
  ];
  let cases = 0;
  for (const planId of PLAN_IDS) {
    const plan = getPlanDefinition(planId);
    for (const f of fixtures) {
      const freeModelConfig = parseAdminFreeTierModels(f.raw);
      for (const [index, selectedModelId] of selectedIds.entries())
        for (const balanceCents of [-100, -1, 0, 1, 100, 9999]) {
          const result = evaluateNonAdminModelCredit({
            modelAccess: plan.modelAccess,
            selectedModelId,
            freeModelConfig,
            balanceCents,
          });
          const expectedSelected =
            plan.modelAccess === "starter-only"
              ? f.expected[index]
              : selectedModelId;
          if (expectedSelected === denied) expect(result).toEqual(blockedModel);
          else if (balanceCents <= 0)
            expect(result).toEqual({
              blockedCode: "PLAN_BALANCE_EXHAUSTED",
              blockedNotice:
                plan.modelAccess === "starter-only"
                  ? "Your free tier allowance has ended. Please upgrade your plan to continue using Entry."
                  : "Your credit balance is exhausted. Please add credits or upgrade your plan to continue chatting.",
            });
          else
            expect(result).toEqual({
              selectedModelId: expectedSelected,
              freeAllowedModelIds:
                plan.modelAccess === "starter-only" && !freeModelConfig.allowAll
                  ? freeModelConfig.allowedModelIds
                  : null,
            });
          cases++;
        }
    }
  }
  expect(cases).toBe(2772);
});

test("capacity copy and persisted-message threshold are unchanged", () => {
  expect(FREE_DAILY_MESSAGE_LIMIT).toBe(5);
  for (const reason of [null, "", "Temporarily full", "  "]) {
    expect(evaluateFreeTierCapacity({ enabled: true, reason })).toBeNull();
    expect(evaluateFreeTierCapacity({ enabled: false, reason })).toEqual({
      blockedCode: "FREE_TIER_TEMPORARILY_DISABLED",
      blockedNotice:
        reason ||
        "We're at capacity right now -- please check back in a little while.",
    });
  }
  for (const count of [0, 1, 2, 3, 4, 5]) {
    expect(isFreeDailyLimitExceeded(count)).toBe(false);
    expect(evaluatePersistedFreeDailyAllowance(count)).toBeNull();
  }
  for (const count of [6, 7, 8, 100, 1000]) {
    expect(isFreeDailyLimitExceeded(count)).toBe(true);
    expect(evaluatePersistedFreeDailyAllowance(count)).toEqual({
      blockedCode: "FREE_DAILY_LIMIT_REACHED",
      blockedNotice:
        "Daily free limit reached (5 messages per day). Upgrade to Plus or Builder to continue chatting.",
    });
  }
  expect(isFreeDailyLimitExceeded(12, 12)).toBe(false);
  expect(isFreeDailyLimitExceeded(13, 12)).toBe(true);
});

test("concrete Free access requires exact configured model, preserves unrestricted and allowed alternate", () => {
  for (const id of [
    null,
    "",
    "auto",
    "fixture/a",
    "fixture/b",
    "fixture/outside",
  ]) {
    expect(evaluateResolvedFreeModelAccess(id, null)).toBeNull();
    expect(evaluateResolvedFreeModelAccess(id, [])).toEqual(blockedModel);
  }
  expect(
    evaluateResolvedFreeModelAccess("fixture/a", ["fixture/a", "fixture/b"]),
  ).toBeNull();
  expect(
    evaluateResolvedFreeModelAccess("fixture/b", ["fixture/a", "fixture/b"]),
  ).toBeNull();
  expect(
    evaluateResolvedFreeModelAccess("fixture/outside", [
      "fixture/a",
      "fixture/b",
    ]),
  ).toEqual(blockedModel);
  expect(
    evaluateResolvedFreeModelAccess("fixture/outside", ["auto", "fixture/a"]),
  ).toEqual(blockedModel);
  expect(evaluateResolvedFreeModelAccess(null, ["fixture/a"])).toEqual(
    blockedModel,
  );
});

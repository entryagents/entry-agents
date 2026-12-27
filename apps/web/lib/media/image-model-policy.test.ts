import { expect, test } from "bun:test";
import { PLAN_IDS, getPlanDefinition } from "@/lib/billing/plans";
import {
  evaluateImageModelAccess,
  safeImageModelPolicy,
  parseImageModelPolicy,
  imageModelPolicySchema,
  imagePolicyExpandsAccess,
  imagePolicyNewModelIds,
} from "./image-model-policy";
import type { GatewayImageModel } from "./image-catalog";
const models: GatewayImageModel[] = [
  {
    id: "image-a",
    name: "A",
    provider: "fixture",
    costMicros: 19920,
    sizes: ["1536x1024"],
    defaultSize: "1536x1024",
  },
  {
    id: "image-b",
    name: "B",
    provider: "fixture",
    costMicros: 24720,
    sizes: ["1024x1024"],
    defaultSize: "1024x1024",
  },
];
const evaluate = (
  args: Partial<Parameters<typeof evaluateImageModelAccess>[0]> = {},
) =>
  evaluateImageModelAccess({
    planId: "builder_monthly",
    isAdmin: false,
    policy: safeImageModelPolicy(),
    catalog: models,
    preferredModelId: null,
    freeCapacityEnabled: true,
    ...args,
  });
test("all actual cadence and legacy aliases map through product plan catalog, default denied", () => {
  for (const planId of PLAN_IDS) {
    const value = evaluate({ planId });
    expect(value.tier).toBe(getPlanDefinition(planId).tier);
    expect(value).toMatchObject({
      configured: false,
      eligibleModels: [],
      resolvedModelId: null,
      reason: "platform-disabled",
    });
  }
  expect(evaluate({ planId: "invented-plan" }).tier).toBe("free");
  expect(evaluate({ isAdmin: true }).eligibleModels).toEqual([]);
});
test("separate tier allowlists and inherited eligible default; stale explicit preference cannot auto-switch", () => {
  const policy = safeImageModelPolicy("image-a");
  policy.enabled = true;
  policy.enabledModelIds = ["image-a", "image-b"];
  policy.tiers.builder = {
    enabled: true,
    allowedModelIds: ["image-a", "image-b"],
    defaultModelId: null,
  };
  policy.tiers.sprint = {
    enabled: true,
    allowedModelIds: ["image-b"],
    defaultModelId: null,
  };
  expect(evaluate({ policy }).resolvedModelId).toBe("image-a");
  expect(evaluate({ policy, preferredModelId: "image-b" })).toMatchObject({
    selection: "selected",
    resolvedModelId: "image-b",
  });
  expect(evaluate({ policy, preferredModelId: "removed" })).toMatchObject({
    selection: "unavailable",
    defaultModelId: "image-a",
    resolvedModelId: null,
  });
  const sprint = evaluate({ policy, planId: "sprint_weekly" });
  expect(sprint).toMatchObject({
    tier: "sprint",
    selection: "unset",
    defaultModelId: null,
    resolvedModelId: null,
    eligibleModels: [models[1]],
  });
  policy.tiers.sprint.defaultModelId = "image-b";
  expect(evaluate({ policy, planId: "plus" })).toMatchObject({
    tier: "sprint",
    resolvedModelId: "image-b",
  });
  expect(evaluate({ policy, planId: "scale_monthly" }).reason).toBe(
    "tier-disabled",
  );
  expect(
    evaluate({ policy, isAdmin: true, planId: "free" }).eligibleModels,
  ).toEqual(models);
  expect(evaluate({ policy, planId: "free" }).reason).toBe("tier-disabled");
});
test("Free explicitly opted in still requires global Free capacity; no broadened text model access", () => {
  const policy = safeImageModelPolicy("image-a");
  policy.enabled = true;
  policy.enabledModelIds = ["image-a", "image-b"];
  policy.tiers.free = {
    enabled: true,
    allowedModelIds: ["image-a"],
    defaultModelId: null,
  };
  expect(
    evaluate({ policy, planId: "free", freeCapacityEnabled: false }).reason,
  ).toBe("free-capacity");
  expect(
    evaluate({ policy, planId: "free", preferredModelId: "image-b" })
      .resolvedModelId,
  ).toBeNull();
  expect(evaluate({ policy, planId: "free" }).eligibleModels).toEqual([
    models[0],
  ]);
});
test("malformed policy denies; new admission vs restrictive edits distinguished", () => {
  const policy = safeImageModelPolicy("image-a");
  expect(
    imageModelPolicySchema.safeParse({ ...policy, version: 2 }).success,
  ).toBe(false);
  expect(
    parseImageModelPolicy({
      ...policy,
      enabled: true,
      tiers: {
        ...policy.tiers,
        builder: {
          enabled: true,
          allowedModelIds: ["image-a"],
          defaultModelId: "image-b",
        },
      },
    }),
  ).toEqual(safeImageModelPolicy());
  const next = structuredClone(policy);
  next.enabled = true;
  next.enabledModelIds.push("image-b");
  expect(imagePolicyExpandsAccess(policy, next)).toBe(true);
  next.tiers.builder = {
    enabled: true,
    allowedModelIds: ["image-b"],
    defaultModelId: "image-b",
  };
  expect(imagePolicyNewModelIds(policy, next)).toEqual(["image-b"]);
  expect(imagePolicyExpandsAccess(next, policy)).toBe(false);
  expect(evaluate({ policy: next, catalog: [] }).reason).toBe("no-models");
});

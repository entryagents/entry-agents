import { expect, mock, test } from "bun:test";
import {
  getDefaultModelDealsConfig,
  preserveLegacyModelDealRules,
  type ModelDealsConfig,
} from "@/lib/billing/model-deals";
import { previewBulkModelCreditEdit } from "@/lib/billing/model-credit-bulk";

let admin = true;
let policy = getDefaultModelDealsConfig();
const enabled = new Set(["astra", "gemini", "mythos-blocked", "missing"]);
class StaleModelDealPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaleModelDealPolicyError";
  }
}
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => ({ user: { id: "fixture-admin" } }),
}));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => admin }));
mock.module("@/lib/db/model-overrides", () => ({
  getEnabledModelIdSet: async () => enabled,
}));
mock.module("@/lib/models-with-context", () => ({
  fetchAllLanguageModelsForAdmin: async () => [
    { id: "astra", name: "Astra" },
    { id: "gemini", name: "Gemini" },
    { id: "disabled", name: "Disabled" },
    { id: "mythos-blocked", name: "Hard blocked" },
  ],
}));
mock.module("@/lib/billing/model-deals-store", () => ({
  getModelDealsConfig: async () => policy,
  saveModelDealsConfig: async (next: ModelDealsConfig, expected: string) => {
    if (expected !== policy.updatedAt)
      throw new StaleModelDealPolicyError("Refresh your settings.");
    policy = preserveLegacyModelDealRules(policy, {
      ...next,
      updatedAt: new Date(Date.parse(expected) + 1000).toISOString(),
    });
    return policy;
  },
  StaleModelDealPolicyError,
}));
const { GET, PUT } = await import("./route");

test("actual admin route exposes only enabled live non-hardblocked IDs, preserves stored historical rows and applies explicit bulk draft", async () => {
  policy = {
    ...getDefaultModelDealsConfig(),
    deals: [
      {
        modelId: "missing",
        label: "Saved unavailable",
        category: "mid",
        defaultRule: {
          enabled: true,
          stretchMultiplier: 1,
          creditValueMultiplier: 2,
        },
        byPlan: {},
      },
    ],
  };
  const res = await GET();
  expect(res.status).toBe(200);
  const draft = (await res.json()) as ModelDealsConfig & {
    enabledModelIds: string[];
  };
  expect(draft.enabledModelIds).toEqual(["astra", "gemini"]);
  expect(draft.deals.map((deal) => deal.modelId)).toEqual([
    "astra",
    "gemini",
    "disabled",
    "mythos-blocked",
    "missing",
  ]);
  const next = previewBulkModelCreditEdit(
    draft,
    new Set(draft.deals.map((d) => d.modelId)),
    new Set(draft.enabledModelIds),
    "paid",
    0.5,
  );
  expect(next.changedModelCount).toBe(2);
  const request = () =>
    new Request("https://fixture.invalid/api/admin/model-deals", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(next.config),
    });
  const saved = await PUT(request());
  expect(saved.status).toBe(200);
  expect(
    policy.deals.find((deal) => deal.modelId === "astra")?.byPlan
      .builder_monthly?.creditValueMultiplier,
  ).toBe(0.5);
  expect(
    policy.deals.find((deal) => deal.modelId === "disabled")?.byPlan,
  ).toEqual({});
  expect(
    policy.deals.find((deal) => deal.modelId === "missing")?.defaultRule
      .creditValueMultiplier,
  ).toBe(2);
  expect((await PUT(request())).status).toBe(409);
  admin = false;
  expect((await GET()).status).toBe(401);
  expect((await PUT(request())).status).toBe(401);
});

import { beforeEach, expect, mock, test } from "bun:test";
import { safeImageModelPolicy } from "./image-model-policy";
import type { GatewayImageModel } from "./image-catalog";
const catalog: GatewayImageModel[] = [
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
let policy = safeImageModelPolicy("image-a");
let preferred: string | null = null;
let plan = "builder_weekly";
let anchor: Date | null = new Date();
let admin = false;
let freeGate = true;
let catalogDown = false;
mock.module("server-only", () => ({}));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => admin }));
mock.module("@/lib/db/platform-settings", () => ({
  getFreeTierGateStatus: async () => ({ enabled: freeGate }),
}));
mock.module("@/lib/billing/credit-ledger", () => ({
  getUserBillingState: async (
    _id: string,
    opts?: { skipAutoRevert?: boolean },
  ) => {
    expect(opts?.skipAutoRevert).toBe(true);
    return { plan, billingCycleAnchor: anchor, creditBalanceCents: 100 };
  },
}));
mock.module("./image-catalog-server", () => ({
  fetchEligibleImageModels: async () => {
    if (catalogDown) throw new Error("fixture down");
    return catalog;
  },
}));
mock.module("./image-model-policy-store", () => ({
  readImageModelPolicy: async () => ({ policy, revision: 1 }),
  readPreferredImageModelId: async () => preferred,
}));
const { resolveUserImageModelSettings, resolveUserGatewayImageModel } =
  await import("./image-user-access");
beforeEach(() => {
  policy = safeImageModelPolicy("image-a");
  policy.enabled = true;
  policy.enabledModelIds = ["image-a", "image-b"];
  policy.tiers.builder = {
    enabled: true,
    allowedModelIds: ["image-a", "image-b"],
    defaultModelId: "image-b",
  };
  policy.tiers.free = {
    enabled: true,
    allowedModelIds: ["image-a"],
    defaultModelId: null,
  };
  preferred = null;
  plan = "builder_weekly";
  anchor = new Date();
  admin = false;
  freeGate = true;
  catalogDown = false;
});
test("expired cadence plan is evaluated as Free; stale personal selection never falls back", async () => {
  preferred = "image-b";
  expect(await resolveUserImageModelSettings("owner")).toMatchObject({
    tier: "builder",
    resolvedModelId: "image-b",
    selection: "selected",
    runtimeEnabled: false,
  });
  anchor = new Date(Date.now() - 8 * 86400_000);
  expect(await resolveUserImageModelSettings("owner")).toMatchObject({
    tier: "free",
    resolvedModelId: null,
    defaultModelId: "image-a",
    selection: "unavailable",
  });
  preferred = null;
  expect(await resolveUserImageModelSettings("owner")).toMatchObject({
    tier: "free",
    resolvedModelId: "image-a",
    selection: "default",
  });
  expect(await resolveUserGatewayImageModel("owner")).toBeNull(); // hard activation stop
});
test("Free capacity and catalog unavailable fail closed, admin still gets only globally enabled models", async () => {
  plan = "free";
  freeGate = false;
  expect(await resolveUserImageModelSettings("owner")).toMatchObject({
    eligibleModels: [],
    reason: "free-capacity",
  });
  admin = true;
  policy.enabledModelIds = ["image-a"];
  policy.tiers.builder.allowedModelIds = ["image-a"];
  policy.tiers.builder.defaultModelId = null;
  expect(await resolveUserImageModelSettings("admin")).toMatchObject({
    eligibleModels: [catalog[0]],
  });
  catalogDown = true;
  expect(await resolveUserImageModelSettings("admin")).toMatchObject({
    catalogAvailable: false,
    eligibleModels: [],
    resolvedModelId: null,
  });
});

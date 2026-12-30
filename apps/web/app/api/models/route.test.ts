import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { UserBillingState } from "@/lib/billing/credit-ledger";
import { getDefaultModelDealsConfig } from "@/lib/billing/model-deals";

interface MockGatewayModel extends Record<string, unknown> {
  id: string;
  name?: string;
  modelType: string;
  context_window?: number;
}

const gatewayModels: MockGatewayModel[] = [];
const requestedUrls: string[] = [];
const disabledModelIds = new Set<string>();
let gatewayError: unknown = null;
let configuredFreeModels: string | null = null;
let freeTierGate = { enabled: true, reason: null as string | null };
let currentSession: {
  authProvider?: "vercel" | "github";
  user: { id: string; email?: string; username?: string; avatar?: string };
} | null = null;
let billingState: UserBillingState;
let billingMissing = false;
let billingLookupError = false;
let dealsUnavailable = false;
let testAdmin = false;
let testAutoModeEnabled = true;
let previewAllowed = false;
const previewReads = mock(
  async (userId: string) => previewAllowed && userId === "pilot-owner",
);
let dealsConfig = getDefaultModelDealsConfig();

function defaultBillingState(): UserBillingState {
  return {
    plan: "builder_monthly",
    creditBalanceCents: 1000,
    planGrantBalanceCents: 1000,
    billingCycleAnchor: null,
    billingCustomerCode: null,
    billingSubscriptionCode: null,
  };
}

const originalFetch = globalThis.fetch;
const originalGatewayBaseUrl = process.env.GATEWAY_BASE_URL;
const originalGatewayApiKey = process.env.GATEWAY_API_KEY;
const GATEWAY_BASE_URL = "https://entry-gateway.test";

function getRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

mock.module("server-only", () => ({}));
const realDbUsers = await import("@/lib/db/users");
const realSessionGetServerSession =
  await import("@/lib/session/get-server-session");
const realPlatformSettings = await import("@/lib/db/platform-settings");
mock.module("@/lib/session/get-server-session", () => ({
  ...realSessionGetServerSession,
  getServerSession: async () => currentSession,
}));
mock.module("@/lib/db/users", () => ({
  ...realDbUsers,
  isUserAdmin: async () => testAdmin,
}));
mock.module("@/lib/db/platform-settings", () => ({
  ...realPlatformSettings,
  getFreeTierGateStatus: async () => freeTierGate,
  getFreeTierModelId: async () => configuredFreeModels,
  getAutoModeEnabled: async () => testAutoModeEnabled,
}));
mock.module("@/lib/model-routing/snap-runtime-store", () => ({
  getSnapPilotPreviewAvailability: previewReads,
}));
mock.module("@/lib/billing/model-deals-store", () => ({
  getModelDealsConfig: async () => {
    if (dealsUnavailable) throw new Error("deals unavailable");
    return dealsConfig;
  },
}));
mock.module("@/lib/billing/credit-ledger", () => ({
  getUserBillingState: async () => {
    if (billingLookupError) throw new Error("billing database unavailable");
    return billingMissing ? null : billingState;
  },
}));
// Keep actual availability logic; the current admin policy is explicit
// allowlisting, not an empty denylist.
mock.module("@/lib/db/model-overrides", () => ({
  getEnabledModelIdSet: async () =>
    new Set(
      gatewayModels.map((m) => m.id).filter((id) => !disabledModelIds.has(id)),
    ),
}));

const routeModulePromise = import("./route");

beforeEach(async () => {
  const modelsModule = await import("@/lib/models-with-context");
  modelsModule.__resetGatewayModelsCacheForTests();
  gatewayModels.length = 0;
  requestedUrls.length = 0;
  disabledModelIds.clear();
  gatewayError = null;
  currentSession = null;
  configuredFreeModels = null;
  freeTierGate = { enabled: true, reason: null };
  billingState = defaultBillingState();
  billingLookupError = false;
  billingMissing = false;
  dealsUnavailable = false;
  testAdmin = false;
  testAutoModeEnabled = true;
  previewAllowed = false;
  previewReads.mockClear();
  dealsConfig = getDefaultModelDealsConfig();
  process.env.GATEWAY_BASE_URL = GATEWAY_BASE_URL;
  process.env.GATEWAY_API_KEY = "test-gateway-key";
  globalThis.fetch = mock((input: RequestInfo | URL) => {
    const url = getRequestUrl(input);
    requestedUrls.push(url);
    if (url === `${GATEWAY_BASE_URL}/models`) {
      return Promise.resolve(
        gatewayError
          ? Response.json(gatewayError, { status: 500 })
          : Response.json({ data: gatewayModels }),
      );
    }
    if (url === `${GATEWAY_BASE_URL}/health`) {
      // No explicit routedModels restriction; allowlist enforcement remains real.
      return Promise.resolve(Response.json({ ok: true }));
    }
    throw new Error(`Unexpected network request: ${url}`);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalGatewayBaseUrl === undefined) delete process.env.GATEWAY_BASE_URL;
  else process.env.GATEWAY_BASE_URL = originalGatewayBaseUrl;
  if (originalGatewayApiKey === undefined) delete process.env.GATEWAY_API_KEY;
  else process.env.GATEWAY_API_KEY = originalGatewayApiKey;
});

async function getModelsResponse() {
  const { GET } = await routeModulePromise;
  return GET(new Request("https://entry-agents.dev/api/models"));
}

describe("/api/models authoritative gateway catalog", () => {
  test("private Auto preview is account-bound without enabling global Auto", async () => {
    currentSession = { user: { id: "pilot-owner" } };
    gatewayModels.push({ id: "fixture/model", modelType: "language" });
    testAutoModeEnabled = false;
    previewAllowed = true;
    testAdmin = false;
    let response = await getModelsResponse();
    let body = await response.json();
    expect(body.autoModeEnabled).toBe(false);
    expect(body.snapPilotPreviewAccountId).toBeUndefined();
    expect(previewReads).not.toHaveBeenCalled();
    testAdmin = true;
    response = await getModelsResponse();
    body = await response.json();
    expect(body.autoModeEnabled).toBe(false);
    expect(body.snapPilotPreviewAccountId).toBe("pilot-owner");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe("Cookie");
    expect(previewReads).toHaveBeenCalledWith("pilot-owner");
    previewAllowed = false;
    expect(
      (await (await getModelsResponse()).json()).snapPilotPreviewAccountId,
    ).toBeUndefined();
    previewAllowed = true;
    currentSession = { user: { id: "other-admin" } };
    expect(
      (await (await getModelsResponse()).json()).snapPilotPreviewAccountId,
    ).toBeUndefined();
    currentSession = { user: { id: "pilot-owner" } };
    testAutoModeEnabled = true;
    body = await (await getModelsResponse()).json();
    expect(body.autoModeEnabled).toBe(true);
    expect(body.snapPilotPreviewAccountId).toBeUndefined();
  });

  test("publishes only the current account and available models' plan-specific credit values", async () => {
    currentSession = { user: { id: "paid-owner" } };
    billingState.creditBalanceCents = 320;
    billingState.planGrantBalanceCents = 200;
    gatewayModels.push(
      { id: "openai/astra", modelType: "language" },
      { id: "anthropic/opus", modelType: "language" },
      { id: "other/flash", modelType: "language" },
    );
    disabledModelIds.add("anthropic/opus");
    dealsConfig.deals = [
      {
        modelId: "openai/astra",
        label: "Astra",
        category: "frontier",
        defaultRule: { enabled: true, stretchMultiplier: 0.75 },
        byPlan: { builder_monthly: { enabled: true, stretchMultiplier: 0.5 } },
      },
      {
        modelId: "anthropic/opus",
        label: "Opus",
        category: "frontier",
        defaultRule: { enabled: true, stretchMultiplier: 0.5 },
        byPlan: {},
      },
    ];
    const response = await getModelsResponse();
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe("Cookie");
    expect((await response.json()).modelCreditValues).toEqual({
      accountId: "paid-owner",
      planId: "builder_monthly",
      creditBalanceCents: 320,
      dealsUpdatedAt: dealsConfig.updatedAt,
      byModel: { "openai/astra": 0.5, "other/flash": 1 },
    });
    billingState.plan = "scale_weekly";
    billingState.creditBalanceCents = 1700;
    billingState.planGrantBalanceCents = 500;
    dealsConfig.deals[0].defaultRule.stretchMultiplier = 0.6;
    expect(
      (await (await getModelsResponse()).json()).modelCreditValues,
    ).toEqual({
      accountId: "paid-owner",
      planId: "scale_weekly",
      creditBalanceCents: 1700,
      dealsUpdatedAt: dealsConfig.updatedAt,
      byModel: { "openai/astra": 0.6, "other/flash": 1 },
    });
    // Fresh current balance is included without exposing another account.
    currentSession = { user: { id: "another-owner" } };
    billingState.creditBalanceCents = 0;
    const exhausted = await (await getModelsResponse()).json();
    expect(exhausted.modelCreditValues).toMatchObject({
      accountId: "another-owner",
      creditBalanceCents: 0,
    });
    expect(exhausted.creditGate).toMatchObject({ blocked: true, kind: "paid" });
    // Actual ledger balance may be negative after a final settled debit.
    // It is exhausted, not a temporary billing error or a negative quote.
    for (const [plan, kind] of [
      ["builder_monthly", "paid"],
      ["free", "free"],
    ] as const) {
      billingState.plan = plan;
      billingState.creditBalanceCents = -25;
      const exhaustedNegative = await (await getModelsResponse()).json();
      expect(exhaustedNegative.modelCreditValues).toMatchObject({
        creditBalanceCents: 0,
      });
      expect(exhaustedNegative.creditGate).toMatchObject({
        blocked: true,
        kind,
      });
      expect(billingState.creditBalanceCents).toBe(-25);
    }
    for (const invalidBalance of [1.5, NaN, Infinity]) {
      billingState.creditBalanceCents = invalidBalance;
      const invalid = await (await getModelsResponse()).json();
      expect(invalid.modelCreditValues).toBeNull();
      expect(invalid.creditGate).toMatchObject({ blocked: true, kind: null });
    }
    billingState.creditBalanceCents = 1700;
    dealsUnavailable = true;
    expect(
      (await (await getModelsResponse()).json()).modelCreditValues,
    ).toBeNull();
    dealsUnavailable = false;
    currentSession = null;
    expect(
      (await (await getModelsResponse()).json()).modelCreditValues,
    ).toBeNull();
  });

  test("billing lookup outage or missing row cannot fabricate Free or zero credits", async () => {
    currentSession = { user: { id: "billing-unknown" } };
    for (const outage of [true, false]) {
      billingLookupError = outage;
      billingMissing = true;
      const response = await getModelsResponse();
      expect(response.ok).toBe(true);
      const body = await response.json();
      expect(body.userPlan).toBeNull();
      expect(body.modelCreditValues).toBeNull();
      expect(body.creditGate).toMatchObject({ blocked: true, kind: null });
      expect(body.creditGate.reason).toContain("temporarily unavailable");
      expect(body.freeTierGate).toBeNull();
    }
  });

  test("uses only gateway context windows and excludes non-language models", async () => {
    gatewayModels.push(
      {
        id: "openai/gpt-5.3-codex",
        modelType: "language",
        context_window: 200_000,
      },
      {
        id: "anthropic/claude-opus-4.6",
        modelType: "language",
        context_window: 200_000,
      },
      {
        id: "openai/gpt-4o-mini",
        modelType: "language",
        context_window: 128_000,
      },
      { id: "openai/image-gen", modelType: "image", context_window: 200_000 },
    );
    const response = await getModelsResponse();
    expect(response.ok).toBe(true);
    const body = await response.json();
    expect(
      body.models.map((m: MockGatewayModel) => [m.id, m.context_window]),
    ).toEqual([
      ["openai/gpt-5.3-codex", 200_000],
      ["anthropic/claude-opus-4.6", 200_000],
      ["openai/gpt-4o-mini", 128_000],
    ]);
    expect(requestedUrls).toContain(`${GATEWAY_BASE_URL}/models`);
    expect(requestedUrls.every((url) => url.startsWith(GATEWAY_BASE_URL))).toBe(
      true,
    );
  });

  test("keeps exact gateway version context and missing metadata unknown", async () => {
    gatewayModels.push(
      {
        id: "openai/gpt-5.3-codex-2026-02-15",
        modelType: "language",
        context_window: 200_000,
      },
      { id: "anthropic/claude-haiku-4.5", modelType: "language" },
    );
    const response = await getModelsResponse();
    expect(response.ok).toBe(true);
    const body = await response.json();
    expect(body.models[0].context_window).toBe(200_000);
    expect(body.models[1].context_window).toBeUndefined();
    expect(body.models[1].cost).toBeUndefined();
  });

  test("preserves gateway cost and tier metadata", async () => {
    const cost = { input: 1.25, output: 10, context_over_200k: { input: 2.5 } };
    gatewayModels.push({
      id: "openai/gpt-5.3-codex",
      modelType: "language",
      context_window: 200_000,
      cost,
    });
    const response = await getModelsResponse();
    expect(response.ok).toBe(true);
    expect((await response.json()).models[0]).toMatchObject({
      id: "openai/gpt-5.3-codex",
      context_window: 200_000,
      cost,
    });
  });

  test("excludes hard-blocked and non-enabled models, even for paid sessions", async () => {
    gatewayModels.push(
      { id: "kimi-k3", modelType: "language" },
      { id: "openai/gpt-5.3-codex", modelType: "language" },
      { id: "anthropic/claude-haiku-4.5", modelType: "language" },
    );
    disabledModelIds.add("openai/gpt-5.3-codex");
    currentSession = {
      authProvider: "vercel",
      user: { id: "paid-user", email: "person@example.com" },
    };
    const response = await getModelsResponse();
    expect(response.ok).toBe(true);
    expect(
      (await response.json()).models.map((m: MockGatewayModel) => m.id),
    ).toEqual(["anthropic/claude-haiku-4.5"]);
  });

  test("returns an explicit failure on upstream HTTP or malformed model response", async () => {
    gatewayError = { response: { models: [{ id: "openai/gpt-5.4" }] } };
    expect((await getModelsResponse()).status).toBe(500);
    gatewayError = null;
    gatewayModels.push({
      id: "openai/gpt-5.4",
      modelType: "language",
      context_window: -1,
    });
    expect((await getModelsResponse()).status).toBe(500);
  });

  test("paid subscribers do not receive the free-tier capacity block", async () => {
    gatewayModels.push({
      id: "anthropic/claude-haiku-4.5",
      modelType: "language",
    });
    currentSession = { authProvider: "vercel", user: { id: "paid-user" } };
    freeTierGate = {
      enabled: false,
      reason: "Free tier is currently at capacity.",
    };
    const response = await getModelsResponse();
    expect(response.ok).toBe(true);
    const body = await response.json();
    expect(body.userPlan).toEqual({
      id: "builder_monthly",
      modelAccess: "all",
    });
    expect(body.freeTierGate).toBeNull();
  });

  test("returns the capacity block and admin model allowlist for free users", async () => {
    gatewayModels.push(
      { id: "anthropic/claude-haiku-4.5", modelType: "language" },
      { id: "openai/gpt-4o-mini", modelType: "language" },
    );
    currentSession = { authProvider: "vercel", user: { id: "free-user" } };
    billingState = {
      ...defaultBillingState(),
      plan: "free",
      creditBalanceCents: 50,
    };
    configuredFreeModels = "anthropic/claude-haiku-4.5";
    freeTierGate = {
      enabled: false,
      reason: "Free tier is currently at capacity.",
    };
    const response = await getModelsResponse();
    expect(response.ok).toBe(true);
    const body = await response.json();
    expect(body.userPlan).toEqual({ id: "free", modelAccess: "starter-only" });
    expect(body.freeTierGate).toEqual(freeTierGate);
    expect(body.freePlanModelId).toBe("anthropic/claude-haiku-4.5");
    expect(body.freeTierAllowedModelIds).toEqual([
      "anthropic/claude-haiku-4.5",
    ]);
  });

  test("free-tier empty config does not invent unlocked IDs; explicit all is honored", async () => {
    currentSession = { authProvider: "vercel", user: { id: "free-user" } };
    billingState = {
      ...defaultBillingState(),
      plan: "free",
      creditBalanceCents: 50,
    };
    gatewayModels.push({
      id: "anthropic/claude-haiku-4.5",
      modelType: "language",
    });
    const first = await getModelsResponse();
    expect(first.ok).toBe(true);
    const firstBody = await first.json();
    expect(firstBody.freeTierAllowedModelIds).toEqual([]);
    expect(firstBody.freePlanModelId).toBeNull();
    expect(firstBody.userPlan.modelAccess).toBe("starter-only");
    configuredFreeModels = "__all__";
    const second = await getModelsResponse();
    expect(second.ok).toBe(true);
    expect((await second.json()).userPlan.modelAccess).toBe("all");
  });
});

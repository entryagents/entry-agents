import { makeGatewayPng } from "./gateway-image-fixture";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { GatewayImageModel } from "./image-catalog";
import type { ImageClaim } from "./image-dispatch-store";
const model: GatewayImageModel = {
  id: "image-fixture",
  name: "Fixture",
  provider: "fixture",
  costMicros: 24720,
  sizes: ["1024x1024"],
  defaultSize: "1024x1024",
  quality: "low",
};
const claim: ImageClaim = {
  id: "a".repeat(64),
  userId: "owner",
  sessionId: "session",
  chatId: "chat",
  workflowRunId: "run",
  messageId: "msg",
  modelId: model.id,
  provider: model.provider,
  priceMicros: model.costMicros,
};
let enabled = false;
let gatewayCalls = 0;
let settledCalls = 0;
let unknownCalls = 0;
let verifiedCalls = 0;
let receiptFailure = false;
let settlementFailure = false;
let storageFailure = false;
let attachedCalls = 0;
let claimAllowed = true;
let configured = true;
let currentModel: GatewayImageModel | null = model;
const originalFetch = globalThis.fetch;
const png = makeGatewayPng();

mock.module("server-only", () => ({}));
const { imageDimensions } = await import("./image-catalog");
mock.module("./image-catalog", () => ({
  imageDimensions,
  isGatewayImageGenerationEnabled: () => enabled,
}));
mock.module("./image-catalog-server", () => ({
  resolveDefaultGatewayImageModel: async () => currentModel,
}));
mock.module("./image-dispatch-store", () => ({
  claimImageDispatch: async () => (claimAllowed ? claim : null),
  markImageDispatchUnknown: async () => {
    unknownCalls++;
  },
  markImageReceiptVerified: async () => {
    verifiedCalls++;
    return true;
  },
  attachImageArtifactCandidate: async () => true,
  confirmImageArtifact: async () => {
    attachedCalls++;
    return true;
  },
  settleImageDispatch: async () => {
    settledCalls++;
    if (settlementFailure) throw new Error("fixture-db");
    return { balanceCents: 10, duplicate: false };
  },
}));
mock.module("./image-artifacts", () => ({
  isImageStorageConfigured: () => true,
  prepareImageArtifact: () => ({
    key: "fixture",
    sha256: "fixture",
    bytes: 12,
  }),
  stageImageArtifact: async () =>
    storageFailure ? null : { key: "fixture", sha256: "fixture", bytes: 12 },
}));
const { createGatewayImageContext } = await import("./gateway-image-service");
const priorBase = process.env.GATEWAY_BASE_URL;
const priorKey = process.env.GATEWAY_API_KEY;
const priorBlob = process.env.BLOB_READ_WRITE_TOKEN;
beforeEach(() => {
  enabled = false;
  gatewayCalls = 0;
  settledCalls = 0;
  unknownCalls = 0;
  verifiedCalls = 0;
  receiptFailure = false;
  settlementFailure = false;
  storageFailure = false;
  attachedCalls = 0;
  claimAllowed = true;
  configured = true;
  currentModel = model;
  process.env.GATEWAY_BASE_URL = "https://gateway.fixture.invalid/v1";
  process.env.GATEWAY_API_KEY = "fixture-not-real";
  delete process.env.BLOB_READ_WRITE_TOKEN;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(
        "https://gateway.fixture.invalid/v1/images/generations",
      );
      expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(claim.id);
      gatewayCalls++;
      return Response.json(
        {
          id: "fixture-receipt-20261227",
          operation_id: claim.id,
          model: model.id,
          usage: { images: 1, cost_usd: receiptFailure ? 1 : 0.02472 },
          data: [{ b64_json: png }],
        },
        { headers: { "x-gateway-request-id": "fixture-receipt-20261227" } },
      );
    },
    { preconnect: () => {} },
  );
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [name, value] of [
    ["GATEWAY_BASE_URL", priorBase],
    ["GATEWAY_API_KEY", priorKey],
    ["BLOB_READ_WRITE_TOKEN", priorBlob],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
function context(allow = true, onSettled = mock(() => {})) {
  if (!configured) delete process.env.GATEWAY_API_KEY;
  return createGatewayImageContext(claim, {
    enforceCreditBlock: false,
    maySpend: () => allow,
    onSettled,
  });
}
const input = {
  prompt: "Synthetic tile",
  aspectRatio: "1:1" as const,
  toolCallId: "call-id",
};

test("disabled, absent configuration, absent catalog and insufficient budget do not dispatch", async () => {
  expect(await context()).toBeUndefined();
  enabled = true;
  configured = false;
  expect(await context()).toBeUndefined();
  configured = true;
  process.env.GATEWAY_API_KEY = "fixture-not-real";
  currentModel = null;
  expect(await context()).toBeUndefined();
  currentModel = model;
  expect(await context(false)).toBeUndefined();
  expect(gatewayCalls).toBe(0);
});
test("valid claimed callback reaches the real gateway parser and settles once before inline output", async () => {
  enabled = true;
  const onSettled = mock(() => {});
  const ctx = await context(true, onSettled);
  expect(ctx).toBeDefined();
  const result = await ctx!.generate(input);
  expect(result).toMatchObject({
    costUsd: 0.02472,
    model: model.id,
    url: `/api/media/generated-images/${claim.id}`,
  });
  expect(gatewayCalls).toBe(1);
  expect(verifiedCalls).toBe(1);
  expect(settledCalls).toBe(1);
  expect(onSettled).toHaveBeenCalledWith(24720, 10);
  expect(unknownCalls).toBe(0);
});
test("duplicate claim cannot dispatch", async () => {
  enabled = true;
  claimAllowed = false;
  const ctx = await context();
  await expect(ctx!.generate(input)).rejects.toThrow("image_unavailable");
  expect(gatewayCalls).toBe(0);
});
test("gateway failure records unknown, never settles, never retries provider or echoes error", async () => {
  enabled = true;
  receiptFailure = true;
  const ctx = await context();
  await expect(ctx!.generate(input)).rejects.toThrow("image_unavailable");
  expect(gatewayCalls).toBe(1);
  expect(verifiedCalls).toBe(0);
  expect(settledCalls).toBe(0);
  expect(unknownCalls).toBe(1);
});
test("DB acknowledgement retries only DB, no additional provider dispatch and no result on failure", async () => {
  enabled = true;
  settlementFailure = true;
  const ctx = await context();
  await expect(ctx!.generate(input)).rejects.toThrow("image_unavailable");
  expect(gatewayCalls).toBe(1);
  expect(verifiedCalls).toBe(1);
  expect(attachedCalls).toBe(3);
  expect(settledCalls).toBe(3);
  expect(unknownCalls).toBe(1);
});
test("disable after capability creation or unsupported aspect blocks prior to claim/dispatch", async () => {
  enabled = true;
  const ctx = await context();
  await expect(
    ctx!.generate({ ...input, aspectRatio: "9:16" }),
  ).rejects.toThrow("image_unavailable");
  enabled = false;
  await expect(ctx!.generate(input)).rejects.toThrow("image_unavailable");
  expect(gatewayCalls).toBe(0);
});

test("storage failure retains verified provider receipt but never settles or regenerates", async () => {
  enabled = true;
  storageFailure = true;
  const ctx = await context();
  await expect(ctx!.generate(input)).rejects.toThrow("image_unavailable");
  expect(gatewayCalls).toBe(1);
  expect(verifiedCalls).toBe(1);
  expect(attachedCalls).toBe(0);
  expect(settledCalls).toBe(0);
});

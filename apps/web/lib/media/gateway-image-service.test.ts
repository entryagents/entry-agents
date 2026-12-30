import { makeGatewayPng } from "./gateway-image-fixture";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { GatewayImageModel } from "./image-catalog";
import { getImageGatewayAuthority } from "./gateway-image-transport";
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
let settlementRecovered = false;
let recoveryCalls = 0;
let storageFailure = false;
let attachedCalls = 0;
let claimAllowed = true;
let claimCalls = 0;
let lastBinding: unknown;
let configured = true;
let coordinatedRefusal = false;
let refusalReads = 0;
let refusalSettlements = 0;
let recoveryClaim: ImageClaim | null = null;
let claimPrice = 0;
let settledPrice = 0;
let currentModel: GatewayImageModel | null = model;
const originalFetch = globalThis.fetch;
const png = makeGatewayPng();

mock.module("server-only", () => ({}));
const { imageDimensions, quoteImagePair, minImageTariffMicros } =
  await import("./image-catalog");
mock.module("./image-catalog", () => ({
  imageDimensions,
  quoteImagePair,
  minImageTariffMicros,
  isGatewayImageGenerationEnabled: () => enabled,
}));
mock.module("./image-user-access", () => ({
  resolveUserGatewayImageModel: async () => currentModel,
}));
mock.module("./image-dispatch-store", () => ({
  claimImageDispatch: async (
    _identity: unknown,
    selected: GatewayImageModel,
    _enforceCreditBlock: boolean,
    binding: unknown,
  ) => {
    claimCalls++;
    lastBinding = binding;
    claimPrice = selected.costMicros;
    if (!claimAllowed) return null;
    const result = { ...claim, priceMicros: selected.costMicros };
    if (!coordinatedRefusal) return result;
    recoveryClaim = {
      ...result,
      sharedCreditScope: {
        owner: claim.userId,
        attempt: claim.id,
        producer: "image",
        model: claim.modelId,
        tariff: "b".repeat(64),
      },
      refusalQuote: {
        gatewayAuthority: getImageGatewayAuthority()!,
        size: "1024x1024",
        quality: "low",
        version: "c".repeat(64),
      },
    };
    return recoveryClaim;
  },
  findImageRefusalClaim: async () => recoveryClaim,
  settleImagePreflightRefusal: async (
    _claim: ImageClaim,
    receipt: { receiptId: string },
  ) => {
    refusalSettlements++;
    expect(receipt.receiptId).toBe("gwi_11111111-1111-4111-8111-111111111111");
    return true;
  },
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
  readSettledImageDispatch: async (
    selectedClaim: ImageClaim,
    receipt: string,
    costMicros: number,
    pointer: unknown,
  ) => {
    recoveryCalls++;
    expect(selectedClaim).toMatchObject(claim);
    expect(receipt).toBe("fixture-receipt-20261227");
    expect(costMicros).toBe(24720);
    expect(pointer).toEqual({ key: "fixture", sha256: "fixture", bytes: 12 });
    return settlementRecovered ? { balanceCents: 8, duplicate: true } : null;
  },
  settleImageDispatch: async (
    _claim: unknown,
    _receipt: string,
    costMicros: number,
  ) => {
    settledCalls++;
    settledPrice = costMicros;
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
  settlementRecovered = false;
  recoveryCalls = 0;
  storageFailure = false;
  attachedCalls = 0;
  claimAllowed = true;
  claimCalls = 0;
  lastBinding = undefined;
  configured = true;
  coordinatedRefusal = false;
  refusalReads = 0;
  refusalSettlements = 0;
  recoveryClaim = null;
  claimPrice = 0;
  settledPrice = 0;
  currentModel = model;
  process.env.GATEWAY_BASE_URL = "https://gateway.fixture.invalid/v1";
  process.env.GATEWAY_API_KEY = "fixture-not-real";
  delete process.env.BLOB_READ_WRITE_TOKEN;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/images/operation-status")) {
        refusalReads++;
        const id = "gwi_11111111-1111-4111-8111-111111111111";
        const req = JSON.parse(String(init?.body));
        return Response.json(
          {
            receipt: {
              id,
              operation_id: claim.id,
              model: req.model,
              size: req.size,
              quality: req.quality,
              image_quote_version: req.image_quote_version,
              quoted_cost_usd: req.max_cost_usd,
              status: "provider_refused_before_dispatch",
              usage: { images: 0, cost_usd: 0 },
            },
          },
          { headers: { "x-gateway-request-id": id } },
        );
      }
      expect(String(input)).toBe(
        "https://gateway.fixture.invalid/v1/images/generations",
      );
      expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(claim.id);
      gatewayCalls++;
      if (coordinatedRefusal) return new Response(null, { status: 422 });
      const request = JSON.parse(String(init?.body)) as {
        size: string;
        quality?: string;
        max_cost_usd: number;
        image_quote_version?: string;
      };
      return Response.json(
        {
          id: "fixture-receipt-20261227",
          operation_id: claim.id,
          model: model.id,
          usage: {
            images: 1,
            cost_usd: receiptFailure ? 1 : request.max_cost_usd,
          },
          ...(request.image_quote_version
            ? {
                size: request.size,
                quality: request.quality,
                image_quote_version: request.image_quote_version,
              }
            : {}),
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
  expect(claimCalls).toBe(0);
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
  expect(recoveryCalls).toBe(0);
  expect(onSettled).toHaveBeenCalledTimes(1);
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
  const onSettled = mock(() => {});
  const ctx = await context(true, onSettled);
  await expect(ctx!.generate(input)).rejects.toThrow("image_unavailable");
  expect(gatewayCalls).toBe(1);
  expect(verifiedCalls).toBe(1);
  expect(attachedCalls).toBe(3);
  expect(settledCalls).toBe(3);
  expect(recoveryCalls).toBe(1);
  expect(onSettled).not.toHaveBeenCalled();
  expect(unknownCalls).toBe(1);
});
test("lost settlement acknowledgements recover the exact paid image once without a new dispatch", async () => {
  enabled = true;
  settlementFailure = true;
  settlementRecovered = true;
  const onSettled = mock(() => {});
  const ctx = await context(true, onSettled);
  const result = await ctx!.generate(input);
  expect(result).toMatchObject({
    costUsd: 0.02472,
    model: model.id,
    url: `/api/media/generated-images/${claim.id}`,
  });
  expect(gatewayCalls).toBe(1);
  expect(verifiedCalls).toBe(1);
  expect(settledCalls).toBe(3);
  expect(recoveryCalls).toBe(1);
  expect(onSettled).toHaveBeenCalledTimes(1);
  expect(onSettled).toHaveBeenCalledWith(24720, 8);
  expect(unknownCalls).toBe(0);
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

test("agent quality override reserves and settles the selected matrix price, not default", async () => {
  enabled = true;
  currentModel = {
    ...model,
    tariffs: [
      { size: "1024x1024", quality: "low", costMicros: 24720 },
      { size: "1024x1024", quality: "high", costMicros: 107000 },
    ],
    quoteVersion: "c".repeat(64),
  };
  const onSettled = mock(() => {});
  const ctx = await context(true, onSettled);
  expect(ctx?.qualities).toEqual(["low", "high"]);
  await expect(
    ctx!.generate({ ...input, quality: "unsupported" }),
  ).rejects.toThrow("image_unavailable");
  expect(gatewayCalls).toBe(0);
  const result = await ctx!.generate({ ...input, quality: "high" });
  expect(result).toMatchObject({
    costUsd: 0.107,
    quality: "high",
    size: "1024x1024",
  });
  expect(claimPrice).toBe(107000);
  expect(lastBinding).toEqual({
    prompt: input.prompt,
    gatewayAuthority: getImageGatewayAuthority(),
    size: "1024x1024",
    quality: "high",
    quoteVersion: "c".repeat(64),
  });
  expect(settledPrice).toBe(107000);
  expect(onSettled).toHaveBeenCalledWith(107000, 10);
  expect(gatewayCalls).toBe(1);
});
test("saved selected image access removed after capability creation never falls back", async () => {
  enabled = true;
  const ctx = await context();
  currentModel = null;
  await expect(ctx!.generate(input)).rejects.toThrow("image_unavailable");
  expect(gatewayCalls).toBe(0);
});

test("model or matrix change after declaration cannot switch paid effect", async () => {
  enabled = true;
  const ctx = await context();
  expect(ctx?.qualities).toBeUndefined();
  currentModel = { ...model, id: "changed-model" };
  await expect(ctx!.generate(input)).rejects.toThrow("image_unavailable");
  currentModel = { ...model, quoteVersion: "a".repeat(64) };
  await expect(ctx!.generate(input)).rejects.toThrow("image_unavailable");
  expect(gatewayCalls).toBe(0);
  expect(claimPrice).toBe(0);
});

test("sparse tariff at resolved aspect cannot reserve a different size before dispatch", async () => {
  enabled = true;
  currentModel = {
    ...model,
    sizes: ["1024x1024", "512x512"],
    tariffs: [
      { size: "1024x1024", quality: "low", costMicros: 24720 },
      { size: "512x512", quality: "high", costMicros: 99000 },
    ],
    quoteVersion: "b".repeat(64),
  };
  const ctx = await context();
  expect(ctx?.qualities).toEqual(["low", "high"]);
  await expect(ctx!.generate({ ...input, quality: "high" })).rejects.toThrow(
    "image_unavailable",
  );
  expect(claimPrice).toBe(0);
  expect(gatewayCalls).toBe(0);
});

test("real callback reconciles durable refusal but never repeats generation or publishes image", async () => {
  enabled = true;
  coordinatedRefusal = true;
  currentModel = {
    ...model,
    tariffs: [{ size: "1024x1024", quality: "low", costMicros: 24720 }],
    quoteVersion: "c".repeat(64),
  };
  const onSettled = mock(() => {});
  const ctx = (await context(true, onSettled))!;
  await expect(ctx.generate(input)).rejects.toThrow("image_unavailable");
  expect(gatewayCalls).toBe(1);
  expect(refusalReads).toBe(1);
  expect(refusalSettlements).toBe(1);
  expect(verifiedCalls).toBe(0);
  expect(onSettled).not.toHaveBeenCalled();
  claimAllowed = false;
  await expect(ctx.generate(input)).rejects.toThrow("image_unavailable");
  expect(gatewayCalls).toBe(1);
  expect(refusalReads).toBe(2);
  expect(refusalSettlements).toBe(2);
  expect(onSettled).not.toHaveBeenCalled();
});

import { makeGatewayPng } from "./gateway-image-fixture";
import { crc32, deflateSync } from "node:zlib";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  requestGatewayImage,
  lookupGatewayImageRefusal,
  getImageGatewayAuthority,
  buildGeneratedImageResult,
  isImageGenerationConfigured,
  resolveGatewayImageSize,
  resolveGatewayImageQuote,
} from "./gateway-image-transport";
import type { GatewayImageModel } from "./image-catalog";

const keys = [
  "IMAGE_GEN_API_URL",
  "IMAGE_GEN_API_KEY",
  "OPENAI_API_KEY",
  "GATEWAY_BASE_URL",
  "GATEWAY_API_KEY",
  "BLOB_READ_WRITE_TOKEN",
] as const;
const savedEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
const requests: {
  url: string;
  authorization: string | null;
  operation: string | null;
  body: unknown;
}[] = [];
const png = makeGatewayPng();
const fakeSecret = "fixture-signed-url-never-return";
const model: GatewayImageModel = {
  id: "fixture-image",
  name: "Fixture",
  provider: "fixture",
  costMicros: 24720,
  sizes: ["1024x1024", "1536x1024"],
  defaultSize: "1024x1024",
};
const operationId = "a".repeat(64);
const receiptId = "fixture-receipt-12345";
let providerResponse: Response | undefined;
let transportFailure = false;

const request = {
  prompt: "A synthetic solid-color tile",
  aspectRatio: "1:1" as const,
};

function gatewayResponse(data: Record<string, unknown> = {}): Response {
  return Response.json(
    {
      id: receiptId,
      operation_id: operationId,
      model: model.id,
      usage: { images: 1, cost_usd: 0.02472 },
      data: [{ b64_json: png }],
      ...data,
    },
    { headers: { "x-gateway-request-id": receiptId } },
  );
}

beforeEach(() => {
  for (const key of keys) delete process.env[key];
  requests.length = 0;
  providerResponse = undefined;
  transportFailure = false;

  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({
        url,
        authorization: new Headers(init?.headers).get("Authorization"),
        operation: new Headers(init?.headers).get("Idempotency-Key"),
        body:
          typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      });
      if (url.endsWith("/images/operation-status"))
        return providerResponse ?? new Response(null, { status: 409 });
      if (url === "https://gateway.fixture.invalid/v1/images/generations") {
        if (transportFailure)
          throw new Error(`Fetch failed: ${url}?token=${fakeSecret}`);
        return providerResponse ?? gatewayResponse();
      }
      throw new Error("Blocked external request");
    },
    { preconnect: () => {} },
  );
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of keys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});
function setGateway() {
  process.env.GATEWAY_BASE_URL = "https://gateway.fixture.invalid/v1/";
  process.env.GATEWAY_API_KEY = "fixture-gateway";
}
function dispatch() {
  return requestGatewayImage({
    prompt: request.prompt,
    model,
    size: "1024x1024",
    operationId,
  });
}
async function generateImageAsset(_request: typeof request) {
  return buildGeneratedImageResult({
    verified: await dispatch(),
    operationId,
    modelId: model.id,
  });
}
test("legacy direct provider configuration never dispatches", async () => {
  process.env.IMAGE_GEN_API_URL = "https://images.fixture.invalid/v1";
  process.env.IMAGE_GEN_API_KEY = "fixture-direct";
  process.env.OPENAI_API_KEY = "fixture-direct";
  expect(isImageGenerationConfigured()).toBe(false);
  await expect(dispatch()).rejects.toThrow("image_request_unavailable");
  expect(requests).toEqual([]);
});
test("one normalized gateway request carries only gateway key, exact tariff and operation ID", async () => {
  setGateway();
  process.env.OPENAI_API_KEY = "fixture-direct";
  expect(isImageGenerationConfigured()).toBe(true);
  expect(requests).toEqual([]);
  const verified = await dispatch();
  expect(verified).toMatchObject({ costMicros: 24720, receiptId });
  expect(requests).toEqual([
    {
      url: "https://gateway.fixture.invalid/v1/images/generations",
      authorization: "Bearer fixture-gateway",
      operation: operationId,
      body: {
        model: model.id,
        prompt: request.prompt,
        size: "1024x1024",
        n: 1,
        max_cost_usd: 0.02472,
      },
    },
  ]);
  const result = await buildGeneratedImageResult({
    verified,
    operationId,
    modelId: model.id,
  });
  expect(result).toMatchObject({
    model: model.id,
    costUsd: 0.02472,
    url: `/api/media/generated-images/${operationId}`,
  });
});
test("reject gateway URL credentials or query with no direct fallback", async () => {
  setGateway();
  process.env.GATEWAY_BASE_URL =
    "https://gateway.fixture.invalid/v1?secret=hidden";
  await expect(dispatch()).rejects.toThrow("image_request_unavailable");
  expect(requests).toEqual([]);
});
test("unsupported aspect ratio is not silently replaced", () => {
  expect(resolveGatewayImageSize(model, "9:16")).toBeNull();
  expect(resolveGatewayImageSize(model, "4:3")).toBe("1536x1024");
});
test("gateway transport and HTTP rejection never leak raw credentials or retry", async () => {
  setGateway();
  transportFailure = true;
  expect(await dispatch().catch(String)).not.toContain(fakeSecret);
  expect(requests).toHaveLength(1);
  transportFailure = false;
  providerResponse = new Response(fakeSecret, { status: 401 });
  expect(await dispatch().catch(String)).not.toContain(fakeSecret);
  expect(requests).toHaveLength(2);
});
test.each([
  { operation_id: "other-operation" },
  { model: "other-image" },
  { id: "other-receipt-id" },
  { usage: { images: 0, cost_usd: 0.02472 } },
  { usage: { images: 2, cost_usd: 0.02472 } },
  { usage: { images: 1, cost_usd: 0.01992 } },
  { usage: { images: 1, cost_usd: 0.1 } },
  { usage: { images: 1, cost_usd: 0.0247200000005 } },
  { data: [] },
  { data: [{ b64_json: png }, { b64_json: png }] },
])(
  "invalid receipt or price mismatch does not publish %j",
  async (overrides) => {
    setGateway();
    providerResponse = gatewayResponse(overrides);
    await expect(generateImageAsset(request)).rejects.toThrow(
      "image_invalid_receipt",
    );
    expect(requests).toHaveLength(1);
  },
);
test.each([
  "http://127.0.0.1/internal",
  "http://169.254.169.254/metadata",
  "https://untrusted.fixture.invalid/signed.png",
])("URL-only output is never fetched or rendered", async (url) => {
  setGateway();
  providerResponse = gatewayResponse({ data: [{ url }] });
  await expect(generateImageAsset(request)).rejects.toThrow(
    "image_invalid_payload",
  );
  expect(requests).toHaveLength(1);
});
test("new gateway result never calls or returns a public Blob or data URL", async () => {
  setGateway();
  process.env.BLOB_READ_WRITE_TOKEN = "fixture-blob";
  const verified = await dispatch();
  const result = buildGeneratedImageResult({
    verified,
    operationId,
    modelId: model.id,
  });
  expect(result.url).toBe(`/api/media/generated-images/${operationId}`);
  expect(requests).toHaveLength(1);
});
test.each(["ZmFrZQ==", "/9j/4AAQSkZJRg==", "%%%"])(
  "mismatched raster or malformed base64 never uploads as PNG",
  async (b64_json) => {
    setGateway();
    process.env.BLOB_READ_WRITE_TOKEN = "fixture-blob";
    providerResponse = gatewayResponse({ data: [{ b64_json }] });
    await expect(generateImageAsset(request)).rejects.toThrow(
      "image_invalid_payload",
    );
    expect(requests).toHaveLength(1);
  },
);
test("declared oversized response is rejected before reading or uploading image", async () => {
  setGateway();
  process.env.BLOB_READ_WRITE_TOKEN = "fixture-blob";
  providerResponse = new Response("large", {
    headers: { "content-length": "999999999" },
  });
  await expect(generateImageAsset(request)).rejects.toThrow(
    "exceeds the size limit",
  );
  expect(requests).toHaveLength(1);
});
test("streamed response beyond byte cap is canceled before parse or upload", async () => {
  setGateway();
  process.env.BLOB_READ_WRITE_TOKEN = "fixture-blob";
  const chunk = new Uint8Array(1024 * 1024);
  let cancelled = false;
  providerResponse = new Response(
    new ReadableStream({
      pull(controller) {
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    }),
  );
  await expect(generateImageAsset(request)).rejects.toThrow(
    "exceeds the size limit",
  );
  expect(cancelled).toBe(true);
  expect(requests).toHaveLength(1);
});

test.each([
  [0, 1],
  [1, 0],
  [4097, 1],
  [1, 4097],
  [1000000000, 1000000000],
])(
  "PNG header with dimensions %i x %i is rejected before publication",
  async (width, height) => {
    setGateway();
    process.env.BLOB_READ_WRITE_TOKEN = "fixture-blob";
    const bytes = Buffer.from(png, "base64");
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)), 29);
    providerResponse = gatewayResponse({
      data: [{ b64_json: bytes.toString("base64") }],
    });
    await expect(generateImageAsset(request)).rejects.toThrow(
      "image_invalid_payload",
    );
    expect(requests).toHaveLength(1);
  },
);

// Build real CRC-framed PNG chunks, not synthetic headers accepted as images.
function pngChunk(type: string, data: Buffer = Buffer.alloc(0)): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(
    crc32(chunk.subarray(4, 8 + data.length)),
    8 + data.length,
  );
  return chunk;
}
const validPng = Buffer.from(png, "base64");
const pngHeader = validPng.subarray(0, 33);
const pngData = validPng.subarray(33, -12);
const pngEnd = validPng.subarray(-12);
const malformedPngCases = [
  ["header only", pngHeader],
  ["no terminal IEND", validPng.subarray(0, -12)],
  ["no IDAT", Buffer.concat([pngHeader, pngEnd])],
  ["empty IDAT", Buffer.concat([pngHeader, pngChunk("IDAT"), pngEnd])],
  [
    "duplicate IHDR",
    Buffer.concat([pngHeader, pngHeader.subarray(8), pngData, pngEnd]),
  ],
  ["trailing bytes", Buffer.concat([validPng, Buffer.from("extra")])],
  [
    "separated IDAT",
    Buffer.concat([
      pngHeader,
      pngData,
      pngChunk("tEXt", Buffer.from("Note\0split")),
      pngData,
      pngEnd,
    ]),
  ],
  ["truncated CRC", validPng.subarray(0, -1)],
  [
    "nonempty IEND",
    Buffer.concat([pngHeader, pngData, pngChunk("IEND", Buffer.from([1]))]),
  ],
  [
    "out-of-bounds chunk length",
    (() => {
      const bytes = Buffer.from(validPng);
      bytes.writeUInt32BE(0xffffffff, 33);
      return bytes;
    })(),
  ],
  [
    "invalid IDAT CRC",
    (() => {
      const bytes = Buffer.from(validPng);
      const crcByte = bytes.length - 13;
      bytes.writeUInt8(bytes.readUInt8(crcByte) ^ 1, crcByte);
      return bytes;
    })(),
  ],
] as const;

test.each(malformedPngCases)(
  "rejects malformed PNG frame: %s",
  async (_name, bytes) => {
    setGateway();
    process.env.BLOB_READ_WRITE_TOKEN = "fixture-blob";
    providerResponse = gatewayResponse({
      data: [{ b64_json: bytes.toString("base64") }],
    });
    await expect(generateImageAsset(request)).rejects.toThrow(
      "image_invalid_payload",
    );
    expect(requests).toHaveLength(1);
  },
);

test("accepts valid PNG with ancillary and split IDAT chunks", async () => {
  setGateway();
  const compressed = deflateSync(Buffer.alloc((1 + 1024 * 4) * 1024));
  const bytes = Buffer.concat([
    pngHeader,
    pngChunk("tEXt", Buffer.from("Comment\0synthetic fixture")),
    pngChunk("IDAT", compressed.subarray(0, 5)),
    pngChunk("IDAT"),
    pngChunk("IDAT", compressed.subarray(5)),
    pngEnd,
  ]);
  const base64 = bytes.toString("base64");
  providerResponse = gatewayResponse({ data: [{ b64_json: base64 }] });
  expect((await generateImageAsset(request)).base64).toBe(base64);
  expect(requests).toHaveLength(1);
});

test("provider revised prompt is never surfaced to the agent", async () => {
  setGateway();
  providerResponse = gatewayResponse({
    data: [
      {
        b64_json: png,
        revised_prompt: `Provider echoed ${process.env.GATEWAY_API_KEY}`,
      },
    ],
  });
  const result = await generateImageAsset(request);
  expect(result.revisedPrompt).toBeNull();
  expect(JSON.stringify(result)).not.toContain("fixture-gateway");
  expect(requests[0]?.body).toMatchObject({ prompt: request.prompt });
});

test("decoded size beyond 16 MiB is rejected even within the base64 length cap", async () => {
  setGateway();
  process.env.BLOB_READ_WRITE_TOKEN = "fixture-blob";
  const bytes = Buffer.alloc(16 * 1024 * 1024 + 1);
  validPng.copy(bytes);
  providerResponse = gatewayResponse({
    data: [{ b64_json: bytes.toString("base64") }],
  });
  await expect(generateImageAsset(request)).rejects.toThrow(
    "image_invalid_payload",
  );
  expect(requests).toHaveLength(1);
});

test("other provider dimensions can be eligible without silent orientation mismatch", () => {
  const alternate = {
    ...model,
    sizes: ["512x512", "1920x1080", "768x512"],
    defaultSize: "512x512",
  };
  expect(resolveGatewayImageSize(alternate, "1:1")).toBe("512x512");
  expect(resolveGatewayImageSize(alternate, "16:9")).toBe("1920x1080");
  expect(resolveGatewayImageSize(alternate, "4:3")).toBe("768x512");
  expect(resolveGatewayImageSize(alternate, "9:16")).toBeNull();
});
test("CRC-valid PNG with wrong dimensions is rejected rather than misrepresenting size", async () => {
  setGateway();
  providerResponse = gatewayResponse({
    data: [{ b64_json: makeGatewayPng(1, 1) }],
  });
  await expect(dispatch()).rejects.toThrow("image_invalid_payload");
  expect(requests).toHaveLength(1);
});

test("matrix quality quote and version are exact on wire; never reuse default tariff", async () => {
  setGateway();
  const matrix = {
    ...model,
    quality: "low",
    tariffs: [
      { size: "1024x1024", quality: "low", costMicros: 24720 },
      { size: "1024x1024", quality: "high", costMicros: 107000 },
      { size: "1536x1024", quality: "low", costMicros: 19920 },
    ],
    quoteVersion: "b".repeat(64),
  };
  const quote = resolveGatewayImageQuote(matrix, "1:1", "high");
  expect(quote).toMatchObject({
    costMicros: 107000,
    size: "1024x1024",
    quality: "high",
  });
  expect(resolveGatewayImageQuote(matrix, "16:9", "high")).toBeNull();
  providerResponse = gatewayResponse({
    size: "1024x1024",
    quality: "high",
    image_quote_version: matrix.quoteVersion,
    usage: { images: 1, cost_usd: 0.107 },
  });
  const result = await requestGatewayImage({
    prompt: request.prompt,
    model: matrix,
    size: "1024x1024",
    quality: "high",
    operationId,
  });
  expect(result).toMatchObject({
    costMicros: 107000,
    quality: "high",
    quoteVersion: matrix.quoteVersion,
  });
  expect(requests[0]?.body).toMatchObject({
    size: "1024x1024",
    quality: "high",
    max_cost_usd: 0.107,
    image_quote_version: matrix.quoteVersion,
  });
  for (const invalid of [
    { quality: "low" },
    { size: "1536x1024" },
    { image_quote_version: "a".repeat(64) },
    { usage: { images: 1, cost_usd: 0.02472 } },
  ]) {
    providerResponse = gatewayResponse({
      size: "1024x1024",
      quality: "high",
      image_quote_version: matrix.quoteVersion,
      usage: { images: 1, cost_usd: 0.107 },
      ...invalid,
    });
    await expect(
      requestGatewayImage({
        prompt: request.prompt,
        model: matrix,
        size: "1024x1024",
        quality: "high",
        operationId,
      }),
    ).rejects.toThrow("image_invalid_receipt");
  }
  const calls = requests.length;
  await expect(
    requestGatewayImage({
      prompt: request.prompt,
      model: matrix,
      size: "1536x1024",
      quality: "high",
      operationId,
    }),
  ).rejects.toThrow("image_request_unavailable");
  expect(requests).toHaveLength(calls);
});

test("sparse matrix never switches deterministic aspect size to obtain a different quality tariff", () => {
  const sparse: GatewayImageModel = {
    ...model,
    sizes: ["512x512", "1024x1024", "1920x1080", "1536x1024"],
    defaultSize: "512x512",
    costMicros: 19920,
    quality: "low",
    quoteVersion: "a".repeat(64),
    tariffs: [
      { size: "512x512", quality: "low", costMicros: 19920 },
      { size: "1024x1024", quality: "high", costMicros: 107000 },
      { size: "1920x1080", quality: "low", costMicros: 24720 },
      { size: "1536x1024", quality: "high", costMicros: 99000 },
    ],
  };
  expect(resolveGatewayImageQuote(sparse, "1:1", "high")).toBeNull();
  expect(resolveGatewayImageQuote(sparse, "16:9", "high")).toBeNull();
  expect(resolveGatewayImageQuote(sparse, "4:3", "high")).toMatchObject({
    size: "1536x1024",
    quality: "high",
    costMicros: 99000,
  });
  expect(resolveGatewayImageQuote(sparse, "1:1", "low")).toMatchObject({
    size: "512x512",
    quality: "low",
    costMicros: 19920,
  });
});

test("only an exact gateway positive refusal can reconcile zero cost", async () => {
  setGateway();
  const input = {
    operationId,
    gatewayAuthority: getImageGatewayAuthority()!,
    modelId: model.id,
    size: "1024x1024",
    quality: "low",
    version: "b".repeat(64),
    quotedCostMicros: 24720,
  };
  const id = "gwi_11111111-1111-4111-8111-111111111111";
  const base = {
    id,
    operation_id: operationId,
    model: model.id,
    size: input.size,
    quality: input.quality,
    image_quote_version: input.version,
    quoted_cost_usd: 0.02472,
    status: "provider_refused_before_dispatch",
    usage: { images: 0, cost_usd: 0 },
  };
  const response = (r: unknown, header = id, status = 200) =>
    Response.json(
      { receipt: r },
      { status, headers: { "x-gateway-request-id": header } },
    );
  providerResponse = response(base);
  expect(await lookupGatewayImageRefusal(input)).toEqual({
    ...input,
    receiptId: id,
  });
  expect(requests).toEqual([
    {
      url: "https://gateway.fixture.invalid/v1/images/operation-status",
      authorization: "Bearer fixture-gateway",
      operation: operationId,
      body: {
        model: model.id,
        size: input.size,
        quality: input.quality,
        image_quote_version: input.version,
        max_cost_usd: 0.02472,
      },
    },
  ]);
  for (const bad of [
    { ...base, operation_id: "f".repeat(64) },
    { ...base, model: "other" },
    { ...base, size: "1536x1024" },
    { ...base, quality: "high" },
    { ...base, image_quote_version: "f".repeat(64) },
    { ...base, quoted_cost_usd: 0 },
    { ...base, status: "uncertain" },
    { ...base, usage: { images: 0 } },
    { ...base, usage: { images: 0, cost_usd: 0.01 } },
    { ...base, usage: { images: 1, cost_usd: 0 } },
  ]) {
    providerResponse = response(bad);
    expect(await lookupGatewayImageRefusal(input)).toBeNull();
  }
  const callCount = requests.length;
  expect(
    await lookupGatewayImageRefusal({
      ...input,
      gatewayAuthority: "f".repeat(64),
    }),
  ).toBeNull();
  expect(requests).toHaveLength(callCount);
  providerResponse = response(base, id, 401);
  expect(await lookupGatewayImageRefusal(input)).toBeNull();
  providerResponse = response(base, "different");
  expect(await lookupGatewayImageRefusal(input)).toBeNull();
  providerResponse = response(base, id, 409);
  expect(await lookupGatewayImageRefusal(input)).toBeNull();
  providerResponse = Response.json(
    { receipt: base, padding: "x".repeat(5000) },
    { headers: { "x-gateway-request-id": id } },
  );
  expect(await lookupGatewayImageRefusal(input)).toBeNull();
});

test("a changed gateway origin cannot dispatch or reconcile the prior operation", async () => {
  setGateway();
  const authority = getImageGatewayAuthority()!;
  process.env.GATEWAY_BASE_URL = "https://other.fixture.invalid/v1";
  await expect(
    requestGatewayImage({
      prompt: request.prompt,
      model,
      size: "1024x1024",
      operationId,
      gatewayAuthority: authority,
    }),
  ).rejects.toThrow("image_request_unavailable");
  expect(
    await lookupGatewayImageRefusal({
      operationId,
      modelId: model.id,
      size: "1024x1024",
      quality: "low",
      version: "b".repeat(64),
      quotedCostMicros: 24720,
      gatewayAuthority: authority,
    }),
  ).toBeNull();
  expect(requests).toHaveLength(0);
});

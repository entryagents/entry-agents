import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  generateImageAsset,
  isImageGenerationConfigured,
} from "./generate-image";

const keys = [
  "IMAGE_GEN_API_URL",
  "IMAGE_GEN_API_KEY",
  "IMAGE_GEN_MODEL",
  "OPENAI_API_KEY",
  "GATEWAY_BASE_URL",
  "GATEWAY_API_KEY",
  "BLOB_READ_WRITE_TOKEN",
] as const;
const savedEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
const requests: { url: string; authorization: string | null; body: unknown }[] =
  [];
let failRoute = false;
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+xN1sAAAAASUVORK5CYII=";
const fakeSecret = "fixture-signed-url-never-return";
let providerResponse: Response | undefined;
let transportFailure = false;
let blobResultUrl =
  "https://fixture.public.blob.vercel-storage.com/generated.png";
const request = {
  prompt: "A synthetic solid-color tile",
  aspectRatio: "1:1" as const,
};

beforeEach(() => {
  for (const key of keys) delete process.env[key];
  requests.length = 0;
  failRoute = false;
  providerResponse = undefined;
  transportFailure = false;
  blobResultUrl =
    "https://fixture.public.blob.vercel-storage.com/generated.png";
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({
        url,
        authorization: new Headers(init?.headers).get("Authorization"),
        body:
          typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      });
      // Same catch-all contract as Entry Gateway server.js @ f6a7aa10: no images route.
      if (url.startsWith("https://gateway.fixture.invalid/") || failRoute) {
        return Response.json(
          { error: { type: "NotFoundError", message: "Unknown API route." } },
          { status: 404 },
        );
      }
      if (
        url.startsWith("https://images.fixture.invalid/") ||
        url === "https://api.openai.com/v1/images/generations"
      ) {
        if (transportFailure)
          throw new Error(`Fetch failed: ${url}?token=${fakeSecret}`);
        return providerResponse ?? Response.json({ data: [{ b64_json: png }] });
      }
      if (url.startsWith("https://blob.vercel-storage.com/generated-images/")) {
        return Response.json({ url: blobResultUrl });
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

test("generic language gateway credentials alone never dispatch unsupported image requests", async () => {
  process.env.GATEWAY_BASE_URL = "https://gateway.fixture.invalid/v1";
  process.env.GATEWAY_API_KEY = "fixture-gateway";
  expect(isImageGenerationConfigured()).toBe(false);
  await expect(generateImageAsset(request)).rejects.toThrow(
    "Image generation is not configured",
  );
  expect(requests).toEqual([]);
});
test("partial explicit image configuration never falls through to another billable provider", async () => {
  process.env.IMAGE_GEN_API_URL = "https://images.fixture.invalid/v1";
  process.env.OPENAI_API_KEY = "fixture-direct";
  expect(isImageGenerationConfigured()).toBe(false);
  await expect(generateImageAsset(request)).rejects.toThrow(
    "Image generation is not configured",
  );
  expect(requests).toEqual([]);
});
test("dedicated complete image endpoint has priority and normalizes trailing slash once", async () => {
  process.env.IMAGE_GEN_API_URL =
    "https://images.fixture.invalid/v1/images/generations/";
  process.env.IMAGE_GEN_API_KEY = "fixture-dedicated";
  process.env.IMAGE_GEN_MODEL = "fixture-image";
  process.env.OPENAI_API_KEY = "fixture-direct";
  expect(isImageGenerationConfigured()).toBe(true);
  expect(requests).toEqual([]);
  const result = await generateImageAsset(request);
  expect(result.model).toBe("fixture-image");
  expect(result.url).toBe(`data:image/png;base64,${png}`);
  expect(requests).toEqual([
    {
      url: "https://images.fixture.invalid/v1/images/generations",
      authorization: "Bearer fixture-dedicated",
      body: {
        model: "fixture-image",
        prompt: request.prompt,
        size: "1024x1024",
        n: 1,
      },
    },
  ]);
});
test("direct explicit OpenAI image configuration remains supported", async () => {
  process.env.OPENAI_API_KEY = "fixture-direct";
  await generateImageAsset(request);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe("https://api.openai.com/v1/images/generations");
});
test("invalid explicit image URL fails closed without direct-provider fallback", async () => {
  process.env.IMAGE_GEN_API_URL = "file:///fixture";
  process.env.IMAGE_GEN_API_KEY = "fixture-image";
  process.env.OPENAI_API_KEY = "fixture-direct";
  expect(isImageGenerationConfigured()).toBe(false);
  await expect(generateImageAsset(request)).rejects.toThrow(
    "Image generation is not configured",
  );
  expect(requests).toEqual([]);
});
test("provider 404 stays terminal and never silently charges fallback provider", async () => {
  process.env.IMAGE_GEN_API_URL = "https://images.fixture.invalid/v1";
  process.env.IMAGE_GEN_API_KEY = "fixture-image";
  process.env.OPENAI_API_KEY = "fixture-direct";
  failRoute = true;
  await expect(generateImageAsset(request)).rejects.toThrow("HTTP 404");
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe(
    "https://images.fixture.invalid/v1/images/generations",
  );
});

function setDedicatedProvider() {
  process.env.IMAGE_GEN_API_URL = "https://images.fixture.invalid/v1";
  process.env.IMAGE_GEN_API_KEY = "fixture-dedicated";
}
test("transport and parse failures never expose signed URL, provider response or credentials", async () => {
  setDedicatedProvider();
  process.env.IMAGE_GEN_API_URL += `?token=${fakeSecret}`;
  transportFailure = true;
  const transport = await generateImageAsset(request).catch(String);
  expect(transport).toContain("unable to reach");
  expect(transport).not.toContain(fakeSecret);
  expect(requests).toHaveLength(1);
  transportFailure = false;
  providerResponse = new Response(`broken JSON with ${fakeSecret}`);
  const parse = await generateImageAsset(request).catch(String);
  expect(parse).toContain("invalid JSON");
  expect(parse).not.toContain(fakeSecret);
  expect(requests).toHaveLength(2);
});
test.each([
  "http://127.0.0.1/internal",
  "http://169.254.169.254/metadata",
  "http://[::1]/internal",
  "https://redirect.fixture.invalid/redirect-to-internal",
  "https://public.fixture.invalid/signed.png",
])(
  "URL-only image output %s is never fetched, rendered or uploaded",
  async (url) => {
    setDedicatedProvider();
    process.env.BLOB_READ_WRITE_TOKEN = "fixture-blob";
    providerResponse = Response.json({ data: [{ url }] });
    await expect(generateImageAsset(request)).rejects.toThrow(
      "returned only a URL",
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(
      "https://images.fixture.invalid/v1/images/generations",
    );
  },
);
test("trusted PNG bytes are preferred over any provider URL and only bytes go to expected Blob upload", async () => {
  setDedicatedProvider();
  process.env.BLOB_READ_WRITE_TOKEN = "fixture-blob";
  providerResponse = Response.json({
    data: [{ b64_json: png, url: "http://127.0.0.1/private" }],
  });
  const result = await generateImageAsset(request);
  expect(result.url).toBe(blobResultUrl);
  expect(result.base64).toBe(png);
  expect(requests).toHaveLength(2);
  expect(requests[1]?.authorization).toBe("Bearer fixture-blob");
  expect(Buffer.from(requests[1]?.body as Uint8Array).toString("base64")).toBe(
    png,
  );
});
test("unverified Blob response URL is ignored in favor of PNG data", async () => {
  setDedicatedProvider();
  process.env.BLOB_READ_WRITE_TOKEN = "fixture-blob";
  blobResultUrl = "http://127.0.0.1/pretend-blob";
  const result = await generateImageAsset(request);
  expect(result.url).toBe(`data:image/png;base64,${png}`);
  expect(requests).toHaveLength(2);
});
test.each(["ZmFrZQ==", "/9j/4AAQSkZJRg==", "%%%"])(
  "mismatched raster or malformed base64 never uploads as PNG",
  async (b64_json) => {
    setDedicatedProvider();
    process.env.BLOB_READ_WRITE_TOKEN = "fixture-blob";
    providerResponse = Response.json({ data: [{ b64_json }] });
    await expect(generateImageAsset(request)).rejects.toThrow(
      "invalid or oversized PNG",
    );
    expect(requests).toHaveLength(1);
  },
);
test("declared oversized response is rejected before reading or uploading image", async () => {
  setDedicatedProvider();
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
  setDedicatedProvider();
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
    setDedicatedProvider();
    process.env.BLOB_READ_WRITE_TOKEN = "fixture-blob";
    const bytes = Buffer.from(png, "base64");
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    providerResponse = Response.json({
      data: [{ b64_json: bytes.toString("base64") }],
    });
    await expect(generateImageAsset(request)).rejects.toThrow(
      "invalid or oversized PNG",
    );
    expect(requests).toHaveLength(1);
  },
);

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
const request = {
  prompt: "A synthetic solid-color tile",
  aspectRatio: "1:1" as const,
};

beforeEach(() => {
  for (const key of keys) delete process.env[key];
  requests.length = 0;
  failRoute = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({
        url,
        authorization: new Headers(init?.headers).get("Authorization"),
        body: JSON.parse(String(init?.body)),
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
        return Response.json({ data: [{ b64_json: "ZmFrZQ==" }] });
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
  expect(result.url).toBe("data:image/png;base64,ZmFrZQ==");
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

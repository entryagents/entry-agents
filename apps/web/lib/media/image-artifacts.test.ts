import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Buffer } from "node:buffer";
const config = {
  accountId: "a".repeat(32),
  accessKeyId: "fixture-r2-key",
  secretAccessKey: "fixture-r2-secret",
  bucket: "fixture-workspaces",
  endpoint: `https://${"a".repeat(32)}.r2.cloudflarestorage.com`,
};
let storageConfigured = true;
let object: Buffer | null = null;
let calls: string[] = [];
let loseAck = false;
let corrupt = false;
const previousFetch = globalThis.fetch;
mock.module("server-only", () => ({}));
mock.module("@/lib/sandbox/r2-workspace", () => ({
  getR2Config: () => (storageConfigured ? config : null),
  r2PresignUrl: ({ method, key }: { method: string; key: string }) =>
    `https://r2.fixture.invalid/${key}?secret=fixture-signed-${method}`,
}));
const { prepareImageArtifact, stageImageArtifact, readImageArtifact } =
  await import("./image-artifacts");
const scope = { userId: "fixture-owner", operationId: "b".repeat(64) };
const bytes = Buffer.from("fixture-image-verified-by-parser");
const pointer = prepareImageArtifact(scope, bytes)!;
beforeEach(() => {
  storageConfigured = true;
  object = null;
  calls = [];
  loseAck = false;
  corrupt = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toContain(pointer.key);
      expect(init?.redirect).toBe("error");
      calls.push(init?.method ?? "GET");
      if (init?.method === "PUT") {
        expect(new Headers(init.headers).get("If-None-Match")).toBe("*");
        object = Buffer.from(init.body as Uint8Array);
        if (loseAck) throw new Error("fixture-lost-ack");
        return new Response(null, { status: 200 });
      }
      if (!object) return new Response(null, { status: 404 });
      return new Response(
        new Uint8Array(corrupt ? Buffer.alloc(object.length) : object),
      );
    },
    { preconnect: () => {} },
  );
});
afterEach(() => {
  globalThis.fetch = previousFetch;
});
test("immutable scoped artifact verifies exact bytes before use; lost PUT ack can be resolved only by read", async () => {
  loseAck = true;
  expect(await stageImageArtifact(scope, bytes, pointer)).toEqual(pointer);
  expect(calls).toEqual(["PUT", "GET"]);
  expect(JSON.stringify(pointer)).not.toContain("fixture-signed");
  expect(await readImageArtifact(scope, pointer)).toEqual(bytes);
  expect(
    await readImageArtifact({ ...scope, userId: "foreign" }, pointer),
  ).toBeNull();
  expect(calls).toEqual(["PUT", "GET", "GET"]);
});
test("same-length corruption fails readback and no public fallback", async () => {
  corrupt = true;
  expect(await stageImageArtifact(scope, bytes, pointer)).toBeNull();
  expect(calls).toEqual(["PUT", "GET"]);
});
test("missing private configuration or mismatch cannot issue R2 requests", async () => {
  storageConfigured = false;
  expect(await stageImageArtifact(scope, bytes, pointer)).toBeNull();
  storageConfigured = true;
  expect(
    await stageImageArtifact(scope, Buffer.from("other asset"), pointer),
  ).toBeNull();
  expect(calls).toEqual([]);
});

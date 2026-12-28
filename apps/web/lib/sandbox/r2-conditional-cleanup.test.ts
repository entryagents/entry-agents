import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Sandbox } from "@entry-agents/sandbox";
import type { R2Config } from "./r2-workspace";

mock.module("server-only", () => ({}));
const realR2 = await import("./r2-workspace");
const fixtureConfig: R2Config = {
  accountId: "fixture",
  accessKeyId: "fixture",
  secretAccessKey: "fixture",
  bucket: "fixture",
  endpoint: "https://fixture.invalid",
};
mock.module("./r2-workspace", () => ({
  ...realR2,
  getR2Config: () => fixtureConfig,
}));
mock.module("@/lib/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ plan: "free" }],
        }),
      }),
    }),
  },
}));
const { saveVerifiedSandboxWorkspaceToR2 } = await import("./r2-sandbox-io");
const originalFetch = globalThis.fetch;
const bytes = new Uint8Array([1, 2, 3, 4]);
const digest = createHash("sha256").update(bytes).digest("hex");
const calls: string[] = [];
let corrupt = false;
const exec = mock(async (command: string) => {
  expect(command).toContain("If-None-Match: *");
  expect(command).toContain("X-Amz-SignedHeaders=host%3Bif-none-match");
  return { success: true, stdout: `${bytes.length} ${digest}`, stderr: "" };
});
const sandbox = { workingDirectory: "/workspace", exec } as unknown as Sandbox;
const mockFetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname !== "fixture.invalid") throw new Error("Unexpected network");
  const method = init?.method ?? "GET";
  if (url.pathname === "/fixture") {
    calls.push("bucket-head");
    return new Response(null, { status: 200 });
  }
  calls.push(method);
  if (method === "HEAD")
    return new Response(null, {
      headers: { "content-length": String(bytes.length) },
    });
  if (method === "GET")
    return new Response(corrupt ? new Uint8Array([1, 2, 3, 5]) : bytes);
  throw new Error("Unexpected fixture operation");
});
beforeEach(() => {
  globalThis.fetch = mockFetch as unknown as typeof fetch;
  calls.length = 0;
  corrupt = false;
  exec.mockClear();
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("presign binds conditional create to PUT signature and preserves default callers", () => {
  const common = {
    config: fixtureConfig,
    key: "workspaces/fixture.tar.gz",
    now: new Date("2026-01-01T00:00:00Z"),
  };
  const conditional = new URL(
    realR2.r2PresignUrl({ ...common, method: "PUT", putIfAbsent: true }),
  );
  const ordinary = new URL(realR2.r2PresignUrl({ ...common, method: "PUT" }));
  expect(conditional.searchParams.get("X-Amz-SignedHeaders")).toBe(
    "host;if-none-match",
  );
  expect(ordinary.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
  expect(conditional.searchParams.get("X-Amz-Signature")).not.toBe(
    ordinary.searchParams.get("X-Amz-Signature"),
  );
  expect(() =>
    realR2.r2PresignUrl({ ...common, method: "GET", putIfAbsent: true }),
  ).toThrow("only valid for PUT");
});

test("cleanup requires full independent host GET digest while autosave retains cost bound", async () => {
  const params = {
    sandbox,
    userId: "fixture",
    sessionId: "session",
    machineId: "machine",
  };
  expect(await saveVerifiedSandboxWorkspaceToR2(params)).toEqual({
    bytes: bytes.length,
    snapshotUrl: expect.stringContaining(`#sha256=${digest}`),
  });
  expect(calls).toEqual(["bucket-head", "HEAD", "GET"]);
  calls.length = 0;
  corrupt = true;
  await expect(saveVerifiedSandboxWorkspaceToR2(params)).rejects.toThrow(
    "Independent R2 archive readback failed",
  );
  expect(calls).toEqual(["bucket-head", "HEAD", "GET"]);
  calls.length = 0;
  expect(
    await saveVerifiedSandboxWorkspaceToR2({
      ...params,
      purpose: "checkpoint",
    }),
  ).toMatchObject({ bytes: bytes.length });
  expect(calls).toEqual(["bucket-head", "HEAD"]);
});

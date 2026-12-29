import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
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
const { checkRecordedR2Archive, verifyPreviousMachineArchive } =
  await import("./r2-sandbox-io");

const payload = new Uint8Array([1, 2, 3, 4, 5, 6]);
const sha = createHash("sha256").update(payload).digest("hex");
const params = {
  snapshotUrl:
    "r2:workspaces/fixture-user/sessions/fixture/verified/machine/fixture.tar.gz#sha256=" +
    sha,
  bytes: payload.length,
  userId: "fixture-user",
  machineId: "machine",
};
const originalFetch = globalThis.fetch;
const methods: string[] = [];
let mode:
  | "healthy"
  | "corrupt"
  | "truncated"
  | "oversize"
  | "read-failure"
  | "get-failure"
  | "head-failure"
  | "missing"
  | "wrong-head"
  | "wrong-get-length"
  | "partial" = "healthy";
let cancelled = false;
let chunksRead = 0;
const mockFetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
  if (!String(input).startsWith("https://fixture.invalid/"))
    throw new Error("unexpected external URL");
  const method = init?.method ?? "GET";
  methods.push(method);
  if (method === "HEAD") {
    if (mode === "head-failure") throw new Error("fixture HEAD unavailable");
    return new Response(null, {
      status: mode === "missing" ? 404 : 200,
      headers: {
        "content-length": String(
          mode === "wrong-head" ? payload.length + 1 : payload.length,
        ),
      },
    });
  }
  if (method !== "GET") throw new Error("unexpected method");
  if (mode === "get-failure") throw new Error("fixture GET unavailable");
  const headers = new Headers();
  if (mode === "wrong-get-length")
    headers.set("content-length", String(payload.length + 1));
  const bytes = payload.slice();
  if (mode === "corrupt") bytes[2]! ^= 0xff;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksRead++;
      if (mode === "read-failure") {
        controller.error(new Error("fixture stream failed"));
        return;
      }
      if (mode === "oversize") {
        controller.enqueue(new Uint8Array(payload.length + 1));
        return;
      }
      if (chunksRead === 1) controller.enqueue(bytes.subarray(0, 3));
      else if (chunksRead === 2 && mode !== "truncated")
        controller.enqueue(bytes.subarray(3));
      else controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  return new Response(stream, {
    headers,
    status: mode === "partial" ? 206 : 200,
  });
});
beforeEach(() => {
  globalThis.fetch = mockFetch as unknown as typeof fetch;
  mode = "healthy";
  methods.length = 0;
  cancelled = false;
  chunksRead = 0;
  mockFetch.mockClear();
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("same-length valid body is verified using streaming GET, not HEAD alone", async () => {
  expect(await verifyPreviousMachineArchive(params)).toBe(true);
  expect(methods).toEqual(["HEAD", "GET"]);
  expect(chunksRead).toBe(3);
});
test.each([
  "corrupt",
  "truncated",
  "oversize",
  "read-failure",
  "get-failure",
  "wrong-get-length",
  "partial",
] as const)("%s body cannot certify previous archive", async (invalid) => {
  mode = invalid;
  expect(await verifyPreviousMachineArchive(params)).toBe(false);
  expect(methods).toEqual(["HEAD", "GET"]);
  if (invalid === "oversize") {
    expect(cancelled).toBe(true);
    expect(chunksRead).toBeLessThanOrEqual(2);
  }
});
test.each(["head-failure", "missing", "wrong-head"] as const)(
  "%s HEAD cannot certify previous archive",
  async (invalid) => {
    mode = invalid;
    expect(await verifyPreviousMachineArchive(params)).toBe(false);
    expect(methods).toEqual(["HEAD"]);
  },
);
test("malformed checksum, autosave checkpoint or foreign user/machine never qualifies", async () => {
  for (const args of [
    { ...params, snapshotUrl: params.snapshotUrl.replace(sha, "bad") },
    {
      ...params,
      snapshotUrl: params.snapshotUrl.replace(
        "/verified/",
        "/verified/autosave/",
      ),
    },
    { ...params, userId: "different" },
    { ...params, machineId: "different" },
    { ...params, bytes: null },
  ])
    expect(await verifyPreviousMachineArchive(args)).toBe(false);
  expect(methods).toEqual([]);
});

test("recorded archive preflight requires a positive exact size for verified snapshots", async () => {
  const input = {
    snapshotUrl: params.snapshotUrl,
    expectedUserId: params.userId,
    expectedBytes: params.bytes,
  };
  expect(await checkRecordedR2Archive(input)).toEqual({ available: true });
  expect(methods).toEqual(["HEAD"]);
  mode = "wrong-head";
  expect(await checkRecordedR2Archive(input)).toEqual({ available: false });
  mode = "missing";
  expect(await checkRecordedR2Archive(input)).toEqual({ available: false });
  mode = "healthy";
  expect(
    await checkRecordedR2Archive({ ...input, expectedBytes: null }),
  ).toEqual({ available: false });
});
test("wrong owner refuses before issuing even a HEAD", async () => {
  expect(
    await checkRecordedR2Archive({
      snapshotUrl: params.snapshotUrl,
      expectedUserId: "different-user",
      expectedBytes: params.bytes,
    }),
  ).toEqual({ available: false });
  expect(methods).toEqual([]);
});
test("legacy recorded backup requires nonempty object but not an immutable digest", async () => {
  expect(
    await checkRecordedR2Archive({
      snapshotUrl:
        "r2:workspaces/fixture-user/sessions/fixture/workspace.tar.gz",
      expectedUserId: params.userId,
    }),
  ).toEqual({ available: true });
  expect(methods).toEqual(["HEAD"]);
});
test("provider HEAD errors remain errors, not missing backups", async () => {
  mode = "head-failure";
  await expect(
    checkRecordedR2Archive({
      snapshotUrl: params.snapshotUrl,
      expectedUserId: params.userId,
      expectedBytes: params.bytes,
    }),
  ).rejects.toThrow("fixture HEAD unavailable");
});

test("malformed verified pointer refuses before paying to provision", async () => {
  expect(
    await checkRecordedR2Archive({
      snapshotUrl: params.snapshotUrl.replace(sha, "bad"),
      expectedUserId: params.userId,
      expectedBytes: params.bytes,
    }),
  ).toEqual({ available: false });
  expect(methods).toEqual([]);
});

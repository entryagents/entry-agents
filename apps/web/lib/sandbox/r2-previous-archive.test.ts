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
let configured = true;
mock.module("./r2-workspace", () => ({
  ...realR2,
  getR2Config: () => (configured ? fixtureConfig : null),
}));
const {
  checkDiscoveredR2Archive,
  checkRecordedR2Archive,
  restoreSandboxWorkspaceFromR2,
  verifyPreviousMachineArchive,
} = await import("./r2-sandbox-io");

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
  | "hanging-head"
  | "head-failure"
  | "missing"
  | "wrong-head"
  | "empty-head"
  | "malformed-head"
  | "wrong-get-length"
  | "partial" = "healthy";
let discoveredSignal: AbortSignal | null | undefined;
let discoveredRedirect: RequestRedirect | undefined;
let cancelled = false;
let chunksRead = 0;
const mockFetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
  if (!String(input).startsWith("https://fixture.invalid/"))
    throw new Error("unexpected external URL");
  const method = init?.method ?? "GET";
  methods.push(method);
  if (method === "HEAD") {
    discoveredSignal = init?.signal;
    discoveredRedirect = init?.redirect;
    if (mode === "hanging-head") return new Promise<Response>(() => {});
    if (mode === "head-failure") throw new Error("fixture HEAD unavailable");
    return new Response(null, {
      status: mode === "missing" ? 404 : 200,
      headers: {
        "content-length":
          mode === "malformed-head"
            ? "invalid"
            : String(
                mode === "empty-head"
                  ? 0
                  : mode === "wrong-head"
                    ? payload.length + 1
                    : payload.length,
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
  configured = true;
  discoveredSignal = undefined;
  discoveredRedirect = undefined;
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

function noRestoreExecution() {
  let calls = 0;
  return {
    calls: () => calls,
    sandbox: {
      workingDirectory: "/fixture/workspace",
      exec: async () => {
        calls++;
        throw new Error("Unexpected sandbox extraction");
      },
    } as unknown as Sandbox,
  };
}

const discoveredPointer =
  "r2:workspaces/fixture-user/sessions/fixture/workspace.tar.gz";

test.each(["empty-head", "malformed-head"] as const)(
  "existing archive with %s is unverifiable, not confirmed absent",
  async (invalid) => {
    mode = invalid;
    const { sandbox, calls } = noRestoreExecution();
    await expect(
      restoreSandboxWorkspaceFromR2({
        sandbox,
        snapshotUrl: discoveredPointer,
        expectedUserId: "fixture-user",
      }),
    ).rejects.toThrow("Workspace archive size could not be verified");
    expect(methods).toEqual(["HEAD"]);
    expect(calls()).toBe(0);
  },
);

test("confirmed absent deterministic backup is a non-error discovery result", async () => {
  mode = "missing";
  const { sandbox, calls } = noRestoreExecution();
  expect(
    await restoreSandboxWorkspaceFromR2({
      sandbox,
      snapshotUrl: discoveredPointer,
      expectedUserId: "fixture-user",
    }),
  ).toEqual({ restored: false, bytes: 0 });
  expect(methods).toEqual(["HEAD"]);
  expect(calls()).toBe(0);
});

const discoveredParams = { userId: "fixture-user", sessionId: "fixture" };

test("deterministic discovery reads only the exact workspace archive", async () => {
  expect(await checkDiscoveredR2Archive(discoveredParams)).toEqual({
    configured: true,
    snapshotUrl: discoveredPointer,
    available: true,
  });
  expect(methods).toEqual(["HEAD"]);
  expect(discoveredRedirect).toBe("error");
  expect(discoveredSignal?.aborted).toBe(false);
});

test("deterministic discovery distinguishes absent from unconfigured", async () => {
  mode = "missing";
  expect(await checkDiscoveredR2Archive(discoveredParams)).toEqual({
    configured: true,
    snapshotUrl: discoveredPointer,
    available: false,
  });
  configured = false;
  expect(await checkDiscoveredR2Archive(discoveredParams)).toEqual({
    configured: false,
  });
  expect(methods).toEqual(["HEAD"]);
});

test.each(["head-failure", "empty-head", "malformed-head"] as const)(
  "deterministic discovery does not interpret %s as absent",
  async (failure) => {
    mode = failure;
    await expect(checkDiscoveredR2Archive(discoveredParams)).rejects.toThrow();
    expect(methods).toEqual(["HEAD"]);
  },
);

test("deterministic discovery has a bounded deadline even if fetch ignores abort", async () => {
  mode = "hanging-head";
  await expect(checkDiscoveredR2Archive(discoveredParams, 5)).rejects.toThrow(
    "Workspace archive lookup timed out",
  );
  expect(discoveredSignal?.aborted).toBe(true);
  expect(methods).toEqual(["HEAD"]);
});

test("configuration loss before restore is not treated as object absence", async () => {
  configured = false;
  const { sandbox, calls } = noRestoreExecution();
  await expect(
    restoreSandboxWorkspaceFromR2({
      sandbox,
      snapshotUrl: discoveredPointer,
      expectedUserId: "fixture-user",
    }),
  ).rejects.toThrow("Workspace backup configuration unavailable");
  expect(methods).toEqual([]);
  expect(calls()).toBe(0);
});

test("restore lookup has a bounded deadline without sandbox extraction", async () => {
  mode = "hanging-head";
  const { sandbox, calls } = noRestoreExecution();
  await expect(
    restoreSandboxWorkspaceFromR2(
      {
        sandbox,
        snapshotUrl: discoveredPointer,
        expectedUserId: "fixture-user",
      },
      5,
    ),
  ).rejects.toThrow("Workspace archive lookup timed out");
  expect(discoveredSignal?.aborted).toBe(true);
  expect(discoveredRedirect).toBe("error");
  expect(calls()).toBe(0);
  expect(methods).toEqual(["HEAD"]);
});

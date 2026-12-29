import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { inspect } from "node:util";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
const { saveVerifiedSandboxWorkspaceToR2, VerifiedBackupOutcomeUnknownError } =
  await import("./r2-sandbox-io");
const originalFetch = globalThis.fetch;
const bytes = new Uint8Array([1, 2, 3, 4]);
const digest = createHash("sha256").update(bytes).digest("hex");
const calls: string[] = [];
let corrupt = false;
let wrongIdentity = false;
let writeId = "";
const exec = mock(async (command: string) => {
  expect(command).toContain("If-None-Match: *");
  expect(command).toContain(
    "X-Amz-SignedHeaders=host%3Bif-none-match%3Bx-amz-meta-write-id",
  );
  writeId = /x-amz-meta-write-id: ([a-f0-9-]+)'/.exec(command)?.[1] ?? "";
  expect(writeId).toMatch(/^[a-f0-9-]{36}$/);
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
      headers: {
        "content-length": String(bytes.length),
        "x-amz-meta-write-id": wrongIdentity ? "wrong" : writeId,
      },
    });
  if (method === "GET")
    return new Response(corrupt ? new Uint8Array([1, 2, 3, 5]) : bytes, {
      headers: { "x-amz-meta-write-id": writeId },
    });
  throw new Error("Unexpected fixture operation");
});
beforeEach(() => {
  globalThis.fetch = mockFetch as unknown as typeof fetch;
  calls.length = 0;
  corrupt = false;
  wrongIdentity = false;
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
  const identity = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const withIdentity = new URL(
    realR2.r2PresignUrl({
      ...common,
      method: "PUT",
      putIfAbsent: true,
      writeId: identity,
    }),
  );
  expect(withIdentity.searchParams.get("X-Amz-SignedHeaders")).toBe(
    "host;if-none-match;x-amz-meta-write-id",
  );
  expect(withIdentity.searchParams.get("X-Amz-Signature")).not.toBe(
    conditional.searchParams.get("X-Amz-Signature"),
  );
  expect(() =>
    realR2.r2PresignUrl({ ...common, method: "PUT", writeId: identity }),
  ).toThrow("requires a conditional PUT");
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

test("a successful guest receipt cannot authorize backup without the exact stored write identity", async () => {
  wrongIdentity = true;
  const params = {
    sandbox,
    userId: "fixture",
    sessionId: "session",
    machineId: "machine",
  };
  await expect(saveVerifiedSandboxWorkspaceToR2(params)).rejects.toBeInstanceOf(
    VerifiedBackupOutcomeUnknownError,
  );
  expect(calls).toEqual(["bucket-head", "HEAD"]);
});

test("four rejected synthetic PUTs and fifth timeout: HEAD 404 precedes late exact commit, not a fifth terminal failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "entry-r2-late-local-"));
  const workspace = join(dir, "workspace");
  const bin = join(dir, "bin");
  await mkdir(workspace);
  await mkdir(bin);
  await writeFile(
    join(workspace, "fixture.txt"),
    "disposable synthetic archive bytes",
  );
  // Real curl sends the actual tar over loopback. Bound only local transport
  // duration to reproduce response loss quickly without production behavior.
  await writeFile(
    join(bin, "curl"),
    '#!/bin/sh\nexec /usr/bin/curl --max-time 1 "$@"\n',
    { mode: 0o755 },
  );
  const rejected: string[] = [];
  const objects = new Map<string, { writeId: string; body: Uint8Array }>();
  let pending:
    | { path: string; writeId: string; body: Uint8Array; finish: () => void }
    | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/fixture" && req.method === "HEAD")
        return new Response(null, { status: 200 });
      if (req.method === "PUT") {
        expect(req.headers.get("if-none-match")).toBe("*");
        const id = req.headers.get("x-amz-meta-write-id");
        expect(id).toMatch(/^[a-f0-9-]{36}$/);
        expect(u.searchParams.get("X-Amz-SignedHeaders")).toBe(
          "host;if-none-match;x-amz-meta-write-id",
        );
        const body = new Uint8Array(await req.arrayBuffer());
        if (rejected.length < 4) {
          rejected.push(u.pathname);
          return new Response("fixture rejection", { status: 403 });
        }
        return new Promise<Response>((resolve) => {
          pending = {
            path: u.pathname,
            writeId: id!,
            body,
            finish: () => {
              objects.set(u.pathname, { writeId: id!, body });
              resolve(new Response(null, { status: 200 }));
            },
          };
        });
      }
      if (req.method !== "HEAD" && req.method !== "GET")
        throw new Error("Unexpected fixture operation");
      const stored = objects.get(u.pathname);
      if (!stored) return new Response(null, { status: 404 });
      return new Response(
        req.method === "HEAD" ? null : new Uint8Array(stored.body),
        {
          headers: {
            "x-amz-meta-write-id": stored.writeId,
            "content-length": String(stored.body.length),
          },
        },
      );
    },
  });
  const oldEndpoint = fixtureConfig.endpoint;
  fixtureConfig.endpoint = `http://127.0.0.1:${server.port}`;
  globalThis.fetch = originalFetch;
  const actualSandbox = {
    workingDirectory: workspace,
    async exec(command: string) {
      const proc = Bun.spawn(["/bin/bash", "-c", command], {
        cwd: dir,
        env: { PATH: bin + ":/usr/bin:/bin" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, status] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { success: status === 0, stdout, stderr };
    },
  } as unknown as Sandbox;
  const errors: InstanceType<typeof VerifiedBackupOutcomeUnknownError>[] = [];
  try {
    for (let i = 0; i < 5; i++) {
      try {
        await saveVerifiedSandboxWorkspaceToR2({
          sandbox: actualSandbox,
          userId: "fixture",
          sessionId: "session",
          machineId: "machine",
        });
        throw new Error("fixture unexpectedly verified an archive");
      } catch (error) {
        expect(error).toBeInstanceOf(VerifiedBackupOutcomeUnknownError);
        errors.push(
          error as InstanceType<typeof VerifiedBackupOutcomeUnknownError>,
        );
      }
    }
    // The fixture server itself knows four requests were rejected. The
    // guest-only receipt cannot attest this for destructive production policy.
    expect(rejected).toHaveLength(4);
    expect(new Set(errors.map((e) => e.attempt.key)).size).toBe(5);
    const fifth = errors[4]!.attempt;
    expect(fifth.machineId).toBe("machine");
    expect(fifth.sessionId).toBe("session");
    expect(fifth.writeId).toBe(pending!.writeId);
    expect(pending?.path).toBe("/fixture/" + fifth.key);
    expect(fifth.bytes).toBe(pending?.body.length);
    expect(fifth.sha256).toBe(
      createHash("sha256").update(pending!.body).digest("hex"),
    );
    const thrown = errors[4]!;
    expect(Object.keys(thrown)).not.toContain("attempt");
    expect(JSON.stringify(thrown)).not.toContain(fifth.key);
    expect(inspect(thrown)).not.toContain(fifth.key);
    expect(inspect(thrown)).not.toContain(fifth.writeId);
    expect(inspect(thrown)).not.toContain("X-Amz-Signature");
    expect(thrown.message).not.toContain(fifth.key);

    expect(await realR2.r2HeadObject(fixtureConfig, fifth.key)).toMatchObject({
      exists: false,
      bytes: 0,
    });
    expect(rejected).toHaveLength(4);
    // Original single PUT commits after the client has gone away and HEAD
    // observed absence. We never reconstruct bytes or issue a retry/delete.
    pending!.finish();
    expect(await realR2.r2HeadObject(fixtureConfig, fifth.key)).toMatchObject({
      exists: true,
      writeId: fifth.writeId,
      bytes: fifth.bytes,
    });
    expect(
      await realR2.r2VerifyObjectDigest(
        fixtureConfig,
        fifth.key,
        fifth.bytes!,
        fifth.sha256!,
        fifth.writeId,
      ),
    ).toBe(true);
    expect(rejected).toHaveLength(4);
  } finally {
    pending?.finish();
    server.stop(true);
    fixtureConfig.endpoint = oldEndpoint;
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);

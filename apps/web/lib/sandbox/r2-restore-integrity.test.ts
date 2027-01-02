import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Sandbox } from "@entry-agents/sandbox";
import type { R2Config } from "./r2-workspace";

mock.module("server-only", () => ({}));
// Restore uses no database. Fail loudly if a future change starts querying it.
mock.module("drizzle-orm", () => ({
  eq: () => {
    throw new Error("unexpected database predicate");
  },
}));
mock.module("@/lib/db/client", () => ({
  db: {
    select: () => {
      throw new Error("unexpected database access");
    },
  },
}));
mock.module("@/lib/db/schema", () => ({
  users: { id: "fixture", plan: "fixture" },
}));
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
const { restoreSandboxWorkspaceFromR2 } = await import("./r2-sandbox-io");

const originalFetch = globalThis.fetch;
const legacyPointer =
  "r2:workspaces/fixture-user/sessions/fixture/workspace.tar.gz";
const verifiedPointer =
  "r2:workspaces/fixture-user/sessions/fixture/verified/machine/archive.tar.gz";
const initialText = "prior checkout must survive a failed restore\n";
const restoredText = "complete backup fixture\n".repeat(500);
let headBytes = 0;
let root: string;
let workspace: string;
let archive: Buffer;
let execCalls = 0;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "entry-r2-restore-fixture-"));
  workspace = join(root, "workspace");
  const source = join(root, "source");
  await mkdir(workspace);
  await mkdir(source);
  await writeFile(join(workspace, "project.txt"), initialText);
  await writeFile(join(source, "project.txt"), restoredText);
  const packed = spawnSync("tar", ["-czf", "-", "-C", source, "."], {
    timeout: 5000,
  });
  expect(packed.status).toBe(0);
  archive = packed.stdout;
  headBytes = archive.length;
  execCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (
      !String(input).startsWith("https://fixture.invalid/") ||
      init?.method !== "HEAD"
    )
      throw new Error("unexpected external request");
    return new Response(null, {
      status: 200,
      headers: { "content-length": String(headBytes) },
    });
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  if (root) await rm(root, { recursive: true, force: true });
});

async function localSandbox(payload: Buffer): Promise<Sandbox> {
  const fixtureArchive = join(root, "fixture.tar.gz");
  const download = join(root, "download.tar.gz");
  await writeFile(fixtureArchive, payload);
  return {
    workingDirectory: workspace,
    exec: async (command: string, cwd: string) => {
      execCalls++;
      expect(cwd).toBe(workspace);
      const paths = command.match(/\/tmp\/\.entry_r2_restore_\d+\.tar\.gz/g);
      if (!paths?.length || !paths.every((path) => path === paths[0]))
        throw new Error("unexpected restore temp path");
      const isolated = command.replaceAll(paths[0]!, download);
      // Use real GNU tar/gzip/wc/sha256sum; curl is a fixture-only copy.
      // No external credentials, provider or storage requests are possible.
      const local = spawnSync(
        "bash",
        [
          "-c",
          `curl() {
  [ "$#" -eq 4 ] && [ "$1" = "-sfS" ] && [ "$2" = "-o" ] || return 97
  case "$4" in https://fixture.invalid/*) ;; *) return 98 ;; esac
  cp -- "$FIXTURE_ARCHIVE" "$3"
}
${isolated}`,
        ],
        {
          cwd: workspace,
          env: {
            NODE_ENV: "test",
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            FIXTURE_ARCHIVE: fixtureArchive,
          },
          encoding: "utf8",
          timeout: 5000,
        },
      );
      return {
        success: local.status === 0,
        stdout: local.stdout ?? "",
        stderr: local.stderr ?? "",
      };
    },
  } as unknown as Sandbox;
}

function restore(sandbox: Sandbox, snapshotUrl = legacyPointer) {
  return restoreSandboxWorkspaceFromR2({
    sandbox,
    snapshotUrl,
    expectedUserId: "fixture-user",
  });
}

test("legacy gzip truncation rejects before extracting into the workspace", async () => {
  const truncated = archive.subarray(0, -8);
  // The stored object's HEAD agrees with the damaged archive length.
  headBytes = truncated.length;
  await expect(restore(await localSandbox(truncated))).rejects.toThrow(
    "Failed to stream/extract R2 workspace archive",
  );
  expect(await readFile(join(workspace, "project.txt"), "utf8")).toBe(
    initialText,
  );
  expect(execCalls).toBe(1);
});

test("same-size legacy gzip checksum corruption preserves the prior checkout", async () => {
  const corrupt = Buffer.from(archive);
  corrupt[corrupt.length - 8]! ^= 1;
  await expect(restore(await localSandbox(corrupt))).rejects.toThrow(
    "Failed to stream/extract R2 workspace archive",
  );
  expect(await readFile(join(workspace, "project.txt"), "utf8")).toBe(
    initialText,
  );
  expect(execCalls).toBe(1);
});

test("a valid download whose length disagrees with HEAD cannot mutate workspace", async () => {
  headBytes = archive.length + 1;
  await expect(restore(await localSandbox(archive))).rejects.toThrow(
    "Failed to stream/extract R2 workspace archive",
  );
  expect(await readFile(join(workspace, "project.txt"), "utf8")).toBe(
    initialText,
  );
  expect(execCalls).toBe(1);
});

test("a healthy legacy archive still restores useful files", async () => {
  expect(await restore(await localSandbox(archive))).toEqual({
    restored: true,
    bytes: archive.length,
  });
  expect(await readFile(join(workspace, "project.txt"), "utf8")).toBe(
    restoredText,
  );
  expect(execCalls).toBe(1);
});

test("verified archives retain checksum and structural validation", async () => {
  const checksum = createHash("sha256").update(archive).digest("hex");
  expect(
    await restore(
      await localSandbox(archive),
      verifiedPointer + "#sha256=" + checksum,
    ),
  ).toEqual({ restored: true, bytes: archive.length });
  expect(await readFile(join(workspace, "project.txt"), "utf8")).toBe(
    restoredText,
  );

  await writeFile(join(workspace, "project.txt"), initialText);
  const corrupt = Buffer.from(archive);
  corrupt[corrupt.length - 8]! ^= 1;
  await expect(
    restore(
      await localSandbox(corrupt),
      verifiedPointer + "#sha256=" + checksum,
    ),
  ).rejects.toThrow("Failed to stream/extract R2 workspace archive");
  expect(await readFile(join(workspace, "project.txt"), "utf8")).toBe(
    initialText,
  );
  expect(execCalls).toBe(2);
});

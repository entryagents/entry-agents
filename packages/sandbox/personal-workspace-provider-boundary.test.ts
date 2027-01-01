import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connectLocal } from "./local/sandbox.ts";
import { requireSandboxProvider } from "./registry.ts";
import { getSandboxCapabilities, SANDBOX_TYPES } from "./registry-types.ts";
import type { SandboxState } from "./state.ts";

const markerValues = [
  null,
  undefined,
  false,
  0,
  "",
  {},
  {
    ownerId: "fixture-owner",
    scope: { kind: "chat", id: "fixture-chat" },
    leaseGeneration: "fixture-lease",
  },
];
const scopedError = /Personal workspace requires scoped recovery/;

test("no registered provider claims owner-bound guest isolation", () => {
  for (const provider of [...SANDBOX_TYPES, "unknown"]) {
    assert.equal(getSandboxCapabilities(provider).scopedGuestExecution, false);
  }
});

test("even fresh or retired-provider state reconstruction refuses to discard a reserved marker", async () => {
  for (const id of SANDBOX_TYPES) {
    const provider = requireSandboxProvider(id);
    for (const personalWorkspace of markerValues) {
      const existing = {
        type: id,
        machineName: "fixture",
        personalWorkspace,
      } as SandboxState;
      for (const fresh of [true, false]) {
        await assert.rejects(
          async () =>
            provider.buildProvisionState({
              sessionId: "fixture",
              existing,
              fresh,
            }),
          scopedError,
        );
      }
      await assert.rejects(provider.connect(existing), scopedError);
    }
  }
  const legacy = await requireSandboxProvider("modal").buildProvisionState({
    sessionId: "fixture",
    existing: { type: "modal", volumeName: "fixture" },
  });
  assert.equal(legacy.type, "boxd");
});

test("direct local legacy connector refuses marked state before filesystem creation", async () => {
  const parent = await mkdtemp(join(tmpdir(), "entry-scope-boundary-"));
  const rootDir = join(parent, "never-created");
  try {
    const state = { rootDir, personalWorkspace: null };
    await assert.rejects(connectLocal(state), scopedError);
    await assert.rejects(stat(rootDir), { code: "ENOENT" });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

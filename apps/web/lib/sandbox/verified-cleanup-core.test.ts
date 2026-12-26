import { expect, test } from "bun:test";
import {
  isVerifiedDeleteEnabled,
  hasActiveWorkspaceWriter,
  runVerifiedCleanup,
} from "./verified-cleanup-core";
function fixture(fail?: string, missing = false) {
  const calls: string[] = [];
  const mark = async (step: string) => {
    calls.push(step);
    if (step === fail) throw new Error(step);
  };
  const run = () =>
    runVerifiedCleanup({
      connectExisting: async () => {
        await mark("connect");
        return missing ? null : "vm";
      },
      archive: async () => {
        await mark("archive");
        return { snapshotUrl: "r2:verified", bytes: 42 };
      },
      persistVerified: async () => mark("persist"),
      verifyPrevious: async () => {
        await mark("previous");
        return fail !== "invalid";
      },
      deleteAndConfirm: async () => mark("delete"),
      finish: async () => mark("clear"),
    });
  return { calls, run };
}
test("metadata committed before delete and confirmed deletion before clear", async () => {
  const { calls, run } = fixture();
  await run();
  expect(calls).toEqual(["connect", "archive", "persist", "delete", "clear"]);
});
for (const [fault, expected] of [
  ["connect", ["connect"]],
  ["archive", ["connect", "archive"]],
  ["persist", ["connect", "archive", "persist"]],
  ["delete", ["connect", "archive", "persist", "delete"]],
] as const) {
  test("never clears handle when " + fault + " fails", async () => {
    const { calls, run } = fixture(fault);
    await expect(run()).rejects.toThrow();
    expect(calls).toEqual([...expected]);
  });
}
test("already-deleted retry clears only with verified current backup", async () => {
  const valid = fixture(undefined, true);
  await valid.run();
  expect(valid.calls).toEqual(["connect", "previous", "clear"]);
  const invalid = fixture("invalid", true);
  await expect(invalid.run()).rejects.toThrow();
  expect(invalid.calls).toEqual(["connect", "previous"]);
});

test("destructive cleanup defaults off; generic true cannot enable it", () => {
  expect(isVerifiedDeleteEnabled({})).toBe(false);
  expect(
    isVerifiedDeleteEnabled({ ENTRY_ENABLE_VERIFIED_BOXD_DELETE: "true" }),
  ).toBe(false);
  expect(
    isVerifiedDeleteEnabled({
      ENTRY_ENABLE_VERIFIED_BOXD_DELETE: "isolated-canary",
    }),
  ).toBe(false);
  const canaryEnv = {
    ENTRY_ENABLE_VERIFIED_BOXD_DELETE: "isolated-canary",
    ENTRY_VERIFIED_BOXD_DELETE_CANARY_MACHINE_ID: "vm-isolated",
  };
  expect(isVerifiedDeleteEnabled(canaryEnv, "vm-isolated")).toBe(true);
  expect(isVerifiedDeleteEnabled(canaryEnv, "vm-other")).toBe(false);
  expect(isVerifiedDeleteEnabled(canaryEnv)).toBe(false);
});

test("a mutation detected after archive blocks metadata commit and deletion", async () => {
  const calls: string[] = [];
  await expect(
    runVerifiedCleanup({
      connectExisting: async () => "vm",
      archive: async () => {
        calls.push("archive");
        return { snapshotUrl: "r2:verified", bytes: 32 };
      },
      persistVerified: async () => {
        calls.push("recheck");
        throw new Error("Workspace activity changed");
      },
      verifyPrevious: async () => false,
      deleteAndConfirm: async () => {
        calls.push("delete");
      },
      finish: async () => {
        calls.push("clear");
      },
    }),
  ).rejects.toThrow("Workspace activity changed");
  expect(calls).toEqual(["archive", "recheck"]);
});

test("already running terminal on another shared session blocks cleanup", () => {
  expect(
    hasActiveWorkspaceWriter([
      { activeSandboxCommand: null },
      { activeSandboxCommand: { cmdId: "manual-op:terminal", startedAt: 1 } },
    ]),
  ).toBe(true);
  expect(
    hasActiveWorkspaceWriter([
      { activeSandboxCommand: null },
      { activeSandboxCommand: null },
    ]),
  ).toBe(false);
});

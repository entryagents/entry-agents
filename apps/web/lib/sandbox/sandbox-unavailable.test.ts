import { describe, expect, test } from "bun:test";
import type { SandboxState } from "@entry-agents/sandbox";
import { isVerifiedDemandWorkspace } from "./workspace-demand-gate";
import {
  clearUnavailableSandboxState,
  hasPausedSandboxState,
  isSandboxActive,
  isSandboxUnavailableError,
} from "./utils";

describe("isSandboxUnavailableError", () => {
  test("matches the 400 snapshot-resume failure (2026-08-30 regression)", () => {
    expect(
      isSandboxUnavailableError(
        "Status code 400 is not ok: Cannot resume sandbox: no snapshot available.",
      ),
    ).toBe(true);
  });

  test("does not match unrelated 400 errors", () => {
    expect(
      isSandboxUnavailableError(
        "Status code 400 is not ok: A sandbox with the name 'foo' already exists for this project.",
      ),
    ).toBe(false);
  });

  test("still matches the pre-existing unavailable patterns", () => {
    expect(isSandboxUnavailableError("Status code 404 is not ok")).toBe(true);
    expect(isSandboxUnavailableError("Status code 410 is not ok")).toBe(true);
    expect(isSandboxUnavailableError("sandbox is stopped")).toBe(true);
  });
});

describe("clearUnavailableSandboxState", () => {
  const expiresAt = Date.now() + 600_000;
  const retiredStates: SandboxState[] = [
    { type: "modal", volumeName: "entry-workspace-session_test", expiresAt },
    {
      type: "modal",
      sandboxId: "retired-modal-id",
      volumeName: "retained-volume",
      expiresAt,
    },
    { type: "modal", sandboxId: "retired-modal-id-only", expiresAt },
    { type: "novita", sandboxId: "retired-novita-id", expiresAt },
  ];
  const failures = ["Sandbox sb-dead not found", "sandbox is stopped"];
  const cases = retiredStates.flatMap((state) =>
    failures.map((message) => ({ state, message })),
  );

  test.each(cases)(
    "retains entire retired workspace reference after unavailable failure (%o)",
    ({ state, message }) => {
      const original = structuredClone(state);
      const retained = clearUnavailableSandboxState(state, message);

      // The retired provider cannot confirm a deletion or backup. Runtime
      // identifiers and expiry metadata are intact for verified recovery, but
      // the workspace is never advertised as runnable or paused/resumable.
      expect(retained).toEqual(original);
      expect(state).toEqual(original);
      expect(isSandboxActive(retained)).toBe(false);
      expect(hasPausedSandboxState(retained)).toBe(false);
      expect(
        isVerifiedDemandWorkspace({
          status: "running",
          lifecycleState: "active",
          sandboxState: retained,
        }),
      ).toBe(false);
    },
  );

  test.each(failures)(
    "preserves the supported Boxd machine identity without stale runtime expiry (%s)",
    (message) => {
      const boxd: SandboxState = {
        type: "boxd",
        machineId: "boxd-machine",
        machineName: "entry-workspace",
        expiresAt,
      };
      const cleared = clearUnavailableSandboxState(boxd, message);
      expect(cleared).toEqual({
        type: "boxd",
        machineId: "boxd-machine",
        machineName: "entry-workspace",
      });
      expect(isSandboxActive(cleared)).toBe(true);
    },
  );
});

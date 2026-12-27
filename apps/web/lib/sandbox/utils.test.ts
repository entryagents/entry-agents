import { describe, expect, test } from "bun:test";
import {
  hasRuntimeSandboxState,
  clearSandboxState,
  clearSandboxResumeState,
  clearUnavailableSandboxState,
  hasPausedSandboxState,
  hasResumableSandboxState,
  isSandboxActive,
} from "./utils";

describe("boxd runtime state", () => {
  test("treats a stable boxd machine without expiresAt as active", () => {
    const state = {
      type: "boxd" as const,
      machineId: "machine-123",
      machineName: "entry-session-hash",
    };

    expect(hasRuntimeSandboxState(state)).toBe(true);
    expect(isSandboxActive(state)).toBe(true);
  });

  test("retired Modal without expiry is not active", () => {
    const state = {
      type: "modal" as const,
      sandboxId: "sandbox-123",
      volumeName: "entry-workspace-session",
    };

    expect(hasRuntimeSandboxState(state)).toBe(false);
    expect(isSandboxActive(state)).toBe(false);
  });

  test("generic clear helpers never strip retired workspace references", () => {
    for (const state of [
      {
        type: "modal" as const,
        sandboxId: "retired-id",
        volumeName: "volume",
        expiresAt: 1234,
      },
      { type: "modal" as const, sandboxId: "retired-id-only", expiresAt: 1234 },
      {
        type: "novita" as const,
        sandboxId: "retired-novita-id",
        expiresAt: 1234,
      },
    ]) {
      expect(clearSandboxState(state)).toEqual(state);
      expect(clearSandboxResumeState(state)).toEqual(state);
      expect(clearUnavailableSandboxState(state, "status code 404")).toEqual(
        state,
      );
    }
  });
  test("retired providers are never active for workspace demand, even with a future expiration", () => {
    for (const state of [
      {
        type: "modal" as const,
        volumeName: "legacy-volume",
        expiresAt: Date.now() + 600_000,
      },
      {
        type: "novita" as const,
        sandboxId: "legacy-runtime",
        expiresAt: Date.now() + 600_000,
      },
    ]) {
      expect(isSandboxActive(state)).toBe(false);
      expect(hasResumableSandboxState(state)).toBe(true);
      expect(hasPausedSandboxState(state)).toBe(false);
    }
  });
});

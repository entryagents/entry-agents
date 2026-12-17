import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_SESSION_FAILURE_REASON,
  buildSessionStatusReconcilePatch,
  extractSessionFailureReason,
  sanitizeSessionFailureReason,
} from "./session-status-reconcile";

describe("session-status-reconcile", () => {
  test("never leaves lifecycleError null when marking a session failed", () => {
    const fixedNow = new Date("2026-12-17T12:00:00.000Z");

    expect(buildSessionStatusReconcilePatch("failed", undefined, fixedNow)).toEqual({
      status: "failed",
      lifecycleError: DEFAULT_SESSION_FAILURE_REASON,
      updatedAt: fixedNow,
    });

    expect(buildSessionStatusReconcilePatch("failed", "   ", fixedNow)).toEqual({
      status: "failed",
      lifecycleError: DEFAULT_SESSION_FAILURE_REASON,
      updatedAt: fixedNow,
    });

    expect(
      buildSessionStatusReconcilePatch(
        "failed",
        "AI_APICallError: upstream gateway 502",
        fixedNow,
      ),
    ).toEqual({
      status: "failed",
      lifecycleError: "AI_APICallError: upstream gateway 502",
      updatedAt: fixedNow,
    });
  });

  test("clears lifecycleError when reconciling a session back to completed", () => {
    const fixedNow = new Date("2026-12-17T12:00:00.000Z");
    expect(
      buildSessionStatusReconcilePatch(
        "completed",
        "stale error should be ignored",
        fixedNow,
      ),
    ).toEqual({
      status: "completed",
      lifecycleError: null,
      updatedAt: fixedNow,
    });
  });

  test("extractSessionFailureReason handles Error subclasses, plain strings, objects, and timeouts", () => {
    const customErr = new TypeError("Cannot read properties of undefined");
    expect(extractSessionFailureReason(customErr)).toBe(
      "TypeError: Cannot read properties of undefined",
    );

    expect(extractSessionFailureReason(new Error("exec timed out"))).toBe(
      "exec timed out",
    );

    expect(extractSessionFailureReason("Gateway timeout")).toBe(
      "Gateway timeout",
    );

    expect(extractSessionFailureReason({ message: "Boxd 503" })).toBe(
      "Boxd 503",
    );

    expect(extractSessionFailureReason(undefined, "timed_out")).toBe(
      "Workflow run timed out",
    );

    expect(extractSessionFailureReason(null, "failed")).toBe(
      DEFAULT_SESSION_FAILURE_REASON,
    );
  });

  test("sanitizeSessionFailureReason strips NUL bytes, control chars, and bounds to 500 chars", () => {
    const dirty = "Error:\u0000\x07 line1\n\n\tline2  ";
    expect(sanitizeSessionFailureReason(dirty)).toBe("Error: line1 line2");

    const huge = "x".repeat(900);
    const sanitized = sanitizeSessionFailureReason(huge)!;
    expect(sanitized.length).toBe(500);
    expect(sanitized.endsWith("…")).toBe(true);
  });

  test("hibernation preserves lifecycleError on already-failed sessions", () => {
    const webRoot = path.resolve(import.meta.dir, "../..");
    const lifecycleSrc = fs.readFileSync(
      path.join(webRoot, "lib/sandbox/lifecycle.ts"),
      "utf8",
    );
    expect(lifecycleSrc).toContain(
      'session.status === "failed" && session.lifecycleError',
    );
  });
});

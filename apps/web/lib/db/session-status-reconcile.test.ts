import { describe, expect, test } from "bun:test";
import {
  buildSessionStatusReconcilePatch,
  DEFAULT_SESSION_FAILURE_REASON,
  extractSessionFailureReason,
  preserveFailedSessionLifecycleError,
  sanitizeSessionFailureReason,
} from "./session-status-reconcile";

describe("session status reconcile", () => {
  test("never leaves lifecycleError null when marking a session failed", () => {
    const now = new Date("2026-12-17T00:00:00Z");

    expect(buildSessionStatusReconcilePatch("failed", null, now)).toEqual({
      status: "failed",
      lifecycleError: DEFAULT_SESSION_FAILURE_REASON,
      updatedAt: now,
    });

    expect(buildSessionStatusReconcilePatch("failed", "   ", now)).toEqual({
      status: "failed",
      lifecycleError: DEFAULT_SESSION_FAILURE_REASON,
      updatedAt: now,
    });

    expect(
      buildSessionStatusReconcilePatch(
        "failed",
        "AI_APICallError: upstream gateway 502",
        now,
      ),
    ).toEqual({
      status: "failed",
      lifecycleError: "AI_APICallError: upstream gateway 502",
      updatedAt: now,
    });
  });

  test("clears lifecycleError when reconciling a session back to completed", () => {
    const now = new Date("2026-12-17T00:00:00Z");
    expect(
      buildSessionStatusReconcilePatch("completed", "ignored", now),
    ).toEqual({
      status: "completed",
      lifecycleError: null,
      updatedAt: now,
    });
  });

  test("sanitizes NUL bytes, control chars, secrets, and bounds long error strings", () => {
    expect(sanitizeSessionFailureReason("err\u0000\n\t  with   spaces")).toBe(
      "err with spaces",
    );

    const redacted = sanitizeSessionFailureReason(
      "Failed auth Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig using postgres://user:pass@host/db and sk-proj-1234567890abcdef",
    );
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(redacted).not.toContain("user:pass");
    expect(redacted).not.toContain("sk-proj-1234567890abcdef");
    expect(redacted).toContain("Bearer [REDACTED]");
    expect(redacted).toContain("postgres://[REDACTED]");
    expect(redacted).toContain("[REDACTED_KEY]");

    const long = "x".repeat(700);
    const bounded = sanitizeSessionFailureReason(long);
    expect(bounded).not.toBeNull();
    expect(bounded!.length).toBe(500);
    expect(bounded!.endsWith("…")).toBe(true);
  });

  test("extracts informative error reasons from Error, object, timeout, and empty Error", () => {
    const err = new Error("Model timed out waiting for first token");
    err.name = "AI_TimeoutError";
    expect(extractSessionFailureReason(err)).toBe(
      "AI_TimeoutError: Model timed out waiting for first token",
    );

    const blankError = new Error("placeholder");
    blankError.message = "";
    expect(extractSessionFailureReason(blankError, "timed_out")).toBe(
      "Workflow run timed out",
    );
    expect(extractSessionFailureReason(blankError)).toBe(
      DEFAULT_SESSION_FAILURE_REASON,
    );
    expect(extractSessionFailureReason(null, "timed_out")).toBe(
      "Workflow run timed out",
    );
    expect(extractSessionFailureReason(undefined, "failed")).toBe(
      DEFAULT_SESSION_FAILURE_REASON,
    );
    expect(extractSessionFailureReason({ message: "sandbox died" })).toBe(
      "sandbox died",
    );
  });

  test("omits lifecycleError on hibernation for failed sessions so DB keeps authoritative error", () => {
    const baseUpdate = {
      lifecycleState: "hibernated" as const,
      sandboxExpiresAt: null,
      hibernateAfter: null,
      lifecycleRunId: null,
      lifecycleError: null as string | null,
    };

    const forFailed = preserveFailedSessionLifecycleError(baseUpdate, "failed");
    expect("lifecycleError" in forFailed).toBe(false);
    expect(forFailed.lifecycleState).toBe("hibernated");

    const forCompleted = preserveFailedSessionLifecycleError(
      baseUpdate,
      "completed",
    );
    expect(forCompleted.lifecycleError).toBeNull();
  });
});

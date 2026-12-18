import { describe, expect, mock, test } from "bun:test";
import {
  buildSessionStatusReconcilePatch,
  DEFAULT_SESSION_FAILURE_REASON,
  extractSessionFailureReason,
  sanitizeSessionFailureReason,
} from "./session-status-reconcile";

// The lifecycle module is server-only; stub the guard for this unit test.
mock.module("server-only", () => ({}));
const { buildHibernatedLifecycleUpdate } =
  await import("@/lib/sandbox/lifecycle");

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

  test("leaves lifecycleError untouched when reconciling back to completed", () => {
    const now = new Date("2026-12-17T00:00:00Z");
    expect(
      buildSessionStatusReconcilePatch("completed", "ignored", now),
    ).toEqual({
      status: "completed",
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

  test("hibernation patch never writes lifecycleError", () => {
    // The evaluator read the session before several awaits, so writing any
    // lifecycleError value (even one re-spread from the earlier read) races
    // the reconcile path that records the real failure.
    expect("lifecycleError" in buildHibernatedLifecycleUpdate()).toBe(false);
    expect(buildHibernatedLifecycleUpdate().lifecycleState).toBe("hibernated");
  });

  test("redacts AWS keys, Slack tokens, raw JWTs, and query-string secrets", () => {
    const redacted = sanitizeSessionFailureReason(
      "creds AKIAIOSFODNN7EXAMPLE slack xoxb-1234567890-abcdefghij jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U callback?token=abc123secret",
    );
    expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(redacted).not.toContain("xoxb-1234567890");
    expect(redacted).not.toContain("eyJzdWIiOiIxMjM0NTY3ODkwIn0");
    expect(redacted).not.toContain("abc123secret");
    expect(redacted).toContain("[REDACTED_AWS_KEY]");
    expect(redacted).toContain("[REDACTED_SLACK_TOKEN]");
    expect(redacted).toContain("[REDACTED_JWT]");
  });

  test("detects a timeout from the error itself, not only the status string", () => {
    // The runtime can report a timeout as status "failed" with a useless
    // error: the timeout is then detected from the error itself.
    const timeoutError = new Error("   ");
    timeoutError.name = "TimeoutError";
    expect(extractSessionFailureReason(timeoutError, "failed")).toBe(
      "Workflow run timed out",
    );
    // A specific message is more useful than the generic timeout label.
    expect(
      extractSessionFailureReason(new Error("ETIMEDOUT waiting for gateway")),
    ).toBe("ETIMEDOUT waiting for gateway");
    const blank = new Error("   ");
    expect(extractSessionFailureReason(blank, "timed_out")).toBe(
      "Workflow run timed out",
    );
    // A plain empty Error with no timeout signal still gets the default.
    expect(extractSessionFailureReason(new Error("   "))).toBe(
      DEFAULT_SESSION_FAILURE_REASON,
    );
  });
});

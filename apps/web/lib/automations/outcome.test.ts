import { describe, expect, test } from "bun:test";
import { classifyAutomationOutcome } from "./outcome";

describe("automation terminal result", () => {
  const final = (
    outcome: string,
    body = "Checked three configured endpoints.",
  ) => `**Outcome: ${outcome}**\n\n${body}`;

  test("only completed or no-changes are successes", () => {
    for (const outcome of ["Completed", "No changes"]) {
      expect(
        classifyAutomationOutcome("completed", final(outcome)).status,
      ).toBe("succeeded");
    }
    for (const outcome of ["Partial", "Blocked"]) {
      const result = classifyAutomationOutcome("completed", final(outcome));
      expect(result.status).toBe("failed");
      expect(result.errorMessage).toContain(outcome);
      expect(result.summary).toContain("three configured endpoints");
    }
  });

  test("no progress, empty, duplicate or hidden result becomes success", () => {
    for (const text of [
      "I'll check the endpoints now.",
      final("Completed", ""),
      "Working on it\n" + final("Completed"),
      final("Completed", "**Outcome: Blocked**\nMissing access."),
      final("Completed", "## Blocked\nMissing access."),
      final("Completed", "<think>private reasoning</think>"),
      final("Completed", "Token ghp_abcdefghijklmnopqrst123456789"),
    ]) {
      const result = classifyAutomationOutcome("completed", text);
      expect(result.status).toBe("failed");
      expect(result.summary).toBeNull();
    }
  });

  test("workflow failure and cancellation take precedence over model result", () => {
    for (const status of ["failed", "aborted"] as const) {
      const result = classifyAutomationOutcome(
        status,
        final("Completed"),
        "Runtime error",
      );
      expect(result.status).toBe(status === "aborted" ? "cancelled" : "failed");
      expect(result.errorMessage).toBe("Runtime error");
    }
  });

  test("legacy explicit Markdown outcome remains readable, bounded digest", () => {
    expect(
      classifyAutomationOutcome("completed", "## No changes\n\nChecked 2 PRs.")
        .status,
    ).toBe("succeeded");
    const result = classifyAutomationOutcome(
      "completed",
      final("Completed", "x".repeat(2000)),
    );
    expect(result.summary?.length).toBe(1200);
  });
});

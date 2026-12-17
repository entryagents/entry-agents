import { describe, expect, test } from "bun:test";
import { formatActionableToolStreamError } from "./friendly-error";

describe("formatActionableToolStreamError", () => {
  test("extracts actionable schema hint for AI_InvalidToolInputError without leaking raw value", () => {
    const err = Object.assign(
      new Error(
        'AI_InvalidToolInputError: Invalid input for tool github_read: Type validation failed: Value: {"action":"get_file","owner":"entryagents"}. Error message: Required field "repo" missing',
      ),
      { name: "AI_InvalidToolInputError", toolName: "github_read" },
    );
    const formatted = formatActionableToolStreamError(err);
    expect(formatted).toContain("Invalid arguments for github_read:");
    expect(formatted).toContain('Required field "repo" missing');
    expect(formatted).not.toContain('Value: {');
    expect(formatted).not.toBe("Tool failed. Send a follow-up to retry.");
  });

  test("extracts tool name for AI_NoSuchToolError", () => {
    const err = Object.assign(
      new Error("Model tried to call unavailable tool 'tool_call'."),
      { name: "AI_NoSuchToolError", toolName: "tool_call" },
    );
    const formatted = formatActionableToolStreamError(err);
    expect(formatted).toContain('Unknown tool "tool_call"');
    expect(formatted).toContain("declared tools directly");
  });

  test("returns null for upstream provider/gateway errors so friendly sanitizer handles them", () => {
    expect(
      formatActionableToolStreamError(new Error("502 Bad Gateway from upstream provider")),
    ).toBeNull();
    expect(
      formatActionableToolStreamError(new Error("AI_NoOutputGeneratedError: No output generated")),
    ).toBeNull();
  });
});

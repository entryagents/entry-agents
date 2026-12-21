import { describe, expect, test } from "bun:test";
import { formatActionableToolStreamError } from "./friendly-error";

describe("formatActionableToolStreamError", () => {
  test("extracts safe actionable schema hints without leaking raw argument values or secrets", () => {
    const err = Object.assign(
      new Error(
        'AI_InvalidToolInputError: Invalid input for tool github_read: Type validation failed: Value: {"action":"get_file","owner":"entryagents","token":"ghp_supersecret123456789"}. Error message: Required field "repo" missing (received secret=sk-live-abc123456789)',
      ),
      { name: "AI_InvalidToolInputError", toolName: "github_read" },
    );
    const formatted = formatActionableToolStreamError(err);
    expect(formatted).toContain("Invalid arguments for github_read:");
    expect(formatted).toContain('missing required field "repo"');
    expect(formatted).not.toContain("Value: {");
    expect(formatted).not.toContain("ghp_supersecret123456789");
    expect(formatted).not.toContain("sk-live-abc123456789");
  });

  test("extracts safe Zod path and size hints for AI_InvalidToolInputError", () => {
    const err = Object.assign(
      new Error(
        'AI_InvalidToolInputError: Invalid input for tool web_search: Error message: [{"code":"too_big","maximum":3,"path":["queries"],"message":"Array must contain at most 3 element(s)"}]',
      ),
      { name: "AI_InvalidToolInputError", toolName: "web_search" },
    );
    const formatted = formatActionableToolStreamError(err);
    expect(formatted).toContain("Invalid arguments for web_search:");
    expect(formatted).toContain('invalid field "queries"');
    expect(formatted).toContain("exceeds maximum allowed size or count");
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
      formatActionableToolStreamError(
        new Error("502 Bad Gateway from upstream provider"),
      ),
    ).toBeNull();
    expect(
      formatActionableToolStreamError(
        new Error("AI_NoOutputGeneratedError: No output generated"),
      ),
    ).toBeNull();
  });
  test("never misclassifies AI_InvalidToolInputError or regular runtime errors containing no-such-tool text", () => {
    const invalidWithNoSuch = Object.assign(
      new Error(
        'AI_InvalidToolInputError: Invalid input for tool web_search: Value: {"note":"no such tool","path":["injected_secret_field"]}. Error message: [{"code":"too_big","path":["queries"]}]',
      ),
      { name: "AI_InvalidToolInputError", toolName: "web_search" },
    );
    const formatted = formatActionableToolStreamError(invalidWithNoSuch);
    expect(formatted).toContain("Invalid arguments for web_search:");
    expect(formatted).toContain('invalid field "queries"');
    expect(formatted).not.toContain("injected_secret_field");
    expect(formatted).not.toContain("Unknown tool");

    // Regular tool execution error containing "no such tool" must return null
    expect(
      formatActionableToolStreamError(
        new Error("bash stderr: no such tool installed in container"),
      ),
    ).toBeNull();
  });

  test("falls back to originalError on AI_ToolCallRepairError when cause is unusable", () => {
    const original = Object.assign(
      new Error("Model tried to call unavailable tool 'tool_call'."),
      { name: "AI_NoSuchToolError", toolName: "tool_call" },
    );
    const repairErr = Object.assign(new Error("repair failed"), {
      name: "AI_ToolCallRepairError",
      cause: new Error("unrelated"),
      originalError: original,
    });
    const formatted = formatActionableToolStreamError(repairErr);
    expect(formatted).toContain('Unknown tool "tool_call"');
  });

  test("formats AI SDK string tool-error payloads with safe hints", () => {
    const str =
      'AI_InvalidToolInputError: Invalid input for tool web_search: Error message: [{"code":"too_big","maximum":3,"path":["queries"],"message":"Array must contain at most 3 element(s)"}]';
    const formatted = formatActionableToolStreamError(str);
    expect(formatted).toContain("Invalid arguments for web_search:");
    expect(formatted).toContain('invalid field "queries"');
    expect(formatActionableToolStreamError("plain runtime error")).toBeNull();
  });
});

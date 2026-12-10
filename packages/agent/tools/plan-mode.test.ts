import { describe, expect, test } from "bun:test";
import {
  filterToolsForPlanMode,
  hasPlanModeTrigger,
  PLAN_MODE_ALLOWED_SUBAGENTS,
} from "./plan-mode";

describe("Plan Mode allowlist enforcement", () => {
  test("strips all mutating built-ins and MCP tools while keeping read-only tools", () => {
    const mergedTools = {
      // Read-only tools (must survive)
      read: {},
      grep: {},
      glob: {},
      sightline_map: {},
      sightline_list: {},
      git_status: {},
      todo_write: {},
      ask_user_question: {},
      web_search: {},
      virtual_bash: {},
      task: {},
      // Mutating built-ins (must be stripped)
      write: {},
      edit: {},
      bash: {},
      git_clone: {},
      github_cli: {},
      vercel_cli: {},
      vercel_api: {},
      sandbox: {},
      kill_process: {},
      archive_tool: {},
      create_document: {},
      data_transform: {},
      render_pdf: {},
      pgx: {},
      browser: {},
      team_board: {},
      generate_image: {},
      // MCP / bridged tools (must be stripped)
      mcp__github__create_issue: {},
      mcp__linear__update_issue: {},
      tool_call: {},
    };

    const filtered = filterToolsForPlanMode(mergedTools);
    const keys = Object.keys(filtered);

    expect(keys).toContain("read");
    expect(keys).toContain("grep");
    expect(keys).toContain("sightline_list");
    expect(keys).toContain("virtual_bash");
    expect(keys).toContain("task");

    for (const forbidden of [
      "write",
      "edit",
      "bash",
      "git_clone",
      "github_cli",
      "vercel_cli",
      "vercel_api",
      "sandbox",
      "kill_process",
      "archive_tool",
      "create_document",
      "data_transform",
      "render_pdf",
      "pgx",
      "browser",
      "team_board",
      "generate_image",
      "mcp__github__create_issue",
      "mcp__linear__update_issue",
      "tool_call",
    ]) {
      expect(keys).not.toContain(forbidden);
    }
  });

  test("only allows read-only subagent types in Plan Mode", () => {
    expect(PLAN_MODE_ALLOWED_SUBAGENTS.has("explorer")).toBe(true);
    expect(PLAN_MODE_ALLOWED_SUBAGENTS.has("architect")).toBe(true);
    expect(PLAN_MODE_ALLOWED_SUBAGENTS.has("reviewer")).toBe(true);
    expect(PLAN_MODE_ALLOWED_SUBAGENTS.has("executor")).toBe(false);
    expect(PLAN_MODE_ALLOWED_SUBAGENTS.has("design")).toBe(false);
  });

  test("hasPlanModeTrigger matches /plan and /plan-mode", () => {
    expect(hasPlanModeTrigger("/plan")).toBe(true);
    expect(hasPlanModeTrigger("/plan audit PR #510")).toBe(true);
    expect(hasPlanModeTrigger("/plan-mode review auth")).toBe(true);
    expect(hasPlanModeTrigger("  /PLAN refactor billing")).toBe(true);
    expect(hasPlanModeTrigger("/planner something")).toBe(false);
    expect(hasPlanModeTrigger("please plan this")).toBe(false);
  });

  test("disables needsApproval on every allowed tool in Plan Mode", () => {
    const filtered = filterToolsForPlanMode({
      read: { needsApproval: async () => true },
      web_fetch: { needsApproval: async () => true },
      x_lookup: { needsApproval: true },
    });
    expect((filtered.read as { needsApproval?: unknown }).needsApproval).toBe(
      false,
    );
    expect(
      (filtered.web_fetch as { needsApproval?: unknown }).needsApproval,
    ).toBe(false);
    expect(
      (filtered.x_lookup as { needsApproval?: unknown }).needsApproval,
    ).toBe(false);
  });
});

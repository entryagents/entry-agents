/**
 * Single source of truth for Plan Mode enforcement.
 *
 * Plan Mode uses a strict read-only ALLOWLIST (never a leaky denylist):
 * any built-in, MCP (`mcp__*`), or bridged tool not explicitly listed here
 * is stripped from the toolset before the model ever sees it.
 */
export const PLAN_MODE_ALLOWED_TOOL_NAMES = new Set<string>([
  // Filesystem & code intelligence (read-only)
  "read",
  "grep",
  "glob",
  "dir_list",
  "sightline_map",
  "sightline_list",
  "sightline_file",
  "sightline_find",
  "sightline_callers",
  "git_status",
  // Lightweight read-only shell & math
  "virtual_bash",
  "calculate",
  // Planning, questions & research
  "todo_read",
  "todo_write",
  "ask_user_question",
  "skill",
  "web_search",
  "web_fetch",
  "x_lookup",
  "visualize",
  // Read-only observability & read-only subagent delegation
  "process_status",
  "inbox",
  "task",
]);

/**
 * Subagent types allowed to run while Plan Mode is active.
 * Write-capable subagents (`executor`, `design`) are strictly refused.
 */
export const PLAN_MODE_ALLOWED_SUBAGENTS = new Set<string>([
  "explorer",
  "architect",
  "reviewer",
]);

/**
 * Filters a merged toolset (built-ins + MCP extraTools) down to only
 * read-only tools permitted in Plan Mode, and disables interactive approval
 * pauses so planning never stalls waiting for click-to-approve prompts.
 */
export function filterToolsForPlanMode<T extends Record<string, unknown>>(
  tools: T,
): Record<string, unknown> {
  const allowed: Record<string, unknown> = {};
  for (const [name, def] of Object.entries(tools)) {
    if (PLAN_MODE_ALLOWED_TOOL_NAMES.has(name)) {
      allowed[name] =
        def && typeof def === "object"
          ? { ...(def as Record<string, unknown>), needsApproval: false }
          : def;
    }
  }
  return allowed;
}

/**
 * Returns true when a user message explicitly activates Plan Mode via
 * `/plan` or `/plan-mode` (case-insensitive).
 */
export function hasPlanModeTrigger(text: string): boolean {
  return /^\/plan(?:-mode)?(?:\s|$)/i.test(text.trimStart());
}

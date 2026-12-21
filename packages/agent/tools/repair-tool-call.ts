export interface RepairableToolCall {
  type: "tool-call";
  toolCallId: string;
  toolName: string;
  input: string;
}

const WRAPPER_TOOL_NAMES = new Set([
  "tool_call",
  "call_tool",
  "function_call",
  "invoke_tool",
]);

function safeParseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Deterministic, zero-LLM-cost tool-call repairer wired into `experimental_repairToolCall`.
 *
 * Recovers the three highest-frequency production tool-call schema failures without
 * wasting a full model retry turn:
 * 1. Hallucinated wrapper tool (`tool_call({ toolName, arguments })`) -> unwraps to the
 *    real declared tool if it exists in `availableToolNames`.
 * 2. `web_search` called with >3 `queries` or singular `query` -> trims/normalizes.
 * 3. `github_read` called with `limit > 40`, `limit < 1`, or stringified numbers -> clamps.
 */
export function repairMalformedToolCall(params: {
  toolCall: RepairableToolCall;
  availableToolNames: ReadonlySet<string>;
}): RepairableToolCall | null {
  const { toolCall, availableToolNames } = params;
  const parsed = safeParseJsonObject(toolCall.input);
  if (!parsed) {
    return null;
  }

  let targetName = toolCall.toolName;
  let targetArgs: Record<string, unknown> = parsed;
  let changed = false;

  // 1. Unwrap hallucinated `tool_call({ toolName, arguments | args | input })`
  //    (supports up to 2 nested wrapper layers). A declared wrapper tool (e.g.
  //    the tool-bridge `tool_call({ tool, arguments })`) is left alone only
  //    when its args actually match that wrapper's shape; a call using
  //    `toolName`/`name` is still treated as a hallucinated wrapper.
  for (let depth = 0; depth < 2; depth++) {
    if (!WRAPPER_TOOL_NAMES.has(targetName.toLowerCase())) {
      break;
    }
    const isDeclaredWrapper = availableToolNames.has(targetName);
    const hasHallucinatedKey =
      typeof targetArgs.toolName === "string" ||
      typeof targetArgs.name === "string";
    if (isDeclaredWrapper && !hasHallucinatedKey) {
      break;
    }
    const innerName =
      typeof targetArgs.toolName === "string"
        ? targetArgs.toolName.trim()
        : typeof targetArgs.name === "string"
          ? targetArgs.name.trim()
          : typeof targetArgs.tool === "string"
            ? targetArgs.tool.trim()
            : "";
    if (!innerName) {
      break;
    }
    const canContinueUnwrap =
      availableToolNames.has(innerName) ||
      WRAPPER_TOOL_NAMES.has(innerName.toLowerCase());
    if (!canContinueUnwrap) {
      break;
    }
    const innerRaw =
      targetArgs.arguments ?? targetArgs.args ?? targetArgs.input ?? {};
    const innerObj =
      typeof innerRaw === "string"
        ? safeParseJsonObject(innerRaw)
        : innerRaw && typeof innerRaw === "object" && !Array.isArray(innerRaw)
          ? (innerRaw as Record<string, unknown>)
          : null;
    if (!innerObj) {
      break;
    }
    targetName = innerName;
    targetArgs = { ...innerObj };
    changed = true;
  }

  if (!availableToolNames.has(targetName)) {
    return null;
  }

  // 2. Repair `web_search` arguments (e.g. >3 queries or singular `query`)
  if (targetName === "web_search") {
    const nextArgs = { ...targetArgs };
    if (
      (!Array.isArray(nextArgs.queries) || nextArgs.queries.length === 0) &&
      typeof nextArgs.query === "string" &&
      nextArgs.query.trim().length > 0
    ) {
      nextArgs.queries = [nextArgs.query.trim()];
      delete nextArgs.query;
      changed = true;
    }
    const rawQueries = nextArgs.queries;
    if (Array.isArray(rawQueries)) {
      const cleaned = rawQueries
        .filter(
          (q): q is string => typeof q === "string" && q.trim().length > 0,
        )
        .map((q) => q.trim())
        .slice(0, 3);
      if (
        cleaned.length > 0 &&
        (cleaned.length !== rawQueries.length ||
          cleaned.some((q, idx) => q !== rawQueries[idx]))
      ) {
        nextArgs.queries = cleaned;
        changed = true;
      }
    }
    targetArgs = nextArgs;
  }

  // 3. Repair `github_read` arguments (clamp `limit`, coerce numeric strings)
  if (targetName === "github_read") {
    const nextArgs = { ...targetArgs };
    if (
      typeof nextArgs.limit === "string" &&
      /^\d+$/.test(nextArgs.limit.trim())
    ) {
      nextArgs.limit = Number(nextArgs.limit.trim());
      changed = true;
    }
    if (typeof nextArgs.limit === "number" && Number.isFinite(nextArgs.limit)) {
      const clamped = Math.min(40, Math.max(1, Math.trunc(nextArgs.limit)));
      if (clamped !== nextArgs.limit) {
        nextArgs.limit = clamped;
        changed = true;
      }
    }
    if (
      typeof nextArgs.prNumber === "string" &&
      /^\d+$/.test(nextArgs.prNumber.trim())
    ) {
      nextArgs.prNumber = Number(nextArgs.prNumber.trim());
      changed = true;
    }
    targetArgs = nextArgs;
  }

  if (!changed) {
    return null;
  }

  return {
    ...toolCall,
    toolName: targetName,
    input: JSON.stringify(targetArgs),
  };
}

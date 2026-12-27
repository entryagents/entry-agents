const READ_ONLY_TOOLS = new Set([
  "read",
  "dir_list",
  "glob",
  "grep",
  "todo_read",
  "ls",
  "find",
  "inbox",
]);

/**
 * Sliding window size (in steps) for duplicate tool-call detection.
 * Prevents legitimate repeated checks (e.g. `pnpm test`, `git status`) over a
 * multi-hour autonomous run from accumulating forever and falsely killing the turn.
 */
const SIGNATURE_WINDOW_STEPS = 20;

export function normalizeToolCallSignature(
  toolName: string,
  rawInput: unknown,
): string {
  const name = toolName || "unknown";
  if (name === "inbox") {
    const action =
      rawInput &&
      typeof rawInput === "object" &&
      (rawInput as { action?: unknown }).action === "list"
        ? "list"
        : "check";
    return `inbox:{"action":"${action}"}`;
  }
  try {
    // Tool inputs are JSON, and object key order carries no meaning. Preserve
    // array order and values (including command strings) while sorting keys at
    // every nesting level so harmless reordering cannot evade duplicate checks.
    const serialized = JSON.stringify(rawInput ?? {}, (_key, value: unknown) =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).sort(([left], [right]) =>
              left < right ? -1 : left > right ? 1 : 0,
            ),
          )
        : value,
    );
    return `${name}:${serialized}`;
  } catch {
    return name;
  }
}

export type LoopGuardDecision =
  | { action: "continue" }
  | { action: "warn"; reason: string }
  | { action: "break"; reason: string };

/**
 * Detects both consecutive and non-consecutive (alternating) tool-call loops
 * within a sliding window as well as repeated read-only exploration without novel tool inputs.
 */
export class TurnLoopGuard {
  private readonly signatureCounts = new Map<string, number>();
  private readonly recentStepSignatures: string[][] = [];
  private consecutiveStaleReadOnlySteps = 0;
  private warned = false;
  private stepsSinceWarn = 0;

  private evictOldestStepIfNeeded(): void {
    while (this.recentStepSignatures.length >= SIGNATURE_WINDOW_STEPS) {
      const oldest = this.recentStepSignatures.shift();
      if (!oldest) break;
      for (const sig of oldest) {
        const count = (this.signatureCounts.get(sig) ?? 0) - 1;
        if (count <= 0) {
          this.signatureCounts.delete(sig);
        } else {
          this.signatureCounts.set(sig, count);
        }
      }
    }
  }

  recordStep(
    toolCalls: Array<{ toolName: string; signature: string }>,
  ): LoopGuardDecision {
    if (toolCalls.length === 0) {
      this.consecutiveStaleReadOnlySteps = 0;
      return { action: "continue" };
    }

    this.evictOldestStepIfNeeded();
    const stepSigs: string[] = [];

    let maxRepeat = 0;
    let hasNovelSignature = false;
    for (const tc of toolCalls) {
      stepSigs.push(tc.signature);
      const previous = this.signatureCounts.get(tc.signature) ?? 0;
      if (previous === 0) hasNovelSignature = true;
      const next = previous + 1;
      this.signatureCounts.set(tc.signature, next);
      maxRepeat = Math.max(maxRepeat, next);
    }
    this.recentStepSignatures.push(stepSigs);

    const allReadOnly = toolCalls.every((tc) =>
      READ_ONLY_TOOLS.has(tc.toolName),
    );
    // A long sequence of different files/queries can be useful exploration, not
    // proof of a loop. Count stale read-only steps only when every signature
    // has already appeared in the bounded window. The global step/time/spend
    // limits still bound novel exploration.
    if (allReadOnly && !hasNovelSignature) {
      this.consecutiveStaleReadOnlySteps += 1;
    } else {
      this.consecutiveStaleReadOnlySteps = 0;
    }

    if (this.warned) {
      this.stepsSinceWarn += 1;
      if (maxRepeat >= 4) {
        return {
          action: "break",
          reason: `Repeated tool call ${maxRepeat}x within ${SIGNATURE_WINDOW_STEPS} steps after warning`,
        };
      }
      if (
        this.stepsSinceWarn >= 3 &&
        this.consecutiveStaleReadOnlySteps >= 12
      ) {
        return {
          action: "break",
          reason: `Continued read-only exploration without novel inputs (${this.consecutiveStaleReadOnlySteps} steps) after warning`,
        };
      }
      // Clear stale warning once the agent has moved on and no signature is near threshold
      if (
        maxRepeat < 3 &&
        this.consecutiveStaleReadOnlySteps < 12 &&
        this.stepsSinceWarn >= 3
      ) {
        this.warned = false;
        this.stepsSinceWarn = 0;
      }
      return { action: "continue" };
    }

    if (maxRepeat >= 3) {
      this.warned = true;
      return {
        action: "warn",
        reason: `Tool call repeated ${maxRepeat}x`,
      };
    }

    if (this.consecutiveStaleReadOnlySteps >= 12) {
      this.warned = true;
      return {
        action: "warn",
        reason: `Read-only exploration repeated existing inputs for ${this.consecutiveStaleReadOnlySteps} consecutive steps`,
      };
    }

    return { action: "continue" };
  }
}

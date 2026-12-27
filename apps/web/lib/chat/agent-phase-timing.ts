/** Fixed vocabulary, integer milliseconds; no identities or user content. */
export const AGENT_TIMING_PHASES = [
  "setup",
  "catalog",
  "preflight",
  "prepare_agent",
  "integration_setup",
  "model_open",
  "stream_and_tools",
  "checkpoint_drain",
  "stream_flush",
  "model_result",
  "persist_result",
  "recover_error",
  "cleanup_checkpoint",
  "cleanup_stream",
  "cleanup_dependencies",
] as const;
export type AgentTimingPhase = (typeof AGENT_TIMING_PHASES)[number];
export type AgentPhaseTiming = {
  version: 1;
  wallMs: number;
  phases: Partial<Record<AgentTimingPhase, number>>;
};
export type AggregateAgentPhaseTiming = AgentPhaseTiming & {
  measuredAttempts: number;
};
const MAX_ATTEMPT_MS = 24 * 60 * 60 * 1000;
const MAX_TOTAL_MS = 2_147_483_647;

/** This clock is created/called inside the Node step, never in workflow replay.
 * Consecutive rounded cumulative timestamps partition wall time exactly. */
export function createAgentPhaseClock(now = () => performance.now()) {
  const started = now();
  let elapsed = 0;
  let phase: AgentTimingPhase = "setup";
  let stopped = false;
  const phases: AgentPhaseTiming["phases"] = {};
  function closePhase() {
    const timestamp = now();
    const next = Number.isFinite(timestamp - started)
      ? Math.min(
          MAX_ATTEMPT_MS,
          Math.max(elapsed, Math.round(timestamp - started)),
        )
      : elapsed;
    phases[phase] = (phases[phase] ?? 0) + next - elapsed;
    elapsed = next;
  }
  return {
    mark(next: AgentTimingPhase) {
      if (stopped || phase === next) return;
      closePhase();
      phase = next;
    },
    finish(): AgentPhaseTiming {
      if (!stopped) {
        closePhase();
        stopped = true;
      }
      return { version: 1, wallMs: elapsed, phases: { ...phases } };
    },
  };
}

/** Pure bounded aggregate for the replaying workflow. Missing/rejected
 * receipts are not reclassified as zero-duration attempts. */
export function mergeAgentPhaseTiming(
  current: AggregateAgentPhaseTiming | null,
  sample: AgentPhaseTiming | undefined,
): AggregateAgentPhaseTiming | null {
  if (
    !sample ||
    sample.version !== 1 ||
    !sample.phases ||
    !Number.isSafeInteger(sample.wallMs) ||
    sample.wallMs < 0 ||
    sample.wallMs > MAX_ATTEMPT_MS
  )
    return current;
  const phases: AgentPhaseTiming["phases"] = { ...current?.phases };
  let measuredMs = 0;
  for (const phase of AGENT_TIMING_PHASES) {
    const ms = sample.phases[phase];
    if (ms === undefined) continue;
    if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_ATTEMPT_MS)
      return current;
    measuredMs += ms;
    phases[phase] = (phases[phase] ?? 0) + ms;
  }
  if (
    measuredMs !== sample.wallMs ||
    (current?.wallMs ?? 0) + sample.wallMs > MAX_TOTAL_MS
  )
    return current;
  return {
    version: 1,
    wallMs: (current?.wallMs ?? 0) + sample.wallMs,
    measuredAttempts: (current?.measuredAttempts ?? 0) + 1,
    phases,
  };
}

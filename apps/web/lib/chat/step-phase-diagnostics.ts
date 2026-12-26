/** Only metadata, never prompt, tool arguments, results, credentials or user IDs. */
export type AgentStepPhase =
  | "preflight"
  | "prepare_agent"
  | "model_open"
  | "stream_and_tools"
  | "checkpoint_drain"
  | "stream_flush"
  | "model_result"
  | "persist_result"
  | "recover_error"
  | "cleanup_checkpoint"
  | "cleanup_stream"
  | "cleanup_dependencies";

type SlowStepEvent = {
  workflowRunId: string;
  stepNumber: number;
  stepAttempt: number;
  phase: AgentStepPhase;
  elapsedMs: number;
  phaseElapsedMs: number;
};

/** Best effort: one bounded metadata line per interval only for slow steps. */
export function startStepPhaseDiagnostics(
  identity: Pick<SlowStepEvent, "workflowRunId" | "stepNumber" | "stepAttempt">,
  options: {
    intervalMs?: number;
    now?: () => number;
    emit?: (event: SlowStepEvent) => void;
  } = {},
) {
  const now = options.now ?? Date.now;
  const startedAt = now();
  let phaseStartedAt = startedAt;
  let phase: AgentStepPhase = "preflight";
  let stopped = false;
  const emit =
    options.emit ??
    ((event: SlowStepEvent) =>
      console.warn("[workflow] slow agent step", JSON.stringify(event)));
  const timer = setInterval(() => {
    if (stopped) return;
    try {
      const timestamp = now();
      emit({
        ...identity,
        phase,
        elapsedMs: Math.max(0, timestamp - startedAt),
        phaseElapsedMs: Math.max(0, timestamp - phaseStartedAt),
      });
    } catch {
      // Diagnostics cannot alter the agent result.
    }
  }, options.intervalMs ?? 30_000);
  // Diagnostics must not keep a Node invocation alive on their own.
  if (typeof timer === "object" && "unref" in timer) timer.unref();

  return {
    mark(next: AgentStepPhase) {
      if (stopped || phase === next) return;
      phase = next;
      phaseStartedAt = now();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

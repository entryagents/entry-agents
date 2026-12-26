import { describe, expect, test } from "bun:test";
import { startStepPhaseDiagnostics } from "./step-phase-diagnostics";

const identity = {
  workflowRunId: "synthetic-run",
  stepNumber: 6,
  stepAttempt: 0,
};

describe("slow agent step diagnostics", () => {
  test("normal fast steps do not emit", async () => {
    const events: unknown[] = [];
    const tracker = startStepPhaseDiagnostics(identity, {
      intervalMs: 20,
      emit: (event) => events.push(event),
    });
    tracker.mark("model_open");
    tracker.stop();
    await Bun.sleep(30);
    expect(events).toEqual([]);
  });

  test("reports the current phase without content and stops", async () => {
    let time = 1_000;
    const events: unknown[] = [];
    const tracker = startStepPhaseDiagnostics(identity, {
      intervalMs: 5,
      now: () => time,
      emit: (event) => events.push(event),
    });
    time = 1_010;
    tracker.mark("checkpoint_drain");
    time = 1_020;
    await Bun.sleep(30);
    tracker.stop();
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(event).toEqual({
        ...identity,
        phase: "checkpoint_drain",
        elapsedMs: 20,
        phaseElapsedMs: 10,
      });
    }
    const count = events.length;
    tracker.mark("cleanup_dependencies");
    await Bun.sleep(20);
    expect(events).toHaveLength(count);
  });

  test("failed diagnostic emitter does not affect cleanup", async () => {
    let attempts = 0;
    const tracker = startStepPhaseDiagnostics(identity, {
      intervalMs: 5,
      emit: () => {
        attempts++;
        throw new Error("logger unavailable");
      },
    });
    await Bun.sleep(20);
    tracker.stop();
    expect(attempts).toBeGreaterThan(0);
  });
});

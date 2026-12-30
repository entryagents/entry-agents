import { expect, test } from "bun:test";
import {
  rememberSchedulerOutcome,
  reconcileSchedulerOutcomes,
  scheduleNeedsRecovery,
} from "./automation-scheduler-status";
const a = { id: "a", status: "active" as const, schedulerRunId: "old" };
const b = { id: "b", status: "active" as const, schedulerRunId: "other" };

test("pending API result replaces misleading active state and survives same-claim refresh", () => {
  const remembered = rememberSchedulerOutcome(new Map(), a, true);
  expect(scheduleNeedsRecovery(a, remembered)).toBe(true);
  expect(scheduleNeedsRecovery(b, remembered)).toBe(false);
  expect(
    scheduleNeedsRecovery(a, reconcileSchedulerOutcomes(remembered, [a, b])),
  ).toBe(true);
  // Ordinary save did not verify scheduling and therefore must not clear hold.
  expect(
    scheduleNeedsRecovery(a, rememberSchedulerOutcome(remembered, a)),
  ).toBe(true);
});

test("reload detects missing or nominated claims without a previous mutation", () => {
  expect(scheduleNeedsRecovery({ ...a, schedulerRunId: null }, new Map())).toBe(
    true,
  );
  expect(
    scheduleNeedsRecovery(
      { ...a, schedulerRunId: "pending-scheduler:test" },
      new Map(),
    ),
  ).toBe(true);
  expect(scheduleNeedsRecovery(a, new Map())).toBe(false);
});

test("pause hides recovery without erasing uncertainty; exact successful launch resolves it", () => {
  const remembered = rememberSchedulerOutcome(new Map(), a, true);
  const paused = { ...a, status: "paused" as const };
  expect(scheduleNeedsRecovery(paused, remembered)).toBe(false);
  const afterPause = reconcileSchedulerOutcomes(remembered, [paused]);
  expect(scheduleNeedsRecovery(a, afterPause)).toBe(true);
  expect(
    scheduleNeedsRecovery(a, rememberSchedulerOutcome(afterPause, a, false)),
  ).toBe(false);
});

test("new concrete claim resolves previous observation, but pending and unrelated claims do not", () => {
  const pending = rememberSchedulerOutcome(
    rememberSchedulerOutcome(new Map(), a, true),
    b,
    true,
  );
  const nominated = { ...a, schedulerRunId: "pending-scheduler:new" };
  expect(
    scheduleNeedsRecovery(
      nominated,
      reconcileSchedulerOutcomes(pending, [nominated, b]),
    ),
  ).toBe(true);
  const fresh = { ...a, schedulerRunId: "new" };
  const reconciled = reconcileSchedulerOutcomes(pending, [fresh, b]);
  expect(scheduleNeedsRecovery(fresh, reconciled)).toBe(false);
  expect(scheduleNeedsRecovery(b, reconciled)).toBe(true);
  expect(reconcileSchedulerOutcomes(reconciled, [fresh]).size).toBe(0);
});

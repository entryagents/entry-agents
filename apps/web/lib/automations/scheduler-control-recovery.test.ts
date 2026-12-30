import { beforeEach, expect, mock, test } from "bun:test";
import type { SchedulerRecoveryState } from "./scheduler-control";
mock.module("server-only", () => ({}));
const owner = {
  id: "auto1",
  userId: "owner",
  status: "active",
  schedulerRunId: "legacy",
};
let current: Record<string, unknown> | undefined;
let status: string;
let statusError: Error | null;
let changed: Record<string, unknown> | undefined;
const read = mock(async () => current);
const run = mock((_id: string) => ({
  get status() {
    if (statusError) throw statusError;
    if (changed) current = changed;
    return Promise.resolve(status);
  },
  cancel,
}));
const cancel = mock(async () => {});
const start = mock(async () => ({ runId: "new" }));
const write = mock(async () => current);
mock.module("workflow/api", () => ({ getRun: run, start }));
mock.module("@/lib/db/automations", () => ({
  getAutomationById: read,
  updateAutomation: write,
}));
mock.module("@/lib/billing/managed-feature-access-server", () => ({
  getUserManagedFeatureAccess: async () => ({ allowed: true }),
}));
mock.module("@/app/workflows/automation-scheduler", () => ({
  automationSchedulerWorkflow: async () => {},
}));
const {
  observeAutomationSchedulerForRecovery,
  ensureAutomationSchedulerRunning,
} = await import("./scheduler-control");
beforeEach(() => {
  current = { ...owner };
  status = "running";
  statusError = null;
  changed = undefined;
  for (const m of [read, run, cancel, start, write]) m.mockClear();
});
const cases: [string, SchedulerRecoveryState][] = [
  ["pending", "live"],
  ["running", "live"],
  ["completed", "terminal"],
  ["failed", "terminal"],
  ["cancelled", "terminal"],
  ["surprise", "unknown"],
];
test.each(cases)("%s is observation only", async (value, outcome) => {
  status = value;
  expect(await observeAutomationSchedulerForRecovery("auto1")).toBe(outcome);
  expect(run).toHaveBeenCalledWith("legacy");
  expect(cancel).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});
test.each([
  "WorkflowRunNotFoundError",
  "RunExpiredError",
  "WorkflowWorldError",
])("%s is unknown, never launch", async (name) => {
  statusError = new Error("lookup failed");
  statusError.name = name;
  expect(await observeAutomationSchedulerForRecovery("auto1")).toBe("unknown");
  expect(cancel).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});
test("changed claim after terminal observation is held", async () => {
  status = "completed";
  changed = { ...owner, schedulerRunId: "new" };
  expect(await observeAutomationSchedulerForRecovery("auto1")).toBe("unknown");
  expect(start).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});
test("null claim or paused automation is held without SDK read", async () => {
  current = { ...owner, schedulerRunId: null };
  expect(await observeAutomationSchedulerForRecovery("auto1")).toBe(
    "missing-claim",
  );
  current = { ...owner, status: "paused" };
  expect(await observeAutomationSchedulerForRecovery("auto1")).toBe("inactive");
  expect(run).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});
test("intentional initial start without existing claim is unchanged", async () => {
  current = { ...owner, schedulerRunId: null };
  expect(await ensureAutomationSchedulerRunning("auto1")).toBe("new");
  expect(start).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledTimes(1);
});

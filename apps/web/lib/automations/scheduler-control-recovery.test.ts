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
let cancelTerminal = true;
const cancel = mock(async () => {
  if (cancelTerminal) status = "cancelled";
});
let startMode: "ack" | "lost" | "early" | "replaced" = "ack";
const start = mock(
  async (_workflow: unknown, args: { launchClaim: string }[]) => {
    if (startMode === "early") {
      expect(current?.schedulerRunId).toBe(args[0]?.launchClaim);
      current = { ...current, schedulerRunId: "new" };
    }
    if (startMode === "replaced")
      current = { ...current, schedulerRunId: "other" };
    if (startMode === "lost")
      throw new Error("ambiguous start acknowledgement");
    return { runId: "new" };
  },
);
const write = mock(
  async (
    _id: string,
    expected: Record<string, unknown>,
    patch: Record<string, unknown>,
  ) => {
    if (
      !current ||
      current.status !== "active" ||
      current.schedulerRunId !== expected.schedulerRunId
    )
      return undefined;
    current = { ...current, ...patch };
    return current;
  },
);
mock.module("workflow/api", () => ({ getRun: run, start }));
mock.module("@/lib/db/automations", () => ({
  getAutomationById: read,
  compareAndSetAutomationScheduler: write,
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
  startMode = "ack";
  cancelTerminal = true;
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
  expect(write).toHaveBeenCalledTimes(2);
});

test("concurrent explicit restarts nominate only one new scheduler", async () => {
  const results = await Promise.all([
    ensureAutomationSchedulerRunning("auto1", { forceRestart: true }),
    ensureAutomationSchedulerRunning("auto1", { forceRestart: true }),
  ]);
  expect(results.filter((id) => id === "new")).toHaveLength(1);
  expect(results.filter((id) => id === null)).toHaveLength(1);
  expect(start).toHaveBeenCalledTimes(1);
  expect(cancel.mock.calls.length).toBeGreaterThanOrEqual(1);
  expect(current?.schedulerRunId).toBe("new");
});

test("unknown start acknowledgement retains pending claim without repeated start", async () => {
  startMode = "lost";
  await expect(
    ensureAutomationSchedulerRunning("auto1", { forceRestart: true }),
  ).rejects.toThrow("ambiguous");
  const claim = current?.schedulerRunId;
  expect(
    typeof claim === "string" && claim.startsWith("pending-scheduler:"),
  ).toBe(true);
  expect(
    await ensureAutomationSchedulerRunning("auto1", { forceRestart: true }),
  ).toBeNull();
  expect(await observeAutomationSchedulerForRecovery("auto1")).toBe("unknown");
  expect(current?.schedulerRunId).toBe(claim);
  expect(start).toHaveBeenCalledTimes(1);
});

test("worker can adopt nomination before caller receives ACK", async () => {
  startMode = "early";
  expect(
    await ensureAutomationSchedulerRunning("auto1", { forceRestart: true }),
  ).toBe("new");
  expect(write).toHaveBeenCalledTimes(1);
});

test("late ACK cannot displace an unrelated current owner", async () => {
  startMode = "replaced";
  expect(
    await ensureAutomationSchedulerRunning("auto1", { forceRestart: true }),
  ).toBeNull();
  expect(current?.schedulerRunId).toBe("other");
  expect(write).toHaveBeenCalledTimes(1);
});

test("explicit restart holds unknown or still-live prior scheduler without overwrite", async () => {
  cancelTerminal = false;
  expect(
    await ensureAutomationSchedulerRunning("auto1", { forceRestart: true }),
  ).toBeNull();
  expect(current?.schedulerRunId).toBe("legacy");
  expect(start).not.toHaveBeenCalled();
  statusError = new Error("unknown prior");
  expect(
    await ensureAutomationSchedulerRunning("auto1", { forceRestart: true }),
  ).toBeNull();
  expect(current?.schedulerRunId).toBe("legacy");
  expect(write).not.toHaveBeenCalled();
});

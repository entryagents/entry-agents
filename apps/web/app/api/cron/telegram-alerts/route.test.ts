import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

const originalSecret = process.env.CRON_SECRET;
const count = mock(async () => 5);
const overdueCount = mock(async () => 7);
const stuck = mock(async () => [{ id: "legacy-only" }]);
const kick = mock((_sessionId: string, _prefix: string) => {});
const reap = mock(async () => ({
  deletedNames: [],
  legacyCleanupDisabled: true,
}));
const alerts = mock(async () => []);
const pruneSnap = mock(async () => 4);
mock.module("@/lib/model-routing/snap-runtime-store", () => ({
  pruneExpiredSnapPilotData: pruneSnap,
}));
const pruneAuto = mock(async () => 3);
mock.module("@/lib/model-routing/auto-observation-store", () => ({
  pruneExpiredAutoDecisions: pruneAuto,
}));
const receiptSchedule = mock(async () => 0);
const legacySchedule = mock(async () => 1);
mock.module("@/lib/sandbox/legacy-deleted-reference-schedule", () => ({
  scheduleLegacyDeletedReferences: legacySchedule,
}));
mock.module("@/lib/sandbox/verified-cleanup-maintenance-schedule", () => ({
  schedulePendingReceiptSettlements: receiptSchedule,
}));
mock.module("@/lib/db/sessions", () => ({
  getRetainedArchivedBoxdMachineCount: count,
  getOverdueRetainedBoxdMachineCount: overdueCount,
  getStuckArchivedSessions: stuck,
}));
mock.module("@/lib/sandbox/archive-sandbox-kick", () => ({
  kickArchiveSandboxStopWorkflow: kick,
}));
mock.module("@/lib/sandbox/snapshot-retention", () => ({
  reapExpiredBoxdSnapshots: reap,
}));
mock.module("@/lib/db/admin-activity", () => ({ getAdminModelAlerts: alerts }));
mock.module("@/lib/telegram-alerts", () => ({
  checkAndNotifyTelegramAlerts: async () => {},
}));
const overdue = mock(async () => [{ id: "legacy-scheduler" }]);
const observe = mock(async (_id: string) => "unknown");
const schedulerStart = mock(async () => "unexpected");
mock.module("@/lib/db/automations", () => ({
  listOverdueActiveAutomations: overdue,
}));
mock.module("@/lib/automations/scheduler-control", () => ({
  observeAutomationSchedulerForRecovery: observe,
  ensureAutomationSchedulerRunning: schedulerStart,
}));
mock.module("@/lib/automations/runner", () => ({
  reconcileDeferredAutomaticReviews: async () => 0,
}));

const { GET } = await import("./route");

describe("authenticated archived-reference reconciliation", () => {
  beforeEach(() => {
    process.env.CRON_SECRET = "fixture-secret";
    for (const spy of [
      count,
      overdueCount,
      stuck,
      kick,
      reap,
      alerts,
      receiptSchedule,
      legacySchedule,
      pruneAuto,
      pruneSnap,
      overdue,
      observe,
      schedulerStart,
    ])
      spy.mockClear();
  });
  afterEach(() => {
    if (originalSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalSecret;
  });

  const request = (authorized = true) =>
    new Request(
      "https://fixture.invalid/api/cron/telegram-alerts",
      authorized
        ? { headers: { authorization: "Bearer fixture-secret" } }
        : undefined,
    );

  test("retained Boxd references are aggregate metadata, only legacy stuck ID is kicked", async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.retainedArchivedBoxdMachineCount).toBe(5);
    expect(result.overdueRetainedBoxdMachineCount).toBe(7);
    expect(overdueCount).toHaveBeenCalledTimes(1);
    expect(result.stuckSessionsRekicked).toBe(1);
    expect(kick).toHaveBeenCalledTimes(1);
    expect(kick).toHaveBeenCalledWith("legacy-only", "[Cron reconciliation]");
    expect(count).toHaveBeenCalledTimes(1);
    expect(receiptSchedule).toHaveBeenCalledTimes(1);
    expect(legacySchedule).toHaveBeenCalledTimes(1);
    expect(result.legacyReferenceSettlementsScheduled).toBe(1);
    expect(result.overdueAutomationsRekicked).toBe(0);
    expect(result.overdueAutomationsHeld).toBe(1);
    expect(observe).toHaveBeenCalledWith("legacy-scheduler");
    expect(schedulerStart).not.toHaveBeenCalled();
    expect(result.expiredAutoDecisionsDeleted).toBe(3);
    expect(result.expiredSnapPilotPayloadsCleared).toBe(4);
    expect(pruneSnap).toHaveBeenCalledTimes(1);
    expect(pruneAuto).toHaveBeenCalledTimes(1);
    // Existing snapshot-retention path remains independent of this count.
    expect(reap).toHaveBeenCalledTimes(1);
  });

  test("count failures are unknown, not zero, and do not add re-kicks", async () => {
    count.mockImplementationOnce(async () => {
      throw new Error("DB unavailable");
    });
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect((await response.json()).retainedArchivedBoxdMachineCount).toBeNull();
    expect(kick).toHaveBeenCalledTimes(1);
  });

  test("overdue reference diagnostic failure is unknown and never re-kicks Boxd", async () => {
    overdueCount.mockImplementationOnce(async () => {
      throw new Error("DB unavailable");
    });
    const response = await GET(request());
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.overdueRetainedBoxdMachineCount).toBeNull();
    expect(result.retainedArchivedBoxdMachineCount).toBe(5);
    expect(kick).toHaveBeenCalledTimes(1);
  });

  test("scheduler listing failure does not falsely report zero held", async () => {
    overdue.mockImplementationOnce(async () => {
      throw new Error("Unavailable");
    });
    const result = await (await GET(request())).json();
    expect(result.overdueAutomationsHeld).toBeNull();
    expect(result.overdueAutomationsRekicked).toBe(0);
    expect(schedulerStart).not.toHaveBeenCalled();
  });

  test("unauthorized or missing secret never sees count or starts workflow", async () => {
    expect((await GET(request(false))).status).toBe(401);
    delete process.env.CRON_SECRET;
    expect((await GET(request())).status).toBe(500);
    expect(pruneAuto).not.toHaveBeenCalled();
    expect(pruneSnap).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    expect(overdueCount).not.toHaveBeenCalled();
    expect(stuck).not.toHaveBeenCalled();
    expect(kick).not.toHaveBeenCalled();
    expect(reap).not.toHaveBeenCalled();
    expect(receiptSchedule).not.toHaveBeenCalled();
    expect(legacySchedule).not.toHaveBeenCalled();
    expect(overdue).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
    expect(schedulerStart).not.toHaveBeenCalled();
  });
});

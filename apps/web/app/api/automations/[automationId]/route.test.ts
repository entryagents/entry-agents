import { beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("@/lib/billing/managed-feature-access-server", () => ({
  getUserManagedFeatureAccess: async () => ({
    allowed: false,
    code: "PLAN_UPGRADE_REQUIRED",
    reason: "Paid plan required",
  }),
}));
let automation: Record<string, unknown> | null;
let deleteAllowed: boolean;
let deletes: number;
let cancelled: number;
mock.module("@/app/api/chat/_lib/chat-context", () => ({
  requireAuthenticatedUser: async () => ({ ok: true, userId: "user1" }),
}));
mock.module("@/lib/automations/scheduler-control", () => ({
  cancelAutomationScheduler: async () => {
    cancelled++;
  },
  ensureAutomationSchedulerRunning: async () => null,
}));
mock.module("@/lib/db/automations", () => ({
  getAutomationById: async () => automation,
  listAutomationRuns: async () => [],
  updateAutomation: async () => undefined,
  updateAutomationBySchedulerRevision: async () => {
    throw new Error("Unexpected schedule edit in deletion fixture");
  },
  deleteInactiveAutomation: async () => {
    deletes++;
    return deleteAllowed;
  },
}));
const route = import("./route");
const context = { params: Promise.resolve({ automationId: "auto1" }) };
const url = "https://entry.example/api/automations/auto1";

describe("automation deletion confirmation", () => {
  beforeEach(() => {
    automation = {
      id: "auto1",
      userId: "user1",
      name: "Daily briefing",
      status: "paused",
      schedulerRunId: "sched1",
    };
    deleteAllowed = true;
    deletes = 0;
    cancelled = 0;
  });
  async function del(body?: object) {
    const { DELETE } = await route;
    return DELETE(
      new Request(url, {
        method: "DELETE",
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      context,
    );
  }
  test("unconfirmed or wrong name requests do not delete", async () => {
    expect((await del()).status).toBe(400);
    expect((await del({ confirmName: "Wrong" })).status).toBe(400);
    expect(deletes).toBe(0);
    expect(cancelled).toBe(0);
  });
  test("active automation requires pause, and another owner's automation is hidden", async () => {
    automation = { ...automation, status: "active" };
    expect((await del({ confirmName: "Daily briefing" })).status).toBe(409);
    automation = { ...automation, userId: "other" };
    expect((await del({ confirmName: "Daily briefing" })).status).toBe(404);
    expect(deletes).toBe(0);
  });
  test("conditional delete refuses ongoing runs and only successful deletion cancels scheduler", async () => {
    deleteAllowed = false;
    expect((await del({ confirmName: "Daily briefing" })).status).toBe(409);
    expect(cancelled).toBe(0);
    deleteAllowed = true;
    expect((await del({ confirmName: "Daily briefing" })).status).toBe(200);
    expect(deletes).toBe(2);
    expect(cancelled).toBe(1);
  });
});

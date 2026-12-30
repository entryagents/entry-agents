import { afterEach, beforeEach, expect, mock, test } from "bun:test";
const original = process.env.AUDIT_ROUTE_SECRET;
const observe = mock(async (id: string) =>
  id === "inactive" ? "inactive" : "unknown",
);
const start = mock(async () => "unexpected");
const overdue = mock(async () => ["legacy", "inactive", "terminal"]);
mock.module("@/lib/automations/scheduler-control", () => ({
  observeAutomationSchedulerForRecovery: observe,
  ensureAutomationSchedulerRunning: start,
}));
mock.module("@/lib/db/admin-automations-telemetry", () => ({
  getAdminAutomationsTelemetry: async () => ({}),
  listOverdueActiveAutomationIds: overdue,
}));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => false }));
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => null,
}));
const { POST } = await import("./route");
beforeEach(() => {
  process.env.AUDIT_ROUTE_SECRET = "fixture-secret";
  observe.mockClear();
  start.mockClear();
  overdue.mockClear();
});
afterEach(() => {
  if (original === undefined) delete process.env.AUDIT_ROUTE_SECRET;
  else process.env.AUDIT_ROUTE_SECRET = original;
});
const request = (authorized: boolean) =>
  new Request("https://fixture.invalid/api/admin/telemetry/automations", {
    method: "POST",
    headers: authorized ? { "x-audit-secret": "fixture-secret" } : {},
    body: JSON.stringify({ action: "reconcile_schedulers" }),
  });
test("authorized sweep accurately counts candidates held, never restarts", async () => {
  const response = await POST(request(true));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ reconciled: 0, held: 2 });
  expect(observe).toHaveBeenCalledTimes(3);
  expect(start).not.toHaveBeenCalled();
});
test("unauthorized sweep never observes or restarts", async () => {
  expect((await POST(request(false))).status).toBe(401);
  expect(observe).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});

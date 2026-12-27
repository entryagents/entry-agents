import { beforeEach, expect, mock, test } from "bun:test";
import type { ManagedFeatureAccess } from "@/lib/billing/managed-feature-access";

mock.module("server-only", () => ({}));
let access: ManagedFeatureAccess;
let automation: Record<string, unknown>;
let writes: number;
let launches: number;
let engineStarts: number;
let reviewConfigWrites: number;
let workflowReads: number;
let downgradeBeforeFire: boolean;

mock.module("@/lib/billing/managed-feature-access-server", () => ({
  getUserManagedFeatureAccess: async () => {
    workflowReads++;
    if (downgradeBeforeFire && workflowReads > 1) {
      return {
        allowed: false,
        code: "PLAN_UPGRADE_REQUIRED",
        reason: "Paid plan required.",
      };
    }
    return access;
  },
}));
mock.module("@/app/api/chat/_lib/chat-context", () => ({
  requireAuthenticatedUser: async () => ({ ok: true, userId: "fixture" }),
}));
mock.module("@/lib/db/automations", () => ({
  createAutomation: async (data: Record<string, unknown>) => {
    writes++;
    return { ...data, id: "auto1" };
  },
  getAutomationById: async () => automation,
  listAutomationsByUserId: async () => [automation],
  listRecentAutomationRunsByUser: async () => [],
  listAutomationRuns: async () => [],
  deleteInactiveAutomation: async () => false,
  updateAutomation: async (_id: string, patch: Record<string, unknown>) => {
    writes++;
    Object.assign(automation, patch);
    return automation;
  },
  getRepoReviewConfig: async () => ({ id: "config1" }),
  upsertRepoReviewConfig: async (data: Record<string, unknown>) => {
    reviewConfigWrites++;
    return data;
  },
}));
mock.module("@/lib/automations/runner", () => ({
  triggerAutomationRun: async () => {
    launches++;
    // Scheduler fixture terminates after a single successful tick.
    automation.status = "paused";
    return { triggered: true };
  },
}));
mock.module("@/lib/github/review-repo-access", () => ({
  verifyReviewRepoAccess: async () => true,
}));
mock.module("workflow/api", () => ({
  start: async () => {
    engineStarts++;
    return { runId: "scheduler" };
  },
  getRun: () => ({ cancel: async () => {} }),
}));
mock.module("workflow", () => ({
  getWorkflowMetadata: () => ({ workflowRunId: "scheduler" }),
  sleep: async () => {},
}));

const { POST: create, GET: list } = await import("@/app/api/automations/route");
const { PATCH: patch } =
  await import("@/app/api/automations/[automationId]/route");
const { POST: run } =
  await import("@/app/api/automations/[automationId]/run/route");
const { PUT: configure } =
  await import("@/app/api/github/pr-reviews/config/route");
const { ensureAutomationSchedulerRunning } =
  await import("./scheduler-control");
const { automationSchedulerWorkflow } =
  await import("@/app/workflows/automation-scheduler");
const ctx = { params: Promise.resolve({ automationId: "auto1" }) };
const payload = {
  name: "Daily",
  prompt: "Read news",
  scheduleType: "daily",
  scheduleConfig: { hour: 8, minute: 0 },
  timezone: "UTC",
};
function request(method: string, body?: object) {
  return new Request("https://fixture.invalid", {
    method,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

beforeEach(() => {
  access = {
    allowed: false,
    code: "PLAN_UPGRADE_REQUIRED",
    reason: "Paid plan required.",
  };
  automation = {
    ...payload,
    id: "auto1",
    userId: "fixture",
    status: "active",
    schedulerRunId: "scheduler",
    nextRunAt: new Date(Date.now() - 60_000),
  };
  writes = 0;
  launches = 0;
  engineStarts = 0;
  reviewConfigWrites = 0;
  workflowReads = 0;
  downgradeBeforeFire = false;
});

test("free owner can view but cannot create, resume, edit active schedule, or run now", async () => {
  expect((await list()).status).toBe(200);
  expect((await create(request("POST", payload))).status).toBe(403);
  expect(
    (await patch(request("PATCH", { status: "active" }), ctx)).status,
  ).toBe(403);
  expect((await patch(request("PATCH", { name: "Changed" }), ctx)).status).toBe(
    403,
  );
  expect((await run(request("POST"), ctx)).status).toBe(403);
  expect([writes, engineStarts, launches]).toEqual([0, 0, 0]);
  expect(
    (await patch(request("PATCH", { status: "paused" }), ctx)).status,
  ).toBe(200);
  expect(automation.status).toBe("paused");
});

test("free review config cannot enable either automatic or mention trigger, but may disable both", async () => {
  const base = {
    repoOwner: "fixture",
    repoName: "project",
    enabled: false,
    triggerOnMention: false,
  };
  expect(
    (await configure(request("PUT", { ...base, enabled: true }))).status,
  ).toBe(403);
  expect(
    (await configure(request("PUT", { ...base, triggerOnMention: true })))
      .status,
  ).toBe(403);
  expect(reviewConfigWrites).toBe(0);
  expect((await configure(request("PUT", base))).status).toBe(200);
  expect(reviewConfigWrites).toBe(1);
});

test("scheduler creation and existing due workflow do not launch while denied", async () => {
  expect(
    await ensureAutomationSchedulerRunning("auto1", { forceRestart: true }),
  ).toBeNull();
  await automationSchedulerWorkflow({ automationId: "auto1" });
  expect([writes, engineStarts, launches]).toEqual([0, 0, 0]);
  expect(automation.status).toBe("active");
});

test("downgrade between due-state read and fire prevents model run and schedule mutation", async () => {
  access = { allowed: true };
  downgradeBeforeFire = true;
  await automationSchedulerWorkflow({ automationId: "auto1" });
  expect([writes, engineStarts, launches]).toEqual([0, 0, 0]);
  expect(automation.status).toBe("active");
});

test("paid owner can create, enable review, and run scheduled work", async () => {
  access = { allowed: true };
  expect((await create(request("POST", payload))).status).toBe(201);
  expect(
    (
      await configure(
        request("PUT", {
          repoOwner: "fixture",
          repoName: "project",
          enabled: true,
        }),
      )
    ).status,
  ).toBe(200);
  await automationSchedulerWorkflow({ automationId: "auto1" });
  expect(launches).toBe(1);
});

test("billing outage returns retryable unavailable (not an upgrade or success)", async () => {
  access = {
    allowed: false,
    code: "BILLING_UNAVAILABLE",
    reason: "Try again.",
  };
  expect((await create(request("POST", payload))).status).toBe(503);
  expect((await run(request("POST"), ctx)).status).toBe(503);
  expect([writes, engineStarts, launches]).toEqual([0, 0, 0]);
});

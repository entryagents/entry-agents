import { beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import type { ManagedFeatureAccess } from "@/lib/billing/managed-feature-access";

mock.module("server-only", () => ({}));
let access: ManagedFeatureAccess;
let automation: Record<string, unknown>;
let writes: number;
let launches: number;
let engineStarts: number;
let reviewConfigWrites: number;
let caseAlias: boolean;
let otherPayerCaseAlias: boolean;
let currentReviewConfig: Record<string, unknown> | undefined;
let configLookup: unknown[];
let canonicalReviewRepo: {
  id: number;
  owner: { login: string };
  name: string;
  full_name: string;
  permissions: { push: boolean };
} | null;
let savedReviewConfig: Record<string, unknown> | null;
let workflowReads: number;
let downgradeBeforeFire: boolean;
let replaceBeforeFire: boolean;
let changeBeforeEdit: boolean;
let lastEdit: Record<string, unknown> | undefined;
let pauseOnSleep: boolean;

mock.module("@/lib/billing/managed-feature-access-server", () => ({
  getUserManagedFeatureAccess: async () => {
    workflowReads++;
    if (replaceBeforeFire && workflowReads > 1)
      automation.schedulerRunId = "other";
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
  getAutomationById: async () => ({ ...automation }),
  listAutomationsByUserId: async () => [automation],
  listRecentAutomationRunsByUser: async () => [],
  listAutomationRuns: async () => [],
  deleteInactiveAutomation: async () => false,
  updateAutomation: async (_id: string, patch: Record<string, unknown>) => {
    writes++;
    lastEdit = patch;
    if (changeBeforeEdit) automation.nextRunAt = new Date(999999999999);
    Object.assign(automation, patch);
    return automation;
  },
  updateAutomationBySchedulerRevision: async (
    expected: Record<string, unknown>,
    patch: Record<string, unknown>,
  ) => {
    if (changeBeforeEdit) automation.nextRunAt = new Date(999999999999);
    if (
      automation.status !== expected.status ||
      automation.schedulerRunId !== expected.schedulerRunId ||
      automation.nextRunAt !== expected.nextRunAt
    )
      return undefined;
    writes++;
    lastEdit = patch;
    Object.assign(automation, patch);
    return automation;
  },
  compareAndSetAutomationScheduler: async (
    _id: string,
    expected: Record<string, unknown>,
    patch: Record<string, unknown>,
  ) => {
    if (
      automation.status !== "active" ||
      automation.schedulerRunId !== expected.schedulerRunId ||
      automation.nextRunAt !== expected.nextRunAt
    )
      return undefined;
    writes++;
    Object.assign(automation, patch);
    return automation;
  },
  getRepoReviewConfig: async (...args: unknown[]) => {
    configLookup = args;
    return currentReviewConfig;
  },
  hasRepoReviewConfigCaseAlias: async () => caseAlias,
  getRepoReviewDispatchPolicy: async () => ({
    configs: [],
    caseAlias: caseAlias || otherPayerCaseAlias,
  }),
  upsertRepoReviewConfig: async (data: Record<string, unknown>) => {
    reviewConfigWrites++;
    savedReviewConfig = data;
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
  verifyReviewRepoAccess: async () => ({ installationId: 1, repositoryId: 2 }),
}));
mock.module("@/lib/github/client", () => ({
  getUserOctokit: async () => ({
    rest: {
      repos: {
        get: async ({ owner, repo }: { owner: string; repo: string }) => ({
          data: canonicalReviewRepo ?? {
            id: 2,
            owner: { login: owner },
            name: repo,
            full_name: `${owner}/${repo}`,
            permissions: { push: true },
          },
        }),
      },
    },
  }),
}));
mock.module("workflow/api", () => ({
  start: async () => {
    engineStarts++;
    return { runId: "scheduler" };
  },
  getRun: () => ({
    status: Promise.resolve("cancelled"),
    cancel: async () => {},
  }),
}));
mock.module("workflow", () => ({
  getWorkflowMetadata: () => ({ workflowRunId: "scheduler" }),
  sleep: async () => {
    if (pauseOnSleep) automation.status = "paused";
  },
}));

const { POST: create, GET: list } = await import("@/app/api/automations/route");
const { PATCH: patch } =
  await import("@/app/api/automations/[automationId]/route");
const { POST: run } =
  await import("@/app/api/automations/[automationId]/run/route");
const { PUT: configure, GET: getConfig } =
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
  caseAlias = false;
  otherPayerCaseAlias = false;
  currentReviewConfig = { id: "config1" };
  configLookup = [];
  canonicalReviewRepo = null;
  savedReviewConfig = null;
  workflowReads = 0;
  downgradeBeforeFire = false;
  replaceBeforeFire = false;
  changeBeforeEdit = false;
  lastEdit = undefined;
  pauseOnSleep = false;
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

test("review config save uses canonical case and refuses former-owner redirects or changed repository id", async () => {
  access = { allowed: true };
  canonicalReviewRepo = {
    id: 2,
    owner: { login: "entryagents" },
    name: "entry-agents",
    full_name: "entryagents/entry-agents",
    permissions: { push: true },
  };
  const base = {
    repoOwner: "EntryAgents",
    repoName: "Entry-Agents",
    enabled: true,
    autoReviewDrafts: false,
  };
  expect(
    (await configure(request("PUT", { ...base, repoOwner: "thirdbase1" })))
      .status,
  ).toBe(409);
  expect(reviewConfigWrites).toBe(0);
  canonicalReviewRepo.id = 3;
  expect((await configure(request("PUT", base))).status).toBe(409);
  expect(reviewConfigWrites).toBe(0);
  canonicalReviewRepo.id = 2;
  expect((await configure(request("PUT", base))).status).toBe(200);
  expect(savedReviewConfig).toMatchObject({
    repoOwner: "entryagents",
    repoName: "entry-agents",
    enabled: true,
    autoReviewDrafts: false,
  });
  expect(reviewConfigWrites).toBe(1);
});

test("an ambiguous case alias cannot enable paid triggers, but explicit canonical opt-out remains available", async () => {
  access = { allowed: true };
  caseAlias = true;
  const base = {
    repoOwner: "fixture",
    repoName: "project",
    enabled: true,
    triggerOnMention: false,
  };
  expect((await configure(request("PUT", base))).status).toBe(409);
  expect(reviewConfigWrites).toBe(0);
  expect(
    (await configure(request("PUT", { ...base, enabled: false }))).status,
  ).toBe(200);
  expect(reviewConfigWrites).toBe(1);
});

test("current owner unsaved read never carries over former owner draft or paid settings", async () => {
  currentReviewConfig = undefined;
  caseAlias = true;
  const response = await getConfig(
    new Request("https://fixture.invalid?owner=entryagents&repo=entry-agents"),
  );
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(configLookup).toEqual(["fixture", "entryagents", "entry-agents"]);
  expect(body).toMatchObject({
    caseAlias: true,
    config: {
      id: "",
      repoOwner: "entryagents",
      repoName: "entry-agents",
      enabled: false,
      autoReviewDrafts: false,
    },
  });
  expect(reviewConfigWrites).toBe(0);
});

test("another payer's unresolved case alias holds paid writes without exposing their settings", async () => {
  access = { allowed: true };
  otherPayerCaseAlias = true;
  const base = {
    repoOwner: "fixture",
    repoName: "project",
    enabled: false,
    triggerOnMention: true,
  };
  expect((await configure(request("PUT", base))).status).toBe(409);
  expect(reviewConfigWrites).toBe(0);
  expect(
    (await configure(request("PUT", { ...base, triggerOnMention: false })))
      .status,
  ).toBe(200);
  expect(savedReviewConfig).toMatchObject({
    enabled: false,
    triggerOnMention: false,
  });
  const res = await getConfig(
    new Request("https://fixture.invalid?owner=fixture&repo=project"),
  );
  expect(await res.json()).toMatchObject({ caseAlias: false });
});

test("stale owner after due-state read cannot advance or trigger", async () => {
  access = { allowed: true };
  replaceBeforeFire = true;
  const due = automation.nextRunAt;
  await automationSchedulerWorkflow({ automationId: "auto1" });
  expect(automation.schedulerRunId).toBe("other");
  expect(automation.nextRunAt).toBe(due);
  expect(launches).toBe(0);
});

test("exact nominated workflow adopts before dispatch and mismatched nomination cannot fire", async () => {
  access = { allowed: true };
  automation.schedulerRunId = "pending-scheduler:fixture";
  await automationSchedulerWorkflow({
    automationId: "auto1",
    launchClaim: "pending-scheduler:other",
  });
  expect(launches).toBe(0);
  expect(automation.schedulerRunId).toBe("pending-scheduler:fixture");
  await automationSchedulerWorkflow({
    automationId: "auto1",
    launchClaim: "pending-scheduler:fixture",
  });
  expect(automation.schedulerRunId).toBe("scheduler");
  expect(launches).toBe(1);
});

test("normal create with no prior claim starts one scheduler", async () => {
  access = { allowed: true };
  automation.schedulerRunId = null;
  const response = await create(request("POST", payload));
  expect(response.status).toBe(201);
  expect((await response.json()).schedulerPending).toBe(false);
  expect(automation.schedulerRunId).toBe("scheduler");
  expect(engineStarts).toBe(1);
});

test("normal active schedule edit and paused resume each start one owned scheduler", async () => {
  access = { allowed: true };
  const edited = await patch(
    request("PATCH", { scheduleConfig: { hour: 9, minute: 30 } }),
    ctx,
  );
  expect(edited.status).toBe(200);
  expect((await edited.json()).schedulerPending).toBe(false);
  expect(engineStarts).toBe(1);
  automation.status = "paused";
  const resumed = await patch(request("PATCH", { status: "active" }), ctx);
  expect(resumed.status).toBe(200);
  expect((await resumed.json()).schedulerPending).toBe(false);
  expect(engineStarts).toBe(2);
});

test("paused ambiguous claim is retained and its resume reports pending", async () => {
  access = { allowed: true };
  const claim = "pending-scheduler:fixture";
  automation.schedulerRunId = claim;
  const paused = await patch(request("PATCH", { status: "paused" }), ctx);
  expect(paused.status).toBe(200);
  expect(automation.schedulerRunId).toBe(claim);
  const resumed = await patch(request("PATCH", { status: "active" }), ctx);
  expect(resumed.status).toBe(200);
  expect((await resumed.json()).schedulerPending).toBe(true);
  expect(automation.schedulerRunId).toBe(claim);
  expect(engineStarts).toBe(0);
});

test("plain rename never writes a stale nextRunAt; deliberate schedule edit conflicts", async () => {
  access = { allowed: true };
  changeBeforeEdit = true;
  const renamed = await patch(request("PATCH", { name: "renamed" }), ctx);
  expect(renamed.status).toBe(200);
  expect(lastEdit).not.toHaveProperty("nextRunAt");
  expect((automation.nextRunAt as Date).getTime()).toBe(999999999999);
  automation.nextRunAt = new Date(800000000000);
  const edited = await patch(
    request("PATCH", { scheduleConfig: { hour: 12, minute: 0 } }),
    ctx,
  );
  expect(edited.status).toBe(409);
  expect(engineStarts).toBe(0);
});

test("frozen clock 500ms before cron due does not advance or trigger; exact due contenders fire once", async () => {
  access = { allowed: true };
  automation.scheduleType = "cron";
  automation.scheduleConfig = { cronExpression: "* * * * *" };
  const due = new Date("2026-12-30T12:00:00.000Z");
  automation.nextRunAt = due;
  try {
    setSystemTime(new Date(due.getTime() - 500));
    pauseOnSleep = true;
    await automationSchedulerWorkflow({ automationId: "auto1" });
    expect(automation.nextRunAt).toBe(due);
    expect(launches).toBe(0);
    automation.status = "active";
    pauseOnSleep = false;
    setSystemTime(due);
    await Promise.all([
      automationSchedulerWorkflow({ automationId: "auto1" }),
      automationSchedulerWorkflow({ automationId: "auto1" }),
    ]);
    expect(launches).toBe(1);
    expect((automation.nextRunAt as Date).getTime()).toBeGreaterThan(
      due.getTime(),
    );
    automation.status = "active";
    pauseOnSleep = true;
    await automationSchedulerWorkflow({ automationId: "auto1" });
    expect(launches).toBe(1);
  } finally {
    setSystemTime();
  }
});

test("unchanged complete hub save preserves the same schedule and due-time owner", async () => {
  access = { allowed: true };
  const due = automation.nextRunAt;
  const response = await patch(
    request("PATCH", {
      ...payload,
      name: "Updated name",
      prompt: "Updated prompt",
      scheduleConfig: { minute: 0, hour: 8 },
      executionMode: "sandbox_free",
      modelId: null,
      reasoningEffort: null,
      notifyEmailOn: "always",
    }),
    ctx,
  );
  expect(response.status).toBe(200);
  expect((await response.json()).schedulerPending).toBeUndefined();
  expect(lastEdit).not.toHaveProperty("nextRunAt");
  expect(lastEdit).not.toHaveProperty("scheduleConfig");
  expect(automation.nextRunAt).toBe(due);
  expect(automation.schedulerRunId).toBe("scheduler");
  expect(engineStarts).toBe(0);
});

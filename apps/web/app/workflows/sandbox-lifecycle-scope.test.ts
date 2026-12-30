import { expect, mock, test } from "bun:test";

const lease = "lifecycle-boxd-v2:source";
const original = {
  id: "session",
  userId: "owner",
  status: "completed",
  lifecycleState: "active",
  lifecycleVersion: 5,
  lifecycleRunId: lease,
  sandboxState: { type: "boxd", machineId: "original" },
  hibernateAfter: new Date(Date.now() - 1000),
  lastActivityAt: new Date(Date.now() - 60000),
  sandboxExpiresAt: null,
  updatedAt: new Date(),
};
const replacement = {
  ...original,
  lifecycleRunId: "replacement-lease",
  sandboxState: { type: "boxd", machineId: "replacement" },
  lifecycleVersion: 6,
};
let woke = false;
let readsAfterWake = 0;
let stored = original;
const cleanup = mock(async () => true);
const update = mock(async () => {});
const clear = mock(
  async (_id: string, runId: string) => stored.lifecycleRunId === runId,
);
mock.module("server-only", () => ({}));
mock.module("workflow", () => ({
  sleep: async () => {
    woke = true;
  },
}));
mock.module("@/lib/db/sessions", () => ({
  getSessionById: async () => {
    if (woke && ++readsAfterWake === 2) stored = replacement;
    return structuredClone(stored);
  },
  getChatsBySessionId: async () => [],
  updateSession: update,
  clearSessionLifecycleRunIdIfOwned: clear,
}));
mock.module("@/lib/sandbox/verified-boxd-cleanup", () => ({
  cleanupBoxdWorkspace: cleanup,
}));
mock.module("@/lib/billing/credit-ledger", () => ({
  getUserBillingState: async () => {
    throw new Error("fixture billing disabled");
  },
}));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => false }));
mock.module("@/lib/billing/sandbox-policy-store", () => ({
  getSandboxPolicyConfig: async () => ({}),
}));
mock.module("@/lib/billing/sandbox-metering", () => ({
  evaluateTieredIdleDestroy: () => [],
}));
mock.module("@/lib/billing/sandbox-overflow-ledger", () => ({
  getUserSandboxUsageSummary: async () => ({}),
}));
const { sandboxLifecycleWorkflow } = await import("./sandbox-lifecycle");

test("replacement precisely between worker and actual evaluator rereads cannot reach cleanup", async () => {
  const result = await sandboxLifecycleWorkflow(
    "session",
    "sandbox-created",
    lease,
    "standard",
    { userId: "owner", machineId: "original", lifecycleVersion: 5 },
  );
  expect(readsAfterWake).toBe(2);
  expect(result).toEqual({
    skipped: false,
    evaluation: { action: "skipped", reason: "workspace-replaced" },
  });
  expect(cleanup).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(stored.lifecycleRunId).toBe("replacement-lease");
});

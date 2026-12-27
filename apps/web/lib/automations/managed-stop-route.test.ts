import { beforeEach, expect, mock, test } from "bun:test";
let confirmed = false;
let owner = "owner";
let calls: unknown[] = [];
mock.module("@/app/api/chat/_lib/chat-context", () => ({
  requireAuthenticatedUser: async () => ({ ok: true, userId: "owner" }),
}));
mock.module("@/lib/db/automations", () => ({
  getPrReviewRunById: async () => ({
    id: "run",
    userId: owner,
    chatId: "chat",
  }),
  getAutomationRunById: async () => ({
    id: "run",
    automationId: "auto",
    userId: owner,
    chatId: "chat",
  }),
  finalizePrReviewRunRecord: async () => {
    throw new Error("chat-backed run must fence");
  },
  finalizeAutomationRunRecord: async () => {
    throw new Error("chat-backed run must fence");
  },
}));
mock.module("@/lib/automations/runner", () => ({
  stopChatBackedAutomationOrReview: async (params: unknown) => {
    calls.push(params);
    return confirmed
      ? { stopped: true }
      : { stopped: false, reason: "Could not confirm Stop" };
  },
}));

const { POST: stopReview } =
  await import("@/app/api/github/pr-reviews/[runId]/stop/route");
const { POST: stopAutomation } =
  await import("@/app/api/automations/[automationId]/runs/[runId]/stop/route");
function req() {
  return new Request("https://fixture.invalid", { method: "POST" });
}
const reviewCtx = { params: Promise.resolve({ runId: "run" }) };
const autoCtx = {
  params: Promise.resolve({ automationId: "auto", runId: "run" }),
};

beforeEach(() => {
  confirmed = false;
  owner = "owner";
  calls = [];
});

test("review and automation endpoints return conflict rather than claiming unconfirmed stop", async () => {
  for (const res of [
    await stopReview(req(), reviewCtx),
    await stopAutomation(req(), autoCtx),
  ]) {
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      stopped: false,
      error: "Could not confirm Stop",
    });
  }
  expect(calls).toEqual([
    { userId: "owner", chatId: "chat" },
    { userId: "owner", chatId: "chat" },
  ]);
});

test("confirmed stops return success and unowned runs are never touched", async () => {
  confirmed = true;
  expect((await stopReview(req(), reviewCtx)).status).toBe(200);
  expect((await stopAutomation(req(), autoCtx)).status).toBe(200);
  owner = "other";
  expect((await stopReview(req(), reviewCtx)).status).toBe(404);
  expect((await stopAutomation(req(), autoCtx)).status).toBe(404);
  expect(calls).toHaveLength(2);
});

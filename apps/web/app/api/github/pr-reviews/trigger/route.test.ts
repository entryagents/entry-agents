import { beforeEach, expect, mock, test } from "bun:test";
let request: Record<string, unknown> | undefined;
let result: Record<string, unknown>;
let configReads: number;
let authenticated: boolean;

mock.module("@/app/api/chat/_lib/chat-context", () => ({
  requireAuthenticatedUser: async () =>
    authenticated
      ? { ok: true, userId: "verified-payer" }
      : {
          ok: false,
          response: Response.json({ error: "Unauthorized" }, { status: 401 }),
        },
}));
mock.module("@/lib/billing/managed-feature-access-server", () => ({
  getUserManagedFeatureAccess: async () => ({ allowed: true }),
}));
mock.module("@/lib/db/automations", () => ({
  getRepoReviewConfig: async () => {
    configReads++;
    return null;
  },
}));
mock.module("@/lib/automations/runner", () => ({
  triggerPrReviewRun: async (params: Record<string, unknown>) => {
    request = params;
    return result;
  },
}));

const { POST } = await import("./route");
function send() {
  return POST(
    new Request("https://fixture.invalid", {
      method: "POST",
      body: JSON.stringify({
        repoOwner: "owner",
        repoName: "repo",
        prNumber: 7,
        userId: "spoofed-other-payer",
      }),
    }),
  );
}
beforeEach(() => {
  request = undefined;
  result = {
    triggered: false,
    code: "REVIEW_ALREADY_RUNNING",
    reason: "A review is already running for this exact commit.",
    runId: "review-existing",
    chatId: "chat-existing",
    sessionId: "session-existing",
  };
  configReads = 0;
  authenticated = true;
});

test("manual conflict returns 409 and existing owned run/chat without trusting body payer", async () => {
  const res = await send();
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject(result);
  expect(request?.userId).toBe("verified-payer");
  expect(configReads).toBe(1);
});

test("unconfirmed dispatch returns existing run as recoverable 503, not a claimed success", async () => {
  result.code = "REVIEW_START_UNCONFIRMED";
  const res = await send();
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({
    triggered: false,
    runId: "review-existing",
    chatId: "chat-existing",
  });
});

test("successful admission returns 201 and unauthenticated request never invokes runner", async () => {
  result = { triggered: true, runId: "created" };
  expect((await send()).status).toBe(201);
  request = undefined;
  authenticated = false;
  expect((await send()).status).toBe(401);
  expect(request).toBeUndefined();
});

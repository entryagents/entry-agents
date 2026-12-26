import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { ManagedReviewPublication } from "@/lib/chat/managed-chat-presentation";

let authUser: string | null;
let review: Record<string, unknown> | null;
mock.module("@/app/api/chat/_lib/chat-context", () => ({
  requireAuthenticatedUser: async () =>
    authUser
      ? { ok: true, userId: authUser }
      : { ok: false, response: new Response(null, { status: 401 }) },
}));
mock.module("@/lib/db/automations", () => ({
  getPrReviewRunById: async (id: string) =>
    id === review?.id ? review : undefined,
}));
const route = import("./route");
const url = "https://entry.example/api/github/pr-reviews/run/publication";
const call = async (search = "?chatId=chat&sessionId=session", id = "run") =>
  (await route).GET(new Request(url + search), {
    params: Promise.resolve({ runId: id }),
  });

describe("owned review publication receipt", () => {
  beforeEach(() => {
    authUser = "owner";
    review = {
      id: "run",
      userId: "owner",
      sessionId: "session",
      chatId: "chat",
      status: "completed",
      verdict: "approve",
      summary: "Verified.",
      findings: [],
      githubReviewId: "987",
      workflowRunId: "private-workflow",
      errorMessage: "internal diagnostic",
    };
  });
  test("only authoritative public fields are returned, never workflow or debug details", async () => {
    const response = await call();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      runId: "run",
      status: "completed",
      verdict: "approve",
      summary: "Verified.",
      findings: [],
      githubReviewId: "987",
    });
  });
  test("rejects anonymous and mismatched owner, session or chat", async () => {
    authUser = null;
    expect((await call()).status).toBe(401);
    authUser = "other";
    expect((await call()).status).toBe(404);
    authUser = "owner";
    expect((await call("?chatId=other&sessionId=session")).status).toBe(404);
    expect((await call("?chatId=chat&sessionId=other")).status).toBe(404);
    expect((await call("?chatId=chat")).status).toBe(404);
    expect((await call(undefined, "another-run")).status).toBe(404);
  });
  test("active and unconfirmed terminal results preserve actual state, not inferred success", async () => {
    if (review)
      Object.assign(review, {
        status: "running",
        verdict: null,
        summary: null,
        githubReviewId: null,
      });
    const active = (await (await call()).json()) as ManagedReviewPublication;
    expect(active.status).toBe("running");
    expect(active.githubReviewId).toBeNull();
    if (review)
      Object.assign(review, {
        status: "failed",
        verdict: "approve",
        summary: "Retained",
        githubReviewId: null,
      });
    const failed = (await (await call()).json()) as ManagedReviewPublication;
    expect(failed.status).toBe("failed");
    expect(failed.githubReviewId).toBeNull();
  });
});

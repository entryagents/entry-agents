import { classifyReviewDispatchRows } from "@/lib/github/review-config-identity";
import { createHmac } from "crypto";
import { beforeEach, describe, expect, mock, test } from "bun:test";
import * as realDbClient from "@/lib/db/client";
import * as realDbSessions from "@/lib/db/sessions";
import * as realDbInstallations from "@/lib/db/installations";

mock.module("server-only", () => ({}));

mock.module("next/server", () => ({
  after: (_cb: () => Promise<void>) => {
    // Intentionally a no-op in tests: archiveSession is mocked below, so
    // nothing ever schedules background work through this in practice.
  },
}));

type FakeSession = {
  id: string;
  // Deliberately widened to `string` (not the real status union) so
  // reassigning it mid-test (to simulate the app's unarchive PATCH) never
  // trips TS's literal-narrowing on object property reads across awaited
  // calls -- this is a test fixture, not the real session record.
  status: string;
  kind: "interactive" | "pr_review" | "automation";
  prNumber: number | null;
  prStatus: string | null;
  repoOwner: string;
  repoName: string;
};

let linkedSessions: FakeSession[];
const updateSessionCalls: Array<{
  id: string;
  patch: Record<string, unknown>;
}> = [];
const archiveSessionCalls: Array<{
  id: string;
  patch: Record<string, unknown>;
}> = [];

mock.module("@/lib/db/client", () => ({
  ...realDbClient,
  db: {
    query: {
      sessions: {
        findMany: async () => linkedSessions,
      },
    },
  },
}));

mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  updateSession: async (id: string, patch: Record<string, unknown>) => {
    updateSessionCalls.push({ id, patch });
    const found = linkedSessions.find((s) => s.id === id);
    if (found) {
      Object.assign(found, patch);
    }
    return found ?? null;
  },
}));

mock.module("@/lib/sandbox/archive-session", () => ({
  archiveSession: async (
    id: string,
    options: { currentSession: FakeSession; update: Record<string, unknown> },
  ) => {
    archiveSessionCalls.push({ id, patch: options.update });
    const found = linkedSessions.find((s) => s.id === id);
    if (found) {
      Object.assign(found, options.update, { status: "archived" as const });
    }
    return { session: found ?? null, archiveTriggered: true };
  },
}));

// Installation-webhook branches aren't exercised by these tests, but the
// route module still imports these — stub them out so the import succeeds.
// Mention-handler tests below assert the instruction forwarded to
// triggerPrReviewRun; capture it here (zero-config fallback routes through
// this mock too, with config: null).
const triggerPrReviewRunCalls: Array<{ customInstruction?: string }> = [];
let automaticCandidateResults = new Map<
  string,
  { triggered: boolean; code?: string; reason?: string } | Error
>();
mock.module("@/lib/automations/runner", () => ({
  triggerPrReviewRun: async (params: { customInstruction?: string }) => {
    triggerPrReviewRunCalls.push(params);
    const result = automaticCandidateResults.get(
      (params as { userId?: string }).userId ?? "",
    );
    if (result instanceof Error) throw result;
    return result ?? { triggered: true };
  },
}));
let dispatchCaseVariant: "disabled" | "enabled" | "mixed" | null = null;
let repoReviewConfigs: Array<{
  userId: string;
  triggerOnMention: boolean;
  enabled?: boolean;
}> = [
  {
    userId: "user-1",
    triggerOnMention: true,
  },
];
mock.module("@/lib/db/automations", () => ({
  listEnabledRepoReviewConfigs: async () => [],
  getRepoReviewDispatchPolicy: async (repoOwner: string, repoName: string) => {
    const exactRows = repoReviewConfigs.map((row) => ({
      ...row,
      repoOwner,
      repoName,
    }));
    const alias = {
      userId: "legacy-user",
      triggerOnMention: dispatchCaseVariant !== "disabled",
      enabled: dispatchCaseVariant !== "disabled",
      repoOwner: repoOwner.toUpperCase(),
      repoName,
    };
    return classifyReviewDispatchRows(
      dispatchCaseVariant === "mixed"
        ? [...exactRows, alias]
        : dispatchCaseVariant
          ? [alias]
          : exactRows,
      repoOwner,
      repoName,
    );
  },
}));

let installationsByInstallationId: Array<{ userId: string }> = [];
let findUserResult: string | null = "installer-user";
const findUserCalls: Array<Record<string, unknown>> = [];
const upsertInstallationCalls: Array<Record<string, unknown>> = [];
mock.module("@/lib/db/users", () => ({
  findUserIdByGitHubAccount: async (params: Record<string, unknown>) => {
    findUserCalls.push(params);
    return findUserResult;
  },
}));

let collaboratorUserIds: string[] = [];
const resolveCollaboratorCalls: Array<Record<string, unknown>> = [];
mock.module("@/lib/github/installation-users", () => ({
  resolveEntryUsersForRepoInstallation: async (
    params: Record<string, unknown>,
  ) => {
    resolveCollaboratorCalls.push(params);
    return collaboratorUserIds;
  },
}));

let reviewPermitted = true;
const canTriggerReviewCalls: Array<Record<string, unknown>> = [];
mock.module("@/lib/github/review-permission", () => ({
  canTriggerReview: async (params: Record<string, unknown>) => {
    canTriggerReviewCalls.push(params);
    return reviewPermitted;
  },
}));

mock.module("@/lib/db/installations", () => ({
  ...realDbInstallations,
  deleteInstallationByInstallationId: async () => 0,
  getInstallationsByInstallationId: async () => installationsByInstallationId,
  updateInstallationsByInstallationId: async () => 0,
  upsertInstallation: async (input: Record<string, unknown>) => {
    upsertInstallationCalls.push(input);
    return undefined;
  },
}));

const routeModulePromise = import("./route");

const WEBHOOK_SECRET = "test-webhook-secret";

function signPayload(payloadText: string): string {
  const digest = createHmac("sha256", WEBHOOK_SECRET)
    .update(payloadText)
    .digest("hex");
  return `sha256=${digest}`;
}

async function postPullRequestEvent(body: unknown): Promise<Response> {
  const { POST } = await routeModulePromise;
  const payloadText = JSON.stringify(body);
  const req = new Request("https://example.com/api/github/webhook", {
    method: "POST",
    headers: {
      "x-github-event": "pull_request",
      "x-hub-signature-256": signPayload(payloadText),
      "content-type": "application/json",
    },
    body: payloadText,
  });
  return POST(req);
}

async function postIssueCommentEvent(body: unknown): Promise<Response> {
  const { POST } = await routeModulePromise;
  const payloadText = JSON.stringify(body);
  const req = new Request("https://example.com/api/github/webhook", {
    method: "POST",
    headers: {
      "x-github-event": "issue_comment",
      "x-hub-signature-256": signPayload(payloadText),
      "content-type": "application/json",
    },
    body: payloadText,
  });
  return POST(req);
}

function issueCommentPayload(commentBody: string) {
  return {
    action: "created",
    repository: {
      name: "entry-agents",
      owner: { login: "thirdbase1" },
    },
    issue: {
      number: 42,
      title: "Test PR",
      html_url: "https://github.com/thirdbase1/entry-agents/pull/42",
      pull_request: {},
    },
    comment: { body: commentBody, author_association: "COLLABORATOR" },
    sender: { login: "someone", type: "User" },
  };
}

function closedPayload(merged = false) {
  return {
    action: "closed",
    repository: {
      name: "entry-agents",
      owner: { login: "thirdbase1" },
    },
    pull_request: {
      number: 42,
      merged,
    },
  };
}

describe("POST /api/github/webhook (pull_request)", () => {
  beforeEach(() => {
    process.env.GITHUB_WEBHOOK_SECRET = WEBHOOK_SECRET;
    updateSessionCalls.length = 0;
    archiveSessionCalls.length = 0;
    linkedSessions = [
      {
        id: "session-1",
        kind: "pr_review",
        status: "running",
        prNumber: 42,
        prStatus: "open",
        repoOwner: "thirdbase1",
        repoName: "entry-agents",
      },
    ];
  });

  test("archives the session the first time a PR is closed", async () => {
    const res = await postPullRequestEvent(closedPayload());
    const body = (await res.json()) as { archivedSessions: number };

    expect(res.status).toBe(200);
    expect(body.archivedSessions).toBe(1);
    expect(archiveSessionCalls).toHaveLength(1);
    expect(linkedSessions[0].status).toBe("archived");
  });

  test.each([false, true])(
    "closing a PR (merged=%s) does not unexpectedly archive an interactive workspace",
    async (merged) => {
      linkedSessions.push({
        ...linkedSessions[0],
        id: "interactive-session",
        kind: "interactive",
      });
      linkedSessions.push({
        ...linkedSessions[0],
        id: "automation-session",
        kind: "automation",
      });
      const res = await postPullRequestEvent(closedPayload(merged));
      const body = (await res.json()) as {
        archivedSessions: number;
        updatedSessions: number;
      };

      expect(res.status).toBe(200);
      expect(body.archivedSessions).toBe(2);
      expect(body.updatedSessions).toBe(3);
      expect(archiveSessionCalls.map((call) => call.id)).toEqual([
        "session-1",
        "automation-session",
      ]);
      const prStatus = merged ? "merged" : "closed";
      expect(linkedSessions).toEqual([
        expect.objectContaining({
          kind: "pr_review",
          status: "archived",
          prStatus,
        }),
        expect.objectContaining({
          kind: "interactive",
          status: "running",
          prStatus,
        }),
        expect.objectContaining({
          kind: "automation",
          status: "archived",
          prStatus,
        }),
      ]);
    },
  );

  test("does not re-archive on a redelivered closed-PR event after the user unarchived", async () => {
    // First delivery: closes + archives normally.
    await postPullRequestEvent(closedPayload());
    expect(archiveSessionCalls).toHaveLength(1);

    // User manually unarchives (what the app's PATCH /api/sessions/:id
    // handler does): status flips back to running, prStatus is untouched
    // and still reflects the closed PR.
    linkedSessions[0].status = "running";

    // GitHub redelivers the exact same "closed" webhook event (retry, or
    // a manual "Redeliver" from the GitHub UI). Before the fix, this blew
    // the session's status back to "archived" with zero user action,
    // because the handler only checked session.status, not whether the
    // PR's recorded status had actually changed.
    const res = await postPullRequestEvent(closedPayload());
    const body = (await res.json()) as {
      archivedSessions: number;
      updatedSessions: number;
    };

    expect(res.status).toBe(200);
    expect(body.archivedSessions).toBe(0);
    expect(body.updatedSessions).toBe(0);
    expect(archiveSessionCalls).toHaveLength(1); // still just the first call
    expect(linkedSessions[0].status).toBe("running");
  });

  test("archives again on a genuine reopen-then-close cycle", async () => {
    await postPullRequestEvent(closedPayload());
    expect(archiveSessionCalls).toHaveLength(1);

    linkedSessions[0].status = "running";

    // A real reopen changes prStatus back to "open" first.
    await postPullRequestEvent({
      action: "reopened",
      repository: closedPayload().repository,
      pull_request: { number: 42, merged: false },
    });
    expect(linkedSessions[0].prStatus).toBe("open");

    // Closing it again for real should archive it again.
    const res = await postPullRequestEvent(closedPayload());
    const body = (await res.json()) as { archivedSessions: number };

    expect(res.status).toBe(200);
    expect(body.archivedSessions).toBe(1);
    expect(archiveSessionCalls).toHaveLength(2);
    expect(linkedSessions[0].status).toBe("archived");
  });
});
// The bot's real GitHub App slug is "entry-agents" (github.com/apps/entry-agents),
// so users type @entry-agents (GitHub autocomplete may insert "[bot]").
// STRICT: "@entry" is NOT our bot and must never trigger a run. Regression:
// the old regex matched "@entry" inside "@entry-agents" via \b and forwarded
// "-agents <instruction>", and accepted "@entry" as an alias.
describe("POST /api/github/webhook (issue_comment @mentions)", () => {
  beforeEach(() => {
    process.env.GITHUB_WEBHOOK_SECRET = WEBHOOK_SECRET;
    delete process.env.NEXT_PUBLIC_GITHUB_APP_SLUG;
    reviewPermitted = true;
    triggerPrReviewRunCalls.length = 0;
  });

  test("ignores a mention from a sender without repo permission", async () => {
    reviewPermitted = false;
    canTriggerReviewCalls.length = 0;
    const res = await postIssueCommentEvent(
      issueCommentPayload("@entry-agents review this"),
    );
    const json = (await res.json()) as { reason?: string };

    expect(res.status).toBe(200);
    expect(json.reason).toBe("sender-not-permitted");
    expect(triggerPrReviewRunCalls).toHaveLength(0);
    expect(canTriggerReviewCalls).toHaveLength(1);
    expect(canTriggerReviewCalls[0]?.repoOwner).toBe("thirdbase1");
    expect(canTriggerReviewCalls[0]?.repoName).toBe("entry-agents");
    expect(canTriggerReviewCalls[0]?.githubLogin).toBe("someone");
    expect(canTriggerReviewCalls[0]?.authorAssociation).toBe("COLLABORATOR");
  });

  test.each([
    ["@entry-agents review this auth flow", "review this auth flow"],
    ["@entry-agents[bot] review this auth flow", "review this auth flow"],
    ["hey @entry-agents please fix the auth bug", "please fix the auth bug"],
    [
      "hey @entry-agents[bot] please fix the auth bug",
      "please fix the auth bug",
    ],
    ["@ENTRY-AGENTS review this auth flow", "review this auth flow"],
  ])("forwards clean instruction for %s", async (body, expected) => {
    const res = await postIssueCommentEvent(issueCommentPayload(body));
    const json = (await res.json()) as { triggered: number };

    expect(res.status).toBe(200);
    expect(json.triggered).toBe(1);
    expect(triggerPrReviewRunCalls).toHaveLength(1);
    expect(triggerPrReviewRunCalls[0]?.customInstruction).toBe(expected);
  });

  test.each([
    "@entry review this auth flow",
    "@entry[bot] review this auth flow",
    "@entry-agentsx review this",
    "@entry-bot review this",
    "@entry-github review this",
    "no mention here at all",
  ])("ignores non-mentions: %s", async (body) => {
    const res = await postIssueCommentEvent(issueCommentPayload(body));
    const json = (await res.json()) as { reason?: string };

    expect(res.status).toBe(200);
    expect(json.reason).toBe("no-mention");
    expect(triggerPrReviewRunCalls).toHaveLength(0);
  });
});

async function postInstallationEvent(body: unknown): Promise<Response> {
  const { POST } = await routeModulePromise;
  const payloadText = JSON.stringify(body);
  const req = new Request("https://example.com/api/github/webhook", {
    method: "POST",
    headers: {
      "x-github-event": "installation",
      "x-hub-signature-256": signPayload(payloadText),
      "content-type": "application/json",
    },
    body: payloadText,
  });
  return POST(req);
}

function installationCreatedPayload() {
  return {
    action: "created",
    installation: {
      id: 9901,
      repository_selection: "selected",
      html_url: "https://github.com/apps/entry-agents/installations/9901",
      account: { login: "thirdbase1", type: "User", id: 196722958 },
    },
  };
}

function openedPullRequestPayload(draft = false) {
  return {
    action: "opened",
    installation: { id: 9901 },
    sender: { login: "thirdbase1", type: "User" },
    repository: {
      name: "entry-agents",
      owner: { login: "entryagents" },
    },
    pull_request: {
      number: 42,
      title: "Test PR",
      html_url: "https://github.com/entryagents/entry-agents/pull/42",
      draft,
      author_association: "COLLABORATOR",
      user: { login: "thirdbase1" },
      head: { sha: "abc1234", ref: "feature" },
      base: { ref: "main" },
    },
  };
}

describe("POST /api/github/webhook (installation)", () => {
  beforeEach(() => {
    process.env.GITHUB_WEBHOOK_SECRET = WEBHOOK_SECRET;
    installationsByInstallationId = [];
    findUserResult = "installer-user";
    upsertInstallationCalls.length = 0;
    findUserCalls.length = 0;
    triggerPrReviewRunCalls.length = 0;
  });

  test("records the installation on first install by resolving the installer", async () => {
    const payload = installationCreatedPayload();
    (payload as Record<string, unknown>).sender = {
      login: "thirdbase1",
      type: "User",
      id: 196722958,
    };
    const res = await postInstallationEvent(payload);
    const json = (await res.json()) as { ok: boolean; installed?: boolean };

    expect(res.status).toBe(200);
    expect(json.installed).toBe(true);
    expect(upsertInstallationCalls).toHaveLength(1);
    expect(upsertInstallationCalls[0]?.userId).toBe("installer-user");
    expect(upsertInstallationCalls[0]?.installationId).toBe(9901);
    // sender is preferred over the installation account owner
    expect(findUserCalls[0]?.githubLogin).toBe("thirdbase1");
  });

  test("does not record when the installer has no Entry account", async () => {
    findUserResult = null;
    const res = await postInstallationEvent(installationCreatedPayload());
    const json = (await res.json()) as { installed?: boolean; reason?: string };

    expect(res.status).toBe(200);
    expect(json.installed).toBe(false);
    expect(json.reason).toBe("installer-not-linked");
    expect(upsertInstallationCalls).toHaveLength(0);
  });
});

describe("POST /api/github/webhook (auto review without mention)", () => {
  beforeEach(() => {
    process.env.GITHUB_WEBHOOK_SECRET = WEBHOOK_SECRET;
    repoReviewConfigs = [];
    installationsByInstallationId = [{ userId: "user-1" }];
    collaboratorUserIds = ["collab-user"];
    resolveCollaboratorCalls.length = 0;
    triggerPrReviewRunCalls.length = 0;
    reviewPermitted = true;
    canTriggerReviewCalls.length = 0;
    automaticCandidateResults = new Map();
  });

  test("a disabled explicit config prevents zero-config auto review", async () => {
    repoReviewConfigs = [
      { userId: "user-1", triggerOnMention: true, enabled: false },
    ];
    const res = await postPullRequestEvent(openedPullRequestPayload(false));
    expect((await res.json()).reviewsTriggered).toBe(0);
    expect(triggerPrReviewRunCalls).toHaveLength(0);
  });

  test("opening a non-draft PR triggers a review with no config and no tag", async () => {
    const res = await postPullRequestEvent(openedPullRequestPayload(false));
    const json = (await res.json()) as { reviewsTriggered: number };

    expect(res.status).toBe(200);
    expect(json.reviewsTriggered).toBe(1);
    expect(triggerPrReviewRunCalls).toHaveLength(1);
  });

  test("synchronize from a maintainer on a contributor PR gates the sender without the author's association", async () => {
    const payload = openedPullRequestPayload(false);
    payload.action = "synchronize";
    payload.sender = { login: "maintainer", type: "User" };
    payload.pull_request.author_association = "CONTRIBUTOR";
    payload.pull_request.user = { login: "contributor" };
    const res = await postPullRequestEvent(payload);
    const json = (await res.json()) as { reviewsTriggered: number };

    expect(res.status).toBe(200);
    expect(json.reviewsTriggered).toBe(1);
    // gated on the acting sender, with the author's association dropped so the
    // authoritative permission endpoint decides for the maintainer pushing.
    expect(canTriggerReviewCalls[0]?.githubLogin).toBe("maintainer");
    expect(canTriggerReviewCalls[0]?.authorAssociation).toBeNull();
  });

  test("opened PR by its author still passes the author's association to the gate", async () => {
    const payload = openedPullRequestPayload(false);
    payload.sender = { login: "thirdbase1", type: "User" };
    payload.pull_request.author_association = "COLLABORATOR";
    payload.pull_request.user = { login: "thirdbase1" };
    await postPullRequestEvent(payload);

    expect(canTriggerReviewCalls[0]?.githubLogin).toBe("thirdbase1");
    expect(canTriggerReviewCalls[0]?.authorAssociation).toBe("COLLABORATOR");
  });

  test("unpermitted PR sender is rejected by the permission gate", async () => {
    reviewPermitted = false;
    canTriggerReviewCalls.length = 0;
    const res = await postPullRequestEvent(openedPullRequestPayload(false));
    const json = (await res.json()) as {
      reviewsTriggered: number;
      reason?: string;
    };

    expect(res.status).toBe(200);
    expect(json.reviewsTriggered).toBe(0);
    expect(json.reason).toBe("sender-not-permitted");
    expect(canTriggerReviewCalls).toHaveLength(1);
    expect(triggerPrReviewRunCalls).toHaveLength(0);
  });

  test("draft PRs are skipped before the permission check", async () => {
    const res = await postPullRequestEvent(openedPullRequestPayload(true));
    const json = (await res.json()) as { reviewsTriggered: number };

    expect(res.status).toBe(200);
    expect(json.reviewsTriggered).toBe(0);
    expect(canTriggerReviewCalls).toHaveLength(0);
    expect(triggerPrReviewRunCalls).toHaveLength(0);
  });

  test("uses repo collaborators when the installation has no DB row (install owned by a non-Entry account)", async () => {
    installationsByInstallationId = [];
    collaboratorUserIds = ["collab-user", "other-user"];
    const res = await postPullRequestEvent(openedPullRequestPayload(false));
    const json = (await res.json()) as { reviewsTriggered: number };

    expect(res.status).toBe(200);
    expect(resolveCollaboratorCalls).toHaveLength(1);
    expect(json.reviewsTriggered).toBe(2);
    const owners = triggerPrReviewRunCalls.map(
      (c) => (c as { userId?: string }).userId,
    );
    expect(owners).toEqual(["collab-user", "other-user"]);
  });

  test("one uncertain configured candidate cannot suppress a later eligible owner", async () => {
    repoReviewConfigs = [
      { userId: "first-owner", triggerOnMention: true, enabled: true },
      { userId: "second-owner", triggerOnMention: true, enabled: true },
    ];
    automaticCandidateResults.set(
      "first-owner",
      new Error("private failure detail"),
    );
    const res = await postPullRequestEvent(openedPullRequestPayload(false));
    const body = await res.text();
    expect(res.status).toBe(503);
    expect(JSON.parse(body)).toMatchObject({
      ok: false,
      reviewsTriggered: 1,
      reviewOutcomes: { triggered: 1, unknownErrors: 1 },
    });
    expect(triggerPrReviewRunCalls).toHaveLength(2);
    expect(body).not.toContain("first-owner");
    expect(body).not.toContain("private failure");
  });

  test("zero-config independent owner failures are isolated too", async () => {
    installationsByInstallationId = [
      { userId: "first-owner" },
      { userId: "second-owner" },
    ];
    automaticCandidateResults.set(
      "first-owner",
      new Error("private failure detail"),
    );
    const res = await postPullRequestEvent(openedPullRequestPayload(false));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      ok: false,
      reviewsTriggered: 1,
      reviewOutcomes: { triggered: 1, unknownErrors: 1 },
    });
    expect(triggerPrReviewRunCalls).toHaveLength(2);
  });

  test("enabled config reports plan and billing holds without exposing reason or payer", async () => {
    repoReviewConfigs = [
      { userId: "plan-owner", triggerOnMention: true, enabled: true },
      { userId: "billing-owner", triggerOnMention: true, enabled: true },
      { userId: "held-owner", triggerOnMention: true, enabled: true },
    ];
    automaticCandidateResults.set("plan-owner", {
      triggered: false,
      code: "PLAN_UPGRADE_REQUIRED",
      reason: "private plan detail",
    });
    automaticCandidateResults.set("billing-owner", {
      triggered: false,
      code: "BILLING_UNAVAILABLE",
      reason: "private billing detail",
    });
    automaticCandidateResults.set("held-owner", {
      triggered: false,
      reason: "private unknown detail",
    });
    const res = await postPullRequestEvent(openedPullRequestPayload(false));
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({
      ok: true,
      reviewsTriggered: 0,
      reviewOutcomes: {
        planUpgradeRequired: 1,
        billingUnavailable: 1,
        notTriggered: 1,
      },
    });
    expect(triggerPrReviewRunCalls).toHaveLength(3);
    expect(body).not.toContain("private");
    expect(body).not.toContain("plan-owner");
    expect(canTriggerReviewCalls).toHaveLength(1);
  });

  test("unpermitted sender still dispatches no configured owner", async () => {
    repoReviewConfigs = [
      { userId: "owner", triggerOnMention: true, enabled: true },
    ];
    reviewPermitted = false;
    const res = await postPullRequestEvent(openedPullRequestPayload(false));
    expect(await res.json()).toMatchObject({
      reviewsTriggered: 0,
      reason: "sender-not-permitted",
    });
    expect(triggerPrReviewRunCalls).toHaveLength(0);
  });

  test("ignores PR events opened by a bot", async () => {
    const payload = openedPullRequestPayload(false);
    payload.sender = { login: "entry-agents[bot]", type: "Bot" };
    const res = await postPullRequestEvent(payload);
    const json = (await res.json()) as { reviewsTriggered: number };

    expect(res.status).toBe(200);
    expect(json.reviewsTriggered).toBe(0);
    expect(triggerPrReviewRunCalls).toHaveLength(0);
  });
});

async function postPullRequestReviewCommentEvent(
  body: unknown,
): Promise<Response> {
  const { POST } = await routeModulePromise;
  const payloadText = JSON.stringify(body);
  const req = new Request("https://example.com/api/github/webhook", {
    method: "POST",
    headers: {
      "x-github-event": "pull_request_review_comment",
      "x-hub-signature-256": signPayload(payloadText),
      "content-type": "application/json",
    },
    body: payloadText,
  });
  return POST(req);
}

describe("POST /api/github/webhook (pull_request_review_comment @mentions)", () => {
  beforeEach(() => {
    process.env.GITHUB_WEBHOOK_SECRET = WEBHOOK_SECRET;
    delete process.env.NEXT_PUBLIC_GITHUB_APP_SLUG;
    reviewPermitted = true;
    repoReviewConfigs = [{ userId: "user-1", triggerOnMention: true }];
    canTriggerReviewCalls.length = 0;
    triggerPrReviewRunCalls.length = 0;
  });

  test("returns no-repo-mention-config when no configs and no installation id", async () => {
    repoReviewConfigs = [];
    const res = await postPullRequestReviewCommentEvent({
      action: "created",
      repository: {
        name: "entry-agents",
        owner: { login: "entryagents" },
      },
      pull_request: {
        number: 42,
        title: "Test PR",
        html_url: "https://github.com/entryagents/entry-agents/pull/42",
        head: { sha: "abc1234", ref: "feature" },
        base: { ref: "main" },
      },
      comment: {
        id: 101,
        body: "@entry-agents review this line",
        html_url:
          "https://github.com/entryagents/entry-agents/pull/42#discussion_r101",
        path: "apps/web/foo.ts",
        line: 10,
        author_association: "COLLABORATOR",
        user: { login: "thirdbase1", type: "User" },
      },
      sender: { login: "thirdbase1", type: "User" },
    });
    const json = (await res.json()) as { triggered?: number; reason?: string };

    expect(res.status).toBe(200);
    expect(json.triggered).toBe(0);
    expect(json.reason).toBe("no-repo-mention-config");
    expect(canTriggerReviewCalls).toHaveLength(0);
    expect(triggerPrReviewRunCalls).toHaveLength(0);
  });

  test("returns mentions-disabled when configs exist with triggerOnMention=false", async () => {
    repoReviewConfigs = [{ userId: "user-1", triggerOnMention: false }];
    const res = await postPullRequestReviewCommentEvent({
      action: "created",
      installation: { id: 9901 },
      repository: {
        name: "entry-agents",
        owner: { login: "entryagents" },
      },
      pull_request: {
        number: 42,
        title: "Test PR",
        html_url: "https://github.com/entryagents/entry-agents/pull/42",
        head: { sha: "abc1234", ref: "feature" },
        base: { ref: "main" },
      },
      comment: {
        id: 102,
        body: "@entry-agents review this line",
        html_url:
          "https://github.com/entryagents/entry-agents/pull/42#discussion_r102",
        author_association: "COLLABORATOR",
        user: { login: "thirdbase1", type: "User" },
      },
      sender: { login: "thirdbase1", type: "User" },
    });
    const json = (await res.json()) as { triggered?: number; reason?: string };

    expect(res.status).toBe(200);
    expect(json.triggered).toBe(0);
    expect(json.reason).toBe("mentions-disabled");
    expect(canTriggerReviewCalls).toHaveLength(0);
    expect(triggerPrReviewRunCalls).toHaveLength(0);
  });
});

test.each(["disabled", "enabled", "mixed"] as const)(
  "case-ambiguous %s policy holds all three paid webhook paths before dispatch",
  async (variant) => {
    process.env.GITHUB_WEBHOOK_SECRET = WEBHOOK_SECRET;
    dispatchCaseVariant = variant;
    reviewPermitted = true;
    triggerPrReviewRunCalls.length = 0;
    canTriggerReviewCalls.length = 0;
    try {
      const issue = {
        ...issueCommentPayload("@entry-agents review"),
        installation: { id: 9901 },
      };
      const pr = openedPullRequestPayload(false);
      const comment = {
        action: "created",
        installation: { id: 9901 },
        repository: { name: "entry-agents", owner: { login: "entryagents" } },
        pull_request: { number: 42 },
        comment: {
          body: "@entry-agents review",
          author_association: "COLLABORATOR",
        },
        sender: { login: "thirdbase1", type: "User" },
      };
      for (const res of [
        await postIssueCommentEvent(issue),
        await postPullRequestEvent(pr),
        await postPullRequestReviewCommentEvent(comment),
      ]) {
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          reason: "review-config-case-ambiguous",
        });
      }
      expect(triggerPrReviewRunCalls).toHaveLength(0);
      expect(canTriggerReviewCalls).toHaveLength(0);
    } finally {
      dispatchCaseVariant = null;
    }
  },
);

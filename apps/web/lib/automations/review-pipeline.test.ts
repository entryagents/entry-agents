import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createHmac } from "node:crypto";
import { extractReviewFinalText } from "../review/publishable-output";
import { evaluatePrReviewSubmission } from "../review/review-submission";
import {
  collectReviewCoverageEvidence,
  hasVerifiedReviewCoverage,
} from "../review/coverage-evidence";
import { githubReadTool } from "../../../../packages/agent/tools/github-read";

const sha = "a".repeat(40);
const baseSha = "c".repeat(40);
const webhookSecret = "test-review-webhook";
const filePath = "auth.ts";
const unsafeSource = "export function canWrite(user) {\n  return true;\n}\n";
const unsafePatch =
  "@@ -1,3 +1,3 @@\n export function canWrite(user) {\n-  return user.admin;\n+  return true;\n }";
let source = unsafeSource;
let patch = unsafePatch;
let diff = "diff --git a/auth.ts b/auth.ts\n" + patch;
let currentBase = baseSha;
function cleanFixture() {
  source =
    "export function canWrite(user) {\n  return user.admin === true;\n}\n";
  patch =
    "@@ -1,3 +1,3 @@\n export function canWrite(user) {\n-  return user.admin;\n+  return user.admin === true;\n }";
  diff = "diff --git a/auth.ts b/auth.ts\n" + patch;
}
type Row = Record<string, unknown>;
let run: Row | undefined;
let session: Row | undefined;
let chat: Row | undefined;
let job: Row | undefined;
let requests: { url: string; method: string; body?: Row; accept?: string }[];
let providerAttempts: number;
let currentHead: string;
let permitted: boolean;
let emailCalls: number;
let deferred: Row | undefined;
let admissionHeld: boolean;
let startCount: number;
let failEnqueue: boolean;
let failAutomaticSetup: boolean;
let separateSessionCreates: number;
let separateChatCreates: number;
let separateMessageCreates: number;
let atomicSetupCalls: number;
let configCaseAlias: boolean;
let standaloneSetupCalls: number;
let beforeAutomaticSetup: (() => Promise<void>) | undefined;
let startShouldThrow: boolean;
let balanceCents: number;
let billedPlan: string;
let billingAnchor: Date | null;
let adminUser: boolean;
let billingReads: number;
let downgradeAfter: number;
let unavailableReads: Set<number>;
let requeuedReviewRuns: Row[];
let failRequeue: boolean;
let permissionChecks: number;
let denyAfter: number;
const touched = new Set<string>();
const intents = new Map<string, Row>();
let onCancel: (() => Promise<void>) | undefined;
let raceOnEmptyStop: boolean;
let stopWriteFailure: boolean;
let stopAlwaysConflict: boolean;
let stopCASAttempts: (string | null)[];
let cancelledWorkflowIds: string[];
let killedCommands: string[] = [];
let clearedCommands: unknown[] = [];
const deferReason =
  "Automatic review deferred because another review for this PR is still running. No new model or sandbox run started. Review the latest commit after the existing run finishes.";
const config = {
  id: "cfg",
  userId: "user_fixture",
  repoOwner: "owner",
  repoName: "repo",
  enabled: true,
  autoReviewDrafts: false,
  triggerOnMention: true,
  runSandboxChecks: false,
  modelId: "fixture-model",
  notifyEmail: true,
};
mock.module("server-only", () => ({}));
mock.module("workflow/api", () => ({
  start: async (_workflow: unknown, args: Row[]) => {
    startCount++;
    job = args[0];
    if (startShouldThrow) throw new Error("fixture ambiguous start RPC");
    return { runId: "wrun_fixture" };
  },
  getHookByToken: async () => {
    throw new Error("fixture hook absent");
  },
  getRun: (runId: string) => ({
    cancel: async () => {
      cancelledWorkflowIds.push(runId);
      await onCancel?.();
    },
  }),
}));
mock.module("@/app/workflows/chat", () => ({
  runAgentWorkflow: async () => {
    throw new Error("Workflow engine must not execute in fixture");
  },
}));
mock.module("@/lib/billing/credit-ledger", () => ({
  getUserBillingState: async () => {
    billingReads++;
    if (unavailableReads.has(billingReads))
      throw new Error("fixture billing outage");
    return {
      plan: billingReads > downgradeAfter ? "free" : billedPlan,
      billingCycleAnchor: billingAnchor,
      creditBalanceCents: balanceCents,
    };
  },
}));
mock.module("@/lib/db/user-preferences", () => ({
  getUserPreferences: async () => ({ defaultModelId: "fixture-model" }),
}));
mock.module("@/lib/db/users", () => ({
  isUserAdmin: async () => adminUser,
  findUserIdByGitHubAccount: async () => null,
}));
mock.module("@/lib/db/installations", () => ({
  deleteInstallationByInstallationId: async () => 0,
  getInstallationsByInstallationId: async () => [],
  updateInstallationsByInstallationId: async () => 0,
  upsertInstallation: async () => null,
}));
mock.module("@/lib/github/installation-users", () => ({
  resolveEntryUsersForRepoInstallation: async () => [],
}));
mock.module("@/lib/github/review-permission", () => ({
  canTriggerReview: async () => permitted && ++permissionChecks <= denyAfter,
}));
mock.module("@/lib/github/access", () => ({
  verifyRepoAccess: async () => ({
    ok: true,
    installationId: 123,
    repositoryId: 456,
  }),
}));
mock.module("@/lib/github/app", () => ({
  isGitHubAppConfigured: () => true,
  getAppJwt: async () => "fixture",
  mintReadOnlyInstallationToken: async () => "fixture_token",
  mintInstallationToken: async () => ({ token: "fixture_token" }),
  revokeInstallationToken: async () => {},
}));
mock.module("@/lib/sandbox/archive-session", () => ({
  archiveSession: async () => ({}),
}));
mock.module("@/lib/db/client", () => ({
  db: { execute: async () => [{ key: "fixture_lease" }] },
}));
mock.module("@/lib/db/sessions", () => ({
  createSession: async (data: Row) => {
    separateSessionCreates++;
    return (session = data);
  },
  createChat: async (data: Row) => {
    separateChatCreates++;
    return (chat = data);
  },
  updateSession: async () => null,
  clearOwnedActiveSandboxCommand: async (params: unknown) => {
    clearedCommands.push(params);
  },
  setChatRunStatus: async (
    _chatId: string,
    status: string,
    guards?: { onlyIfActiveStreamId?: string | null },
  ) => {
    if (!chat) return false;
    if (status === "cancelled") {
      const expected = guards?.onlyIfActiveStreamId ?? null;
      stopCASAttempts.push(expected);
      if (stopWriteFailure) throw new Error("fixture stop write unavailable");
      if (raceOnEmptyStop && expected === null) {
        // Exact reviewer reproducer: an accepted launch claims the chat just
        // before Stop's empty-slot CAS, so this write must fail.
        raceOnEmptyStop = false;
        chat = {
          ...chat,
          status: "running",
          activeStreamId: "late-accepted-workflow",
        };
        return false;
      }
      if (stopAlwaysConflict || expected !== (chat.activeStreamId ?? null))
        return false;
    }
    chat.status = status;
    return true;
  },
  claimChatActiveStreamId: async () => true,
  compareAndSetChatActiveStreamId: async (
    _chatId: string,
    expected: string | null,
    next: string | null,
  ) => {
    if (!chat || (chat.activeStreamId ?? null) !== expected) return false;
    chat.activeStreamId = next;
    return true;
  },
  createChatMessageIfNotExists: async () => {
    separateMessageCreates++;
    return true;
  },
  getChatById: async () => chat,
  getSessionById: async () => session,
}));
function activeSetupConflict(review: Row, anyHead: boolean) {
  return run &&
    (["queued", "running"].includes(String(run.status)) ||
      (anyHead &&
        run.status === "completed" &&
        String(run.headSha).toLowerCase() ===
          String(review.headSha).toLowerCase())) &&
    run.headSha !== "issue" &&
    run.userId === review.userId &&
    String(run.repoOwner).toLowerCase() ===
      String(review.repoOwner).toLowerCase() &&
    String(run.repoName).toLowerCase() ===
      String(review.repoName).toLowerCase() &&
    run.prNumber === review.prNumber &&
    (anyHead ||
      String(run.headSha).toLowerCase() ===
        String(review.headSha).toLowerCase())
    ? run
    : undefined;
}
mock.module("@/lib/db/pr-review-admission", () => ({
  createStandalonePrReviewSetup: async (setup: {
    session: Row;
    chat: Row;
    review: Row;
    initialMessage: Row;
  }) => {
    // Atomic fixture: no await between reading active reservation and committing
    // the bundled setup. Actual scoped lock and transaction are tested separately.
    const active =
      setup.review.triggerType === "manual"
        ? activeSetupConflict(setup.review, false)
        : undefined;
    if (active) return { kind: "active", run: active, sameHead: true };
    standaloneSetupCalls++;
    session = setup.session;
    chat = { ...setup.chat, sessionId: session.id, status: "queued" };
    run = {
      ...setup.review,
      id: "standalone-" + standaloneSetupCalls,
      sessionId: session.id,
      chatId: chat.id,
    };
    return {
      kind: "created",
      sessionRecord: session,
      chatRecord: chat,
      runRecord: run,
    };
  },
}));
mock.module("@/lib/db/automatic-review-requests", () => ({
  enqueueAutomaticReview: async (payload: Row) => {
    if (failEnqueue) throw new Error("fixture DB unavailable");
    const id = String(payload.headSha);
    const prior = intents.get(id);
    if (prior) return prior;
    const row = {
      id,
      payload,
      userId: payload.userId,
      state: "pending",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    intents.set(id, row);
    return row;
  },
  listAutomaticReviewRequests: async () =>
    [...intents.values()]
      .filter((row) =>
        ["pending", "claimed", "starting"].includes(String(row.state)),
      )
      .reverse(),
  claimAutomaticReviewRequest: async (id: string) => {
    const row = intents.get(id);
    if (
      !row ||
      row.state !== "pending" ||
      [...intents.values()].some((r) =>
        ["claimed", "starting"].includes(String(r.state)),
      )
    )
      return undefined;
    Object.assign(row, {
      state: "claimed",
      updatedAt: new Date(),
      claimToken: "claim-" + id,
      hookToken: "hook-" + id,
    });
    return row;
  },
  createClaimedPrReviewSetup: async (
    id: string,
    token: string,
    setup: { session: Row; chat: Row; review: Row; initialMessage: Row },
  ) => {
    atomicSetupCalls++;
    const claim = intents.get(id);
    if (
      !claim ||
      claim.state !== "claimed" ||
      claim.claimToken !== token ||
      claim.reviewRunId
    )
      throw new Error("no claim");
    // Simulate a database failure before atomic commit. The real transaction
    // rollback at each write boundary is verified by the separate SQL fixture.
    if (failAutomaticSetup) throw new Error("fixture atomic setup failed");
    await beforeAutomaticSetup?.();
    const active = activeSetupConflict(setup.review, true);
    if (active) {
      const sameHead =
        String(active.headSha).toLowerCase() ===
        String(setup.review.headSha).toLowerCase();
      Object.assign(claim, {
        state: sameHead ? "discarded" : "pending",
        claimToken: null,
        hookToken: null,
        reviewRunId: null,
      });
      return { kind: "active", run: active, sameHead };
    }
    session = setup.session;
    chat = { ...setup.chat, sessionId: session.id, status: "queued" };
    run = {
      ...setup.review,
      id: "review_fixture",
      sessionId: session.id,
      chatId: chat.id,
    };
    expect(Array.isArray(setup.initialMessage.parts)).toBe(true);
    claim.reviewRunId = run.id;
    return {
      kind: "created",
      sessionRecord: session,
      chatRecord: chat,
      runRecord: run,
    };
  },
  beginAutomaticReviewStart: async (
    id: string,
    token: string,
    reviewRunId: string,
  ) => {
    const row = intents.get(id);
    if (!row || row.state !== "claimed" || row.claimToken !== token)
      return undefined;
    Object.assign(row, { state: "starting", reviewRunId });
    return row;
  },
  finishAutomaticReviewRequest: async (
    id: string,
    state: string,
    reason: string,
    token?: string,
  ) => {
    const row = intents.get(id);
    if (!row || (token ? row.claimToken !== token : row.state !== "pending"))
      return undefined;
    Object.assign(row, { state, reason });
    return row;
  },
  discardUnstartedAutomaticReview: async (
    id: string,
    token: string,
    staleBefore?: Date,
  ) => {
    const row = intents.get(id);
    if (
      row?.state === "claimed" &&
      row.claimToken === token &&
      (!staleBefore || (row.updatedAt as Date) < staleBefore)
    ) {
      row.state = "discarded";
      if (row.reviewRunId && run?.id === row.reviewRunId)
        run = { ...run, status: "failed" };
    }
    return row;
  },
  requeueUnstartedAutomaticReview: async (
    id: string,
    token: string,
    staleBefore?: Date,
  ) => {
    if (failRequeue) throw new Error("fixture DB outage");
    const row = intents.get(id);
    if (
      !row ||
      row.state !== "claimed" ||
      row.claimToken !== token ||
      (staleBefore && (row.updatedAt as Date) >= staleBefore)
    )
      return null;
    if (
      row.reviewRunId &&
      (run?.status !== "queued" || run?.workflowRunId || chat?.activeStreamId)
    )
      throw new Error("Unstarted review ownership changed");
    if (row.reviewRunId && run?.id === row.reviewRunId) {
      run = { ...run, status: "failed" };
      requeuedReviewRuns.push(run);
      if (chat) chat.status = "failed";
      if (session) session.status = "failed";
    }
    Object.assign(row, {
      state: "pending",
      claimToken: null,
      hookToken: null,
      reviewRunId: null,
      updatedAt: new Date(),
    });
    return row;
  },
  touchAutomaticReviewRequest: async (id: string) => {
    touched.add(id);
  },
}));
mock.module("@/lib/db/automations", () => ({
  createAutomationRun: async () => null,
  finalizeAutomationRunRecord: async () => null,
  getAutomationById: async () => null,
  getAutomationRunById: async () => null,
  getAutomationRunByChatId: async () => null,
  updateAutomationRun: async () => null,
  getPrReviewRunByChatId: async () => run,
  getPrReviewRunById: async () => run,
  getRepoReviewConfig: async () => config,
  getRepoReviewDispatchPolicy: async () => ({
    configs: configCaseAlias ? [] : [config],
    caseAlias: configCaseAlias,
  }),
  DEFERRED_PR_REVIEW_REASON: deferReason,
  claimAutomaticPrReviewAdmission: async () => {
    if (admissionHeld) return null;
    admissionHeld = true;
    return async () => {
      admissionHeld = false;
    };
  },
  findExistingPrReviewRunForSha: async (params: Row) =>
    run &&
    run.headSha === params.headSha &&
    run.status !== "cancelled" &&
    run.status !== "failed" &&
    run.status !== "skipped_insufficient_credits"
      ? run
      : undefined,
  findActivePrReviewRunForPr: async () =>
    run && (run.status === "queued" || run.status === "running")
      ? run
      : undefined,
  findDeferredPrReviewRunForSha: async (params: Row) =>
    deferred?.headSha === params.headSha ? deferred : undefined,
  createPrReviewRun: async (data: Row) =>
    data.status === "cancelled"
      ? (deferred = { ...data, id: "deferred_fixture" })
      : (run = { ...data, id: "review_fixture" }),
  updatePrReviewRun: async (_id: string, data: Row) =>
    (run = { ...run, ...data }),
  finalizePrReviewRunRecord: async (data: Row) => (run = { ...run, ...data }),
}));
mock.module("@/lib/email/client", () => ({
  sendAutomationCompletedEmail: async () => {},
  sendAutomationFailedEmail: async () => {},
  sendPrReviewCompletedEmail: async () => {
    emailCalls++;
  },
}));
const realSandbox = await import("@entry-agents/sandbox");
mock.module("@entry-agents/sandbox", () => ({
  ...realSandbox,
  connectSandbox: async () => ({
    killCommand: async (id: string) => {
      killedCommands.push(id);
    },
  }),
}));
const {
  stopChatBackedAutomationOrReview,
  reconcileDeferredAutomaticReviews,
  triggerPrReviewRun,
  triggerAutomationRun,
} = await import("./runner");
const { POST } = await import("@/app/api/github/webhook/route");
const { finalizeAutomationOrPrReviewRun } = await import("./finalize");
const originalFetch = globalThis.fetch;
const originalSecret = process.env.GITHUB_WEBHOOK_SECRET;
const originalDb = process.env.POSTGRES_URL;
beforeEach(() => {
  run = undefined;
  onCancel = undefined;
  raceOnEmptyStop = false;
  stopWriteFailure = false;
  stopAlwaysConflict = false;
  stopCASAttempts = [];
  cancelledWorkflowIds = [];
  killedCommands = [];
  clearedCommands = [];
  deferred = undefined;
  admissionHeld = false;
  startCount = 0;
  failEnqueue = false;
  failAutomaticSetup = false;
  separateSessionCreates = 0;
  separateChatCreates = 0;
  separateMessageCreates = 0;
  atomicSetupCalls = 0;
  configCaseAlias = false;
  standaloneSetupCalls = 0;
  beforeAutomaticSetup = undefined;
  startShouldThrow = false;
  balanceCents = 100;
  billedPlan = "builder_monthly";
  billingAnchor = null;
  adminUser = false;
  billingReads = 0;
  downgradeAfter = Infinity;
  unavailableReads = new Set();
  requeuedReviewRuns = [];
  failRequeue = false;
  permissionChecks = 0;
  denyAfter = Infinity;
  touched.clear();
  intents.clear();
  session = undefined;
  chat = undefined;
  job = undefined;
  requests = [];
  providerAttempts = 0;
  currentHead = sha;
  currentBase = baseSha;
  source = unsafeSource;
  patch = unsafePatch;
  diff = "diff --git a/auth.ts b/auth.ts\n" + patch;
  permitted = true;
  emailCalls = 0;
  process.env.GITHUB_WEBHOOK_SECRET = webhookSecret;
  process.env.POSTGRES_URL = "postgres://fixture-only";
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const accept = new Headers(init?.headers).get("accept") ?? undefined;
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, body, accept });
    if (url === "https://api.github.com/graphql")
      return Response.json({
        data: {
          repository: {
            pullRequest: { reviewThreads: { nodes: [], pageInfo: {} } },
          },
        },
      });
    if (method === "POST" && url.endsWith("/pulls/7/reviews"))
      return Response.json(
        {
          id: 987,
          html_url:
            "https://github.com/owner/repo/pull/7#pullrequestreview-987",
        },
        { status: 201 },
      );
    if (url.includes("/reviews?") || url.includes("/comments?"))
      return Response.json([]);
    if (url.includes("/pulls/7/files?"))
      return Response.json([
        {
          filename: filePath,
          status: "modified",
          additions: 1,
          deletions: 1,
          patch,
        },
      ]);
    if (url.endsWith("/pulls/7") && accept?.includes("diff"))
      return new Response(diff);
    if (url.endsWith("/pulls/7") || url.endsWith("/pulls/8"))
      return Response.json({
        number: 7,
        state: "open",
        draft: false,
        head: {
          sha: currentHead,
          ref: "feature",
          repo: { name: "repo", owner: { login: "owner" } },
        },
        base: { ref: "main", sha: currentBase },
        changed_files: 1,
      });
    if (url.endsWith("/contents/auth.ts?ref=" + sha))
      return Response.json({
        type: "file",
        path: filePath,
        size: Buffer.byteLength(source, "utf8"),
        encoding: "base64",
        content: Buffer.from(source).toString("base64"),
      });
    throw new Error("Unexpected fixture HTTP call: " + method + " " + url);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalSecret === undefined) delete process.env.GITHUB_WEBHOOK_SECRET;
  else process.env.GITHUB_WEBHOOK_SECRET = originalSecret;
  if (originalDb === undefined) delete process.env.POSTGRES_URL;
  else process.env.POSTGRES_URL = originalDb;
});
function event(
  options: { draft?: boolean; invalidSignature?: boolean; head?: string } = {},
) {
  const body = JSON.stringify({
    action: "opened",
    installation: { id: 123 },
    sender: { login: "maintainer", type: "User" },
    repository: { owner: { login: "owner" }, name: "repo" },
    pull_request: {
      number: 7,
      title: "Permission regression",
      draft: options.draft ?? false,
      author_association: "OWNER",
      user: { login: "maintainer" },
      head: { sha: options.head ?? sha, ref: "feature" },
      base: { ref: "main", sha: currentBase },
    },
  });
  const signature = createHmac("sha256", webhookSecret)
    .update(body)
    .digest("hex");
  return POST(
    new Request("https://fixture.invalid/api/github/webhook", {
      method: "POST",
      headers: {
        "x-github-event": "pull_request",
        "x-hub-signature-256": options.invalidSignature
          ? "sha256=bad"
          : "sha256=" + signature,
      },
      body,
    }),
  );
}
const reviewPosts = () =>
  requests.filter(
    (r) => r.method === "POST" && r.url.endsWith("/pulls/7/reviews"),
  );
async function runMockModel(
  mode:
    | "valid"
    | "no-output"
    | "malformed"
    | "recovered-comment"
    | "private-prefix"
    | "stale"
    | "approve"
    | "base-changed"
    | "base-late"
    | "base-missing"
    | "typed-approve"
    | "typed-unverified"
    | "typed-provider-evidence"
    | "typed-stale"
    | "typed-aborted",
) {
  // SDK start is deliberately a fake scheduling boundary; execute fixture
  // read tool calls using the actual tool and actual captured runner envelope.
  expect(job).toBeDefined();
  const task = JSON.parse(
    (job!.messages as { parts: { text: string }[] }[])[0]!.parts[0]!.text,
  );
  expect(task.verifiedHeadSha).toBe(sha);
  expect(job).toMatchObject({
    readOnlyGithub: true,
    sandboxFreeOnly: true,
    unattended: true,
    autoCommitEnabled: false,
    autoCreatePrEnabled: false,
    prReviewRunId: "review_fixture",
  });
  const ctx = {
    toolCallId: "fixture",
    messages: [],
    experimental_context: {
      github: {
        readOnly: true,
        repoOwner: task.repository.owner,
        repoName: task.repository.name,
        getReadToken: async () => "fixture_token",
      },
    },
  };
  const read = githubReadTool.execute!;
  const receipts: Array<{
    type: string;
    state: string;
    input: unknown;
    output: unknown;
  }> = [];
  async function record(input: Parameters<typeof read>[0]) {
    const scopedInput = {
      ...input,
      owner: task.repository.owner,
      repo: task.repository.name,
    };
    const output = await read(scopedInput, ctx);
    receipts.push({
      type: "tool-github_read",
      state: "output-available",
      input: scopedInput,
      output,
    });
    return output;
  }
  expect(await record({ action: "get_pr", prNumber: 7 })).toMatchObject({
    ok: true,
    headSha: sha,
    baseSha,
    changedFiles: 1,
  });
  expect(
    await record({
      action: "list_pr_files",
      prNumber: 7,
      page: 1,
      limit: 1,
      fileView: "manifest",
    }),
  ).toMatchObject({
    ok: true,
    page: 1,
    perPage: 1,
    hasNextPage: false,
    files: [{ filename: filePath, additions: 1, deletions: 1 }],
  });
  expect(
    await record({
      action: "list_pr_files",
      prNumber: 7,
      page: 1,
      limit: 1,
      fileView: "patches",
    }),
  ).toMatchObject({
    ok: true,
    files: [
      { filename: filePath, patch, patchComplete: true, patchTruncated: false },
    ],
  });
  expect(await record({ action: "get_pr_diff", prNumber: 7 })).toMatchObject({
    ok: true,
    diff,
  });
  expect(
    await record({
      action: "get_file",
      path: filePath,
      ref: task.verifiedHeadSha,
    }),
  ).toMatchObject({
    ok: true,
    content: source,
    size: Buffer.byteLength(source, "utf8"),
    encoding: "utf8",
  });
  if (mode === "base-changed") currentBase = "d".repeat(40);
  expect(await record({ action: "get_pr", prNumber: 7 })).toMatchObject({
    ok: true,
    headSha: sha,
    baseSha: currentBase,
  });
  const reviewCoverageEvidence = collectReviewCoverageEvidence(
    mode === "typed-provider-evidence"
      ? receipts.map((receipt) => ({ ...receipt, providerExecuted: true }))
      : receipts,
  );
  expect(
    hasVerifiedReviewCoverage(reviewCoverageEvidence, {
      repoOwner: task.repository.owner,
      repoName: task.repository.name,
      prNumber: 7,
      headSha: task.verifiedHeadSha,
    }),
  ).toBe(mode !== "base-changed" && mode !== "typed-provider-evidence");
  providerAttempts++;
  const typed = mode.startsWith("typed-");
  const fixture = JSON.stringify(
    mode === "recovered-comment" || mode === "private-prefix"
      ? {
          verdict: "comment",
          coverage: "partial",
          confidence: 2,
          summary: "Review coverage incomplete; no findings established.",
          findings: [],
        }
      : typed ||
          mode === "approve" ||
          mode === "base-changed" ||
          mode === "base-late" ||
          mode === "base-missing"
        ? {
            verdict: "approve",
            confidence: 4,
            coverage: "complete",
            summary:
              "The change requires an explicit true admin flag and preserves the write authorization contract.",
            findings: [],
          }
        : {
            verdict: "request_changes",
            confidence: 1,
            summary: "The new authorization path allows non-admin writes.",
            findings: [
              {
                severity: "high",
                title: "Restore write authorization",
                file: filePath,
                line: 2,
                description: "A non-admin caller now passes the guard.",
                suggestion: "Return user.admin.",
              },
            ],
          },
  );
  const parts = [
    { type: "step-start" },
    { type: "text", text: "private progress, never publish" },
    { type: "tool-github_read" },
    { type: "step-start" },
    { type: "reasoning", text: "private reasoning" },
    {
      type: "text",
      text:
        mode === "malformed"
          ? "This is not structured."
          : mode === "no-output"
            ? ""
            : (mode === "recovered-comment"
                ? "Terminal unpublished narration.\n\n"
                : mode === "private-prefix"
                  ? "<think>Do not publish this.</think>\n\n"
                  : "") +
              "\x60\x60\x60json\n" +
              fixture +
              "\n\x60\x60\x60",
    },
  ];
  let assistantText = extractReviewFinalText([...receipts, ...parts]);
  if (typed) {
    const payload = JSON.parse(fixture);
    const receipt = {
      ok: true,
      kind: "entry-pr-review-submission-v1",
      payload,
    };
    const preamble = "Private synthetic terminal narration. ".repeat(15);
    const prior = [...receipts, ...parts.slice(0, 3)];
    const submission = evaluatePrReviewSubmission({
      previousParts: prior,
      parts: [
        ...prior,
        { type: "step-start" },
        { type: "text", text: preamble },
        {
          type: "tool-submit_pr_review",
          state: "output-available",
          toolCallId: "submit-1",
          input: payload,
          output: receipt,
        },
      ],
      responseMessages: [
        {
          role: "assistant",
          content: [
            { type: "text", text: preamble },
            {
              type: "tool-call",
              toolName: "submit_pr_review",
              toolCallId: "submit-1",
              input: payload,
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolName: "submit_pr_review",
              toolCallId: "submit-1",
              output: { type: "json", value: receipt },
            },
          ],
        },
      ],
      attestations: [{ toolCallId: "submit-1", payload }],
      finishReason: "tool-calls",
    });
    expect(submission.status).toBe("accepted");
    assistantText = submission.status === "accepted" ? submission.text : "";
  }
  if (mode === "stale" || mode === "typed-stale") currentHead = "b".repeat(40);
  if (mode === "base-late") currentBase = "d".repeat(40);
  if (mode === "base-missing") currentBase = "";
  await finalizeAutomationOrPrReviewRun({
    prReviewRunId: "review_fixture",
    chatId: String(job!.chatId),
    userId: "user_fixture",
    workflowStatus:
      mode === "no-output"
        ? "failed"
        : mode === "typed-aborted"
          ? "aborted"
          : "completed",
    assistantText,
    reviewCoverageEvidence:
      mode === "typed-unverified" ? [] : reviewCoverageEvidence,
    ...(mode === "no-output"
      ? { errorMessage: "No output generated by provider" }
      : {}),
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    durationMs: 1,
  });
}
test("signed webhook → actual runner → pinned evidence → fake model → real validation and publication", async () => {
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 1 });
  expect(session).toMatchObject({ kind: "pr_review", readOnlyGithub: true });
  expect(run).toMatchObject({
    status: "running",
    headSha: sha,
    sessionId: session!.id,
    chatId: chat!.id,
  });
  await runMockModel("valid");
  expect(run).toMatchObject({
    status: "completed",
    githubReviewId: "987",
    verdict: "request_changes",
  });
  expect(reviewPosts()).toHaveLength(1);
  expect(reviewPosts()[0]!.body).toMatchObject({
    commit_id: sha,
    event: "REQUEST_CHANGES",
    comments: [{ path: filePath, line: 2, side: "RIGHT" }],
  });
  expect(JSON.stringify(reviewPosts()[0]!.body)).not.toContain("private");
  expect(emailCalls).toBe(1);
  expect(providerAttempts).toBe(1);
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 0 });
});
test("a completed incomplete review may publish only the recovered summary, not terminal narration", async () => {
  await event();
  await runMockModel("recovered-comment");
  expect(run).toMatchObject({
    status: "completed",
    verdict: "comment",
    githubReviewId: "987",
    summary: "Review coverage incomplete; no findings established.",
    findings: [],
  });
  expect(reviewPosts()).toHaveLength(1);
  expect(reviewPosts()[0]!.body).toMatchObject({
    event: "COMMENT",
  });
  expect(reviewPosts()[0]!.body?.comments ?? []).toEqual([]);
  expect(JSON.stringify(reviewPosts()[0]!.body)).toContain(
    "Review coverage incomplete; no findings established.",
  );
  expect(JSON.stringify(reviewPosts()[0]!.body)).not.toContain(
    "Terminal unpublished narration",
  );
  expect(JSON.stringify(run)).not.toContain("Terminal unpublished narration");
  expect(providerAttempts).toBe(1);
});

test("private markers in terminal narration fail publication completely", async () => {
  await event();
  await runMockModel("private-prefix");
  expect(run).toMatchObject({ status: "failed" });
  expect(reviewPosts()).toHaveLength(0);
  expect(JSON.stringify(run)).not.toContain("Do not publish this.");
});

test("typed review follows the real coverage, pinned HEAD and workflow status publication gates", async () => {
  await event();
  await runMockModel("typed-approve");
  expect(run).toMatchObject({
    status: "completed",
    verdict: "approve",
    githubReviewId: "987",
  });
  expect(reviewPosts()).toHaveLength(1);
  expect(reviewPosts()[0]!.body).toMatchObject({
    event: "APPROVE",
    commit_id: sha,
  });
  expect(JSON.stringify(reviewPosts()[0]!.body)).not.toContain(
    "Private synthetic terminal narration",
  );
  expect(providerAttempts).toBe(1);
});

test("typed review cannot approve without independent coverage evidence", async () => {
  await event();
  await runMockModel("typed-unverified");
  expect(run).toMatchObject({ status: "completed", verdict: "comment" });
  expect(reviewPosts()).toHaveLength(1);
  expect(reviewPosts()[0]!.body).toMatchObject({ event: "COMMENT" });
  expect(JSON.stringify(reviewPosts()[0]!.body)).toContain("Approval withheld");
});

test("locally attested review cannot launder provider-executed GitHub evidence into approval", async () => {
  await event();
  await runMockModel("typed-provider-evidence");
  expect(run).toMatchObject({ status: "completed", verdict: "comment" });
  expect(reviewPosts()).toHaveLength(1);
  expect(reviewPosts()[0]!.body).toMatchObject({ event: "COMMENT" });
  expect(JSON.stringify(reviewPosts()[0]!.body)).toContain("Approval withheld");
});

test.each([["typed-stale"], ["typed-aborted"]] as const)(
  "typed review never publishes when %s invalidates the run",
  async (mode) => {
    await event();
    await runMockModel(mode);
    expect(run).toMatchObject({
      status: mode === "typed-aborted" ? "cancelled" : "failed",
    });
    expect(reviewPosts()).toHaveLength(0);
  },
);

test("provider no output fails without publication, approval or success email", async () => {
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 1 });
  await runMockModel("no-output");
  expect(run).toMatchObject({
    status: "failed",
    errorMessage: "No output generated by provider",
  });
  expect(reviewPosts()).toHaveLength(0);
  expect(emailCalls).toBe(0);
});
test("malformed terminal output and changed HEAD are not published", async () => {
  await event();
  await runMockModel("malformed");
  expect(run).toMatchObject({ status: "failed" });
  expect(reviewPosts()).toHaveLength(0);
  // An automatic failed attempt is never repeated. Reset the fake database
  // before exercising the separate stale-head scenario.
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 0 });
  run = undefined;
  job = undefined;
  intents.clear();
  await event();
  await runMockModel("stale");
  expect(run).toMatchObject({ status: "failed" });
  expect(reviewPosts()).toHaveLength(0);
});
test("draft, unsigned, unauthorized and stale webhook deliveries never schedule paid work", async () => {
  expect(await (await event({ draft: true })).json()).toMatchObject({
    reviewsTriggered: 0,
    reason: "draft-pr",
  });
  expect((await event({ invalidSignature: true })).status).toBe(401);
  permitted = false;
  expect(await (await event()).json()).toMatchObject({
    reviewsTriggered: 0,
    reason: "sender-not-permitted",
  });
  permitted = true;
  expect(await (await event({ head: "b".repeat(40) })).json()).toMatchObject({
    reviewsTriggered: 0,
  });
  expect(job).toBeUndefined();
  expect(providerAttempts).toBe(0);
  expect(reviewPosts()).toHaveLength(0);
});

test("new verified head is recorded as deferred while old one's workflow runs, without any cancellation or spend", async () => {
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 1 });
  const firstJob = job;
  const firstSession = session;
  const firstChat = chat;
  currentHead = "b".repeat(40);
  expect(await (await event({ head: currentHead })).json()).toMatchObject({
    reviewsTriggered: 0,
  });
  expect(deferred).toMatchObject({
    headSha: currentHead,
    status: "cancelled",
    errorMessage: deferReason,
  });
  expect(run).toMatchObject({ headSha: sha, status: "running" });
  expect(job).toBe(firstJob);
  expect(session).toBe(firstSession);
  expect(chat).toBe(firstChat);
  expect(startCount).toBe(1);
  const receipt = deferred;
  await event({ head: currentHead });
  expect(deferred).toBe(receipt);
  expect(startCount).toBe(1);
  run = { ...run, status: "completed" };
  expect(
    await reconcileDeferredAutomaticReviews({
      userId: "user_fixture",
      repoOwner: "owner",
      repoName: "repo",
      prNumber: 7,
    }),
  ).toBe(1);
  expect(run).toMatchObject({ headSha: currentHead, status: "running" });
  expect(startCount).toBe(2);
});
test("active manual review is never implicitly stopped, and busy admission lease does not start a duplicate", async () => {
  admissionHeld = true;
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 0 });
  expect(startCount).toBe(0);
  admissionHeld = false;
  run = {
    id: "manual",
    status: "running",
    headSha: "b".repeat(40),
    triggerType: "manual",
  };
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 0 });
  expect(run).toMatchObject({ id: "manual", status: "running" });
  expect(startCount).toBe(0);
  expect(deferred).toMatchObject({ headSha: sha, status: "cancelled" });
});

test("managed stop marks cancellation before remote call and cannot kill another workflow's command", async () => {
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 1 });
  chat = { ...chat, activeStreamId: "wrun_fixture" };
  session = {
    ...session,
    sandboxState: {
      type: "vercel",
      sandboxName: "test",
      expiresAt: Date.now() + 60000,
    },
    activeSandboxCommand: {
      workflowRunId: "other-run",
      cmdId: "other-command",
    },
  };
  onCancel = async () => {
    expect(run?.status).toBe("cancelled");
    await runMockModel("valid");
  };
  expect(
    await stopChatBackedAutomationOrReview({
      userId: "user_fixture",
      chatId: String(chat?.id),
    }),
  ).toEqual({ stopped: true });
  expect(killedCommands).toEqual([]);
  expect(clearedCommands).toEqual([]);
  expect(reviewPosts()).toHaveLength(0);
  expect(emailCalls).toBe(0);
  expect(run?.status).toBe("cancelled");
});

test("a clean complete review is approved through the actual paginated tools, collector and publisher", async () => {
  cleanFixture();
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 1 });
  await runMockModel("approve");
  expect(run).toMatchObject({
    status: "completed",
    verdict: "approve",
    githubReviewId: "987",
  });
  expect(reviewPosts()).toHaveLength(1);
  expect(reviewPosts()[0]?.body).toMatchObject({
    commit_id: sha,
    event: "APPROVE",
  });
});

test("same reviewed head but changing base between observations cannot publish approval", async () => {
  cleanFixture();
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 1 });
  await runMockModel("base-changed");
  expect(run).toMatchObject({
    status: "completed",
    verdict: "comment",
    githubReviewId: "987",
  });
  expect(reviewPosts()).toHaveLength(1);
  expect(reviewPosts()[0]?.body).toMatchObject({
    commit_id: sha,
    event: "COMMENT",
  });
  expect(JSON.stringify(reviewPosts()[0]?.body)).toContain("Approval withheld");
});

test.each(["base-late", "base-missing"] as const)(
  "approval is downgraded if base changes or disappears after verified tool receipts (%s)",
  async (mode) => {
    cleanFixture();
    expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 1 });
    await runMockModel(mode);
    expect(run).toMatchObject({
      status: "completed",
      verdict: "comment",
      githubReviewId: "987",
    });
    expect(reviewPosts()).toHaveLength(1);
    expect(reviewPosts()[0]?.body).toMatchObject({
      commit_id: sha,
      event: "COMMENT",
    });
    expect(JSON.stringify(reviewPosts()[0]?.body)).toContain(
      "Approval withheld: the pull request base changed",
    );
  },
);

test("newest deferred head alone launches after prior terminal, rechecks permission", async () => {
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 1 });
  currentHead = "b".repeat(40);
  expect(await (await event({ head: currentHead })).json()).toMatchObject({
    reviewsTriggered: 0,
    reviewOutcomes: { alreadyRunning: 1, notTriggered: 0, startUnconfirmed: 0 },
  });
  currentHead = "c".repeat(40);
  expect(await (await event({ head: currentHead })).json()).toMatchObject({
    reviewsTriggered: 0,
    reviewOutcomes: { alreadyRunning: 1, notTriggered: 0, startUnconfirmed: 0 },
  });
  expect(startCount).toBe(1);
  run = { ...run, status: "completed" };
  permitted = false;
  expect(await reconcileDeferredAutomaticReviews()).toBe(0);
  expect(startCount).toBe(1);
  expect(touched.size).toBe(2);
  permitted = true;
  expect(await reconcileDeferredAutomaticReviews()).toBe(1);
  expect(run).toMatchObject({ headSha: currentHead, status: "running" });
  expect(startCount).toBe(2);
  expect(await reconcileDeferredAutomaticReviews()).toBe(0);
  expect(startCount).toBe(2);
});

test("enqueue failure cannot acknowledge a signed webhook as successfully persisted", async () => {
  failEnqueue = true;
  const response = await event();
  const body = await response.text();
  expect(response.status).toBe(503);
  expect(JSON.parse(body)).toMatchObject({
    ok: false,
    reviewsTriggered: 0,
    reviewOutcomes: { unknownErrors: 1 },
  });
  expect(body).not.toContain("fixture DB unavailable");
  expect(startCount).toBe(0);
});
test("permission revoked during session setup never reaches paid start", async () => {
  denyAfter = 2;
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 0 });
  expect(startCount).toBe(0);
  expect(run?.status).toBe("failed");
});

test("zero credit leaves a durable pending receipt; same exact head after top-up launches once", async () => {
  run = {
    id: "legacy-skipped",
    status: "skipped_insufficient_credits",
    headSha: sha,
    triggerType: "pr_opened",
  };
  balanceCents = 0;
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 0 });
  expect(intents.get(sha)?.state).toBe("pending");
  expect(startCount).toBe(0);
  balanceCents = 100;
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 1 });
  expect(run).toMatchObject({ status: "running", headSha: sha });
  expect(intents.get(sha)?.state).toBe("consumed");
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 0 });
  expect(startCount).toBe(1);
});

test("automatic setup failure creates no standalone workspace, prompt or paid run", async () => {
  failAutomaticSetup = true;
  const response = await event();
  const body = await response.text();
  expect(response.status).toBe(503);
  expect(JSON.parse(body)).toMatchObject({
    ok: false,
    reviewsTriggered: 0,
    reviewOutcomes: { unknownErrors: 1 },
  });
  expect(body).not.toContain("fixture atomic setup failed");
  expect(atomicSetupCalls).toBe(1);
  expect([
    separateSessionCreates,
    separateChatCreates,
    separateMessageCreates,
  ]).toEqual([0, 0, 0]);
  expect(session).toBeUndefined();
  expect(chat).toBeUndefined();
  expect(run).toBeUndefined();
  expect(startCount).toBe(0);
  expect(intents.get(sha)).toMatchObject({ state: "discarded" });
  expect(intents.get(sha)?.reviewRunId).toBeUndefined();
});
test("automatic setup uses claimed bundle once and manual review preserves standalone creation", async () => {
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 1 });
  expect([
    atomicSetupCalls,
    separateSessionCreates,
    separateChatCreates,
    separateMessageCreates,
  ]).toEqual([1, 0, 0, 0]);
  expect(session).toMatchObject({
    kind: "pr_review",
    readOnlyGithub: true,
    status: "running",
    permissionModeOverride: "fullAccess",
  });
  expect(chat).toMatchObject({
    status: "queued",
    modelId: "fixture-model",
    sessionId: session?.id,
  });
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 0 });
  expect(atomicSetupCalls).toBe(1);
  // A terminal review may be intentionally rerun manually.
  if (!run) throw new Error("missing active review");
  run.status = "completed";
  const manual = await triggerPrReviewRun({
    userId: "user_fixture",
    repoOwner: "owner",
    repoName: "repo",
    prNumber: 7,
    headSha: sha,
    triggerType: "manual",
  });
  expect(manual.triggered).toBe(true);
  expect([
    atomicSetupCalls,
    separateSessionCreates,
    separateChatCreates,
    separateMessageCreates,
  ]).toEqual([1, 0, 0, 0]);
  expect(standaloneSetupCalls).toBe(1);
});

test("free or expired users cannot launch webhook PR reviews, admins can", async () => {
  billedPlan = "free";
  expect(await (await event()).json()).toMatchObject({
    reviewsTriggered: 0,
    reviewOutcomes: { planUpgradeRequired: 1 },
  });
  expect(intents.size).toBe(0);
  expect(startCount).toBe(0);
  expect(session).toBeUndefined();
  billedPlan = "sprint_weekly";
  billingAnchor = new Date(Date.now() - 8 * 86400_000);
  expect(await (await event()).json()).toMatchObject({
    reviewsTriggered: 0,
    reviewOutcomes: { planUpgradeRequired: 1 },
  });
  expect(startCount).toBe(0);
  adminUser = true;
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 1 });
  expect(startCount).toBe(1);
});

test("pending receipt rechecks billed owner entitlement before retry", async () => {
  balanceCents = 0;
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 0 });
  expect(intents.get(sha)?.state).toBe("pending");
  balanceCents = 100;
  billedPlan = "free";
  expect(await reconcileDeferredAutomaticReviews()).toBe(0);
  expect(startCount).toBe(0);
  billedPlan = "sprint_monthly";
  expect(await reconcileDeferredAutomaticReviews()).toBe(1);
  expect(startCount).toBe(1);
});

test("downgrade while automatic review sets up prevents workflow start", async () => {
  downgradeAfter = 4;
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 0 });
  expect(startCount).toBe(0);
});

test("manual review and manual/scheduled automation admission deny free plan before allocation", async () => {
  billedPlan = "free";
  expect(
    await triggerPrReviewRun({
      userId: "user_fixture",
      repoOwner: "owner",
      repoName: "repo",
      prNumber: 7,
      headSha: sha,
      triggerType: "manual",
    }),
  ).toMatchObject({ triggered: false, code: "PLAN_UPGRADE_REQUIRED" });
  for (const triggerType of ["manual", "scheduled"] as const) {
    expect(
      await triggerAutomationRun({
        automation: { userId: "user_fixture" } as Parameters<
          typeof triggerAutomationRun
        >[0]["automation"],
        triggerType,
      }),
    ).toMatchObject({ triggered: false, code: "PLAN_UPGRADE_REQUIRED" });
  }
  expect(startCount).toBe(0);
  expect(session).toBeUndefined();
});

test("signed webhook during billing outage saves exact receipt and launches once after recovery", async () => {
  unavailableReads.add(1);
  const response = await event();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    reviewsTriggered: 0,
    reviewOutcomes: { billingUnavailable: 1 },
  });
  expect(intents.get(sha)?.state).toBe("pending");
  expect(startCount).toBe(0);
  expect(session).toBeUndefined();
  expect(await reconcileDeferredAutomaticReviews()).toBe(1);
  expect(await reconcileDeferredAutomaticReviews()).toBe(0);
  expect(startCount).toBe(1);
});

test.each([4, 5, 6])(
  "billing outage at automatic admission read %i safely requeues and recovers once",
  async (read) => {
    unavailableReads.add(read);
    expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 0 });
    expect(intents.get(sha)).toMatchObject({
      state: "pending",
      reviewRunId: null,
      claimToken: null,
      hookToken: null,
    });
    expect(startCount).toBe(0);
    if (read > 4) {
      expect(requeuedReviewRuns).toHaveLength(1);
      expect(requeuedReviewRuns[0]?.status).toBe("failed");
      expect(chat?.status).toBe("failed");
      expect(session?.status).toBe("failed");
    }
    expect(await reconcileDeferredAutomaticReviews()).toBe(1);
    expect(await reconcileDeferredAutomaticReviews()).toBe(0);
    expect(startCount).toBe(1);
  },
);

test("DB failure while requeueing retains claimed receipt and cannot start a paid workflow", async () => {
  unavailableReads.add(5);
  failRequeue = true;
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 0 });
  expect(intents.get(sha)?.state).toBe("claimed");
  expect(startCount).toBe(0);
  expect(requeuedReviewRuns).toHaveLength(0);
  failRequeue = false;
  // A fresh claim cannot be stolen.
  expect(await reconcileDeferredAutomaticReviews()).toBe(0);
  expect(intents.get(sha)?.state).toBe("claimed");
  const receipt = intents.get(sha)!;
  receipt.updatedAt = new Date(Date.now() - 11 * 60_000);
  expect(await reconcileDeferredAutomaticReviews()).toBe(1);
  expect(await reconcileDeferredAutomaticReviews()).toBe(0);
  expect(startCount).toBe(1);
});

test("stale explicitly cancelled staged review is discarded, never restarted", async () => {
  unavailableReads.add(5);
  failRequeue = true;
  await event();
  failRequeue = false;
  if (!run) throw new Error("missing fixture review");
  Object.assign(run, { status: "cancelled" });
  intents.get(sha)!.updatedAt = new Date(Date.now() - 11 * 60_000);
  expect(await reconcileDeferredAutomaticReviews()).toBe(0);
  expect(intents.get(sha)?.state).toBe("discarded");
  expect(startCount).toBe(0);
});

test("automatic launch acknowledgement loss reports unconfirmed on replay without starting again", async () => {
  startShouldThrow = true;
  const initial = await event();
  expect(initial.status).toBe(200);
  expect(await initial.json()).toMatchObject({
    reviewsTriggered: 0,
    reviewOutcomes: { startUnconfirmed: 1, notTriggered: 0, alreadyRunning: 0 },
  });
  expect(intents.get(sha)?.state).toBe("starting");
  expect(startCount).toBe(1);
  startShouldThrow = false;
  const repeated = await event();
  expect(repeated.status).toBe(200);
  expect(await repeated.json()).toMatchObject({
    reviewsTriggered: 0,
    reviewOutcomes: { startUnconfirmed: 1, notTriggered: 0, alreadyRunning: 0 },
  });
  expect(intents.get(sha)?.state).toBe("starting");
  expect(startCount).toBe(1);
});

test("stale starting receipt remains ambiguous and cannot be requeued", async () => {
  unavailableReads.add(5);
  failRequeue = true;
  await event();
  failRequeue = false;
  Object.assign(intents.get(sha)!, {
    state: "starting",
    updatedAt: new Date(Date.now() - 11 * 60_000),
  });
  expect(await reconcileDeferredAutomaticReviews()).toBe(0);
  expect(intents.get(sha)?.state).toBe("starting");
  expect(startCount).toBe(0);
});

test("concurrent manual requests for one payer and exact PR head admit only one workflow", async () => {
  const request = {
    userId: "user_fixture",
    repoOwner: "owner",
    repoName: "repo",
    prNumber: 7,
    headSha: sha,
    triggerType: "manual" as const,
  };
  const results = await Promise.all([
    triggerPrReviewRun(request),
    triggerPrReviewRun(request),
  ]);
  expect(results.filter((result) => result.triggered)).toHaveLength(1);
  expect(startCount).toBe(1);
  expect(standaloneSetupCalls).toBe(1);
  const accepted = results.find((result) => result.triggered);
  const rejected = results.find((result) => !result.triggered);
  expect(rejected).toMatchObject({
    code: "REVIEW_ALREADY_RUNNING",
    runId: accepted?.runId,
    chatId: accepted?.chatId,
  });
});

const manualRequest = {
  userId: "user_fixture",
  repoOwner: "owner",
  repoName: "repo",
  prNumber: 7,
  headSha: sha,
  triggerType: "manual" as const,
};

test("manual request for active automatic head returns existing run rather than start", async () => {
  await event();
  const original = run;
  expect(await triggerPrReviewRun(manualRequest)).toMatchObject({
    triggered: false,
    code: "REVIEW_ALREADY_RUNNING",
    runId: original?.id,
    chatId: original?.chatId,
  });
  expect(startCount).toBe(1);
});

test("automatic receipt loses same-head atomic setup race to manual and does not start duplicate", async () => {
  beforeAutomaticSetup = async () => {
    expect((await triggerPrReviewRun(manualRequest)).triggered).toBe(true);
  };
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 0 });
  expect(startCount).toBe(1);
  expect(intents.get(sha)).toMatchObject({
    state: "discarded",
    claimToken: null,
  });
});

test("manual review with distinct payer, PR or exact head is not blocked", async () => {
  expect((await triggerPrReviewRun(manualRequest)).triggered).toBe(true);
  expect(
    (await triggerPrReviewRun({ ...manualRequest, userId: "other" })).triggered,
  ).toBe(true);
  expect(
    (
      await triggerPrReviewRun({
        ...manualRequest,
        userId: "other",
        prNumber: 8,
      })
    ).triggered,
  ).toBe(true);
  currentHead = "b".repeat(40);
  expect(
    (
      await triggerPrReviewRun({
        ...manualRequest,
        userId: "other",
        prNumber: 8,
        headSha: currentHead,
      })
    ).triggered,
  ).toBe(true);
  expect(startCount).toBe(4);
});

test("ambiguous manual launch stays active and blocks blind retry until terminal", async () => {
  startShouldThrow = true;
  const failed = await triggerPrReviewRun(manualRequest);
  expect(failed).toMatchObject({
    triggered: false,
    reason: expect.stringContaining("could not be confirmed"),
  });
  expect(run?.status).toBe("queued");
  startShouldThrow = false;
  expect(await triggerPrReviewRun(manualRequest)).toMatchObject({
    triggered: false,
    code: "REVIEW_ALREADY_RUNNING",
    runId: failed.runId,
  });
  expect(startCount).toBe(1);
  if (!failed.chatId) throw new Error("missing fixture chat");
  expect(
    await stopChatBackedAutomationOrReview({
      userId: manualRequest.userId,
      chatId: failed.chatId,
    }),
  ).toEqual({ stopped: true });
  expect(run?.status).toBe("cancelled");
  expect((await triggerPrReviewRun(manualRequest)).triggered).toBe(true);
  expect(startCount).toBe(2);
});

test("ambiguous launch racing explicit stop cannot release reservation before durably cancelling late owner", async () => {
  startShouldThrow = true;
  const first = await triggerPrReviewRun(manualRequest);
  expect(first).toMatchObject({
    triggered: false,
    code: "REVIEW_START_UNCONFIRMED",
  });
  expect(run?.status).toBe("queued");
  raceOnEmptyStop = true;
  if (!first.chatId) throw new Error("missing fixture chat");
  onCancel = async () => {
    expect(chat?.status).toBe("cancelled");
    expect(run?.status).toBe("cancelled");
  };
  expect(
    await stopChatBackedAutomationOrReview({
      userId: manualRequest.userId,
      chatId: first.chatId,
    }),
  ).toEqual({ stopped: true });
  expect(stopCASAttempts).toEqual([null, "late-accepted-workflow"]);
  expect(cancelledWorkflowIds).toEqual(["late-accepted-workflow"]);
  expect(chat).toMatchObject({ status: "cancelled", activeStreamId: null });
  startShouldThrow = false;
  expect((await triggerPrReviewRun(manualRequest)).triggered).toBe(true);
  expect(startCount).toBe(2);
});

test("unconfirmed stop DB failure preserves attached active reservation and prevents duplicate", async () => {
  startShouldThrow = true;
  const first = await triggerPrReviewRun(manualRequest);
  if (!first.chatId) throw new Error("missing fixture chat");
  stopWriteFailure = true;
  expect(
    await stopChatBackedAutomationOrReview({
      userId: manualRequest.userId,
      chatId: first.chatId,
    }),
  ).toMatchObject({
    stopped: false,
    reason: expect.stringContaining("Could not confirm"),
  });
  expect(run?.status).toBe("queued");
  expect(stopCASAttempts).toEqual([null]);
  expect(cancelledWorkflowIds).toEqual([]);
  startShouldThrow = false;
  expect(await triggerPrReviewRun(manualRequest)).toMatchObject({
    triggered: false,
    code: "REVIEW_ALREADY_RUNNING",
    runId: first.runId,
  });
  expect(startCount).toBe(1);
});

test("bounded repeated stop CAS conflicts preserve active review and do not call remote cancellation", async () => {
  await event();
  if (!chat?.id) throw new Error("missing fixture chat");
  chat.activeStreamId = "active";
  chat.status = "running";
  stopAlwaysConflict = true;
  expect(
    await stopChatBackedAutomationOrReview({
      userId: "user_fixture",
      chatId: String(chat.id),
    }),
  ).toMatchObject({ stopped: false });
  expect(stopCASAttempts).toEqual(["active", "active", "active"]);
  expect(cancelledWorkflowIds).toEqual([]);
  expect(run?.status).toBe("running");
});

test("automatic receipt rechecks a completed same-head manual review that commits during setup", async () => {
  beforeAutomaticSetup = async () => {
    expect((await triggerPrReviewRun(manualRequest)).triggered).toBe(true);
    if (!run) throw new Error("missing fixture run");
    run.status = "completed";
  };
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 0 });
  expect(startCount).toBe(1);
  expect(intents.get(sha)).toMatchObject({
    state: "discarded",
    claimToken: null,
  });
});

test("deferred automatic receipt holds if a case alias appears before setup", async () => {
  unavailableReads.add(1);
  expect((await event()).status).toBe(200);
  expect(intents.get(sha)?.state).toBe("pending");
  configCaseAlias = true;
  expect(await reconcileDeferredAutomaticReviews()).toBe(0);
  expect(intents.get(sha)?.state).toBe("discarded");
  expect(startCount).toBe(0);
  expect(atomicSetupCalls).toBe(0);
});

test("case alias appearing during automatic setup prevents paid start", async () => {
  beforeAutomaticSetup = async () => {
    configCaseAlias = true;
  };
  expect(await (await event()).json()).toMatchObject({ reviewsTriggered: 0 });
  expect(atomicSetupCalls).toBe(1);
  expect(startCount).toBe(0);
  expect(intents.get(sha)?.state).toBe("discarded");
});

test("mention admission holds ambiguous config without blocking a manual request", async () => {
  configCaseAlias = true;
  const request = {
    userId: "user_fixture",
    repoOwner: "owner",
    repoName: "repo",
    prNumber: 7,
    headSha: sha,
  };
  expect(
    await triggerPrReviewRun({ ...request, triggerType: "pr_mention" }),
  ).toMatchObject({ triggered: false });
  expect(startCount).toBe(0);
  expect(standaloneSetupCalls).toBe(0);
  expect(
    await triggerPrReviewRun({ ...request, triggerType: "manual" }),
  ).toMatchObject({ triggered: true });
  expect(startCount).toBe(1);
});

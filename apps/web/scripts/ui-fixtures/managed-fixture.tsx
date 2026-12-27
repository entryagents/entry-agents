import { useState } from "react";
import { SWRConfig } from "swr";
import {
  AutomationsHubClient,
  type SerializedAutomation,
  type SerializedAutomationRun,
} from "@/components/automations/automations-hub-client";
import { GitHubPrReviewsPanel } from "@/components/github/github-pr-reviews-panel";
import type { ManagedFeatureAccess } from "@/lib/billing/managed-feature-access";
import type { ReviewHistoryRun } from "@/lib/github/review-history";
import type { RepoOverviewPullRequest } from "@/lib/github/repo-overview";

const date = "2026-01-12T09:30:00Z";
const longName =
  "Repository maintenance and production incident follow-up with a longer title";
const pr: RepoOverviewPullRequest = {
  number: 42,
  title:
    "Fix a long pull request title that must wrap cleanly in review history",
  state: "open",
  draft: false,
  htmlUrl: "https://example.invalid/pr/42",
  author: "fixture",
  authorAvatarUrl: null,
  headBranch: "feature/reliability",
  baseBranch: "main",
  headSha: "1234567890abcdef",
  labels: [],
  createdAt: date,
  updatedAt: date,
  mergedAt: null,
  closedAt: null,
  checkState: null,
};
const prs: RepoOverviewPullRequest[] = [
  pr,
  { ...pr, number: 44, title: "New eligible PR", headSha: "abcdef0123456789" },
  { ...pr, number: 45, title: "Closed PR", state: "closed" },
];
const schedule: SerializedAutomation = {
  id: "a1",
  userId: "fixture",
  name: longName,
  description: "Research key findings and report verified work.",
  prompt: "Review fixture data",
  scheduleType: "daily",
  scheduleConfig: { hour: 8, minute: 30 },
  timezone: "Africa/Lagos",
  executionMode: "sandbox_free",
  repoOwner: "organization-with-very-long-name",
  repoName: "repository-with-a-very-long-name",
  repoBranch: "main",
  modelId: null,
  reasoningEffort: null,
  maxSpendCentsPerRun: 100,
  notifyEmailOn: "always",
  status: "active",
  schedulerRunId: null,
  nextRunAt: date,
  lastRunAt: date,
  lastRunStatus: null,
  consecutiveFailures: 0,
  createdAt: date,
  updatedAt: date,
};
const run: SerializedAutomationRun = {
  id: "r1",
  automationId: "a1",
  userId: "fixture",
  sessionId: "fixture-session",
  chatId: "fixture-automation-chat",
  workflowRunId: null,
  triggerType: "scheduled",
  executionMode: "sandbox_free",
  status: "succeeded",
  summary: "The automation checked several items.",
  errorMessage: null,
  costUsd: "0.0034",
  inputTokens: 2500,
  outputTokens: 300,
  durationMs: 93000,
  startedAt: date,
  completedAt: date,
  createdAt: date,
};
const review: ReviewHistoryRun = {
  id: "review1",
  repoOwner: "example",
  repoName: "project",
  prNumber: 42,
  prTitle: pr.title,
  prUrl: pr.htmlUrl,
  headSha: pr.headSha,
  headBranch: pr.headBranch,
  baseBranch: "main",
  triggerType: "manual",
  status: "completed",
  chatId: "fixture-review-chat",
  sessionId: "fixture-session",
  chatTitle: "Review",
  chatStatus: "completed",
  sessionStatus: "archived",
  summary:
    "Review found an issue. The complete agent chat contains the evidence.",
  findings: [
    {
      severity: "high",
      title: "Incorrect handling of state transitions",
      file: "app/very/long/nested/path/example.ts",
      line: 242,
      description: "Fabricated example finding.",
      suggestion: "Use an explicit state check.",
    },
  ],
  errorMessage: null,
  fixTriggeredAt: null,
  verdict: "request_changes",
  githubCommentUrl: null,
  githubReviewId: "42",
  startedAt: date,
  completedAt: date,
  createdAt: date,
  costUsd: "0.0686",
  durationMs: 42000,
};
export function installManagedFixture(
  state: string,
  record: (kind: string, value: unknown) => void,
) {
  const access: ManagedFeatureAccess =
    state === "denied"
      ? {
          allowed: false,
          code: "PLAN_UPGRADE_REQUIRED",
          reason:
            "An active paid plan is required. Existing chats and history remain accessible.",
        }
      : { allowed: true };
  const empty = state === "empty" || state === "error";
  let schedules: SerializedAutomation[] = empty
    ? []
    : [
        schedule,
        { ...schedule, id: "a2", name: "Repository health", status: "paused" },
      ];
  let runs: SerializedAutomationRun[] = empty
    ? []
    : [
        run,
        {
          ...run,
          id: "r2",
          status: "running",
          automationId: "a2",
          chatId: "fixture-active-automation-chat",
          completedAt: null,
          durationMs: null,
        },
        {
          ...run,
          id: "r3",
          status: "skipped_insufficient_credits",
          chatId: null,
          summary: null,
          durationMs: 0,
        },
      ];
  let reviews: ReviewHistoryRun[] = empty
    ? []
    : [
        review,
        {
          ...review,
          id: "review2",
          status: "running",
          chatId: "fixture-active-review-chat",
          sessionStatus: "active",
          findings: null,
          summary: null,
          verdict: null,
          githubReviewId: null,
          completedAt: null,
          chatStatus: "running",
          costUsd: 0,
          durationMs: null,
        },
      ];
  let config = {
    id: "fixture",
    repoOwner: "example",
    repoName: "project",
    enabled: true,
    autoReviewDrafts: false,
    triggerOnMention: true,
    runSandboxChecks: false,
    modelId: null,
    customRules: null,
    ignorePatterns: [],
    notifyEmail: false,
  };
  let failed = state === "error";
  Object.assign(window, {
    fixtureFailRefresh: () => {
      failed = true;
    },
  });
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      location.origin,
    );
    if (url.origin !== location.origin)
      throw new Error("Unexpected fixture network origin");
    const method = init?.method ?? "GET";
    const path = url.pathname;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    if (method !== "GET") record("managed-mutation", { method, path, body });
    if (method === "GET" && path === "/api/models")
      return Response.json({ models: [] });
    if (method === "GET" && path === "/api/github/pr-reviews/runs") {
      const pr = url.searchParams.get("pr");
      return failed
        ? Response.json({ error: "Fixture unavailable" }, { status: 503 })
        : Response.json({
            runs: pr
              ? reviews.filter((r) => String(r.prNumber) === pr)
              : reviews,
            nextCursor: null,
          });
    }
    if (path === "/api/github/pr-reviews/config") {
      if (method === "PUT") {
        if (!access.allowed && (body.enabled || body.triggerOnMention))
          return Response.json({ error: "Denied" }, { status: 403 });
        config = { ...config, ...body };
      } else if (method !== "GET") throw new Error("Unexpected config method");
      return Response.json({ config, access });
    }
    if (method === "POST" && path === "/api/github/pr-reviews/review2/stop") {
      reviews = reviews.map((r) =>
        r.id === "review2" ? { ...r, status: "cancelled" } : r,
      );
      return Response.json({ ok: true });
    }
    if (method === "GET" && path === "/api/automations")
      return failed
        ? Response.json({ error: "Fixture unavailable" }, { status: 503 })
        : Response.json({ automations: schedules, recentRuns: runs, access });
    if (
      method === "PATCH" &&
      path === "/api/automations/a1" &&
      body.status === "paused"
    ) {
      schedules = schedules.map((a) =>
        a.id === "a1" ? { ...a, status: "paused" } : a,
      );
      return Response.json({ ok: true });
    }
    if (
      method === "POST" &&
      path.endsWith("/r2/stop") &&
      path.startsWith("/api/automations/")
    ) {
      runs = runs.map((r) =>
        r.id === "r2" ? { ...r, status: "cancelled" } : r,
      );
      return Response.json({ ok: true });
    }
    throw new Error(
      "Unexpected managed fixture request: " + method + " " + path,
    );
  };
  window.fetch = Object.assign(fetch, { preconnect: () => {} });
  return function ManagedFixture({ surface }: { surface: string }) {
    const [selected, setSelected] = useState<number | null>(null);
    return (
      <SWRConfig
        value={{
          provider: () => new Map(),
          dedupingInterval: 0,
          shouldRetryOnError: false,
        }}
      >
        <div
          style={{ height: "100dvh", display: "flex", flexDirection: "column" }}
        >
          {surface === "automation" ? (
            <AutomationsHubClient
              initialAutomations={schedules}
              initialRuns={runs}
              connectedRepos={[]}
              initialAccess={access}
            />
          ) : (
            <main className="min-h-0 flex-1 overflow-y-auto">
              <div className="mx-auto w-full max-w-5xl px-4 py-5 sm:px-6">
                <GitHubPrReviewsPanel
                  owner="example"
                  repo="project"
                  pullRequests={prs}
                  selectedPrNumber={selected}
                  onSelectPrNumber={setSelected}
                  liveMetadataAvailable={true}
                />
              </div>
            </main>
          )}
        </div>
      </SWRConfig>
    );
  };
}

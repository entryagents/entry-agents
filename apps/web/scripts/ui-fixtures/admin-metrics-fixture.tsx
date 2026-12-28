import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { SWRConfig } from "swr";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathnameContext,
  SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import SettingsShell from "../../app/settings/settings-shell";
import AdminLayout from "../../app/settings/admin/layout";
import { SandboxCostsClient } from "../../app/settings/admin/sandboxes/sandbox-costs-client";
import AdminOverviewPage from "../../app/settings/admin/page";
import AdminWorkflowsPage from "../../app/settings/admin/workflows/page";
import AdminModelsPage from "../../app/settings/admin/models/page";
import AdminGatewayPage from "../../app/settings/admin/gateway/page";
import type { AdminTelemetryPayload } from "@/lib/db/admin-telemetry";
import AdminChatsPage from "../../app/settings/admin/chats/page";

const query = new URLSearchParams(location.search);
const state = query.get("state") ?? "ready";
const screen = query.get("screen") ?? "chats";
const pages = {
  overview: AdminOverviewPage,
  chats: AdminChatsPage,
  workflows: AdminWorkflowsPage,
  sandboxes: SandboxCostsClient,
  models: AdminModelsPage,
  gateway: AdminGatewayPage,
};
const Page = pages[screen as keyof typeof pages] ?? AdminChatsPage;
let current = state;
Object.assign(window, {
  fixtureState: () => current,
  fixtureGatewayPartial: () => {
    current = "gateway-partial";
  },
  fixtureRecover: () => {
    current = "ready";
  },
  fixtureFail: () => {
    current = "error";
  },
});
const fixtureDate = new Date().toISOString();
function zero<K extends string>(...keys: K[]): Record<K, number> {
  return Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
}
const telemetry: AdminTelemetryPayload = {
  generatedAt: fixtureDate,
  window: "24h",
  dbLatencyMs: 42,
  live: {
    statusCounts: {
      queued: 1,
      running: 2,
      sleeping: 0,
      resuming: 0,
      staleOrActiveStream: 2,
      failedInWindow: 0,
    },
    totalQueuedPrompts: 1,
    unreadInboxMessages: 0,
    activeBillingLocks: 2,
    onlineVisitors5m: 3,
    onlineAuthed5m: 2,
    activeRuns: [],
  },
  sandboxes: {
    totalSessions: 1,
    sessionsRunningStatus: 1,
    activeCommands: 1,
    migrationsFailing: 0,
    byLifecycle: { running: 1 },
    byProvider: { boxd: 1 },
    git: zero(
      "connectedRepos",
      "prsOpen",
      "prsMerged",
      "prsClosed",
      "linesAddedWindow",
      "linesRemovedWindow",
    ),
  },
  usage: {
    ...zero("desktopEvents", "subagentEvents", "totalToolCalls"),
    totalEvents: 34,
    webEvents: 34,
    mainEvents: 34,
    activeUsers: 12,
    totalInputTokens: 1234567,
    totalCachedInputTokens: 1000000,
    totalOutputTokens: 4567,
    totalSpendUsd: 1.23,
  },
  cache: {
    overallHitPct: 81,
    estimatedSavingsUsd: 0.4,
    byProvider: [],
    deepSeek: zero(
      "events",
      "inputTokens",
      "cachedInputTokens",
      "outputTokens",
      "hitPct",
      "spendUsd",
    ),
  },
  runs: {
    ...zero(
      "aborted",
      "failed",
      "errorRatePct",
      "avgDurationMs",
      "p50DurationMs",
      "p95DurationMs",
      "avgStepDurationMs",
    ),
    total: 34,
    completed: 34,
    totalSteps: 65,
  },
  perModel: [],
  timeSeries: [],
  recentFailures: [],
  compaction: {
    ...zero(
      "eventsInWindow",
      "chatsAffected",
      "avgPreCompactTokens",
      "avgPostCompactTokens",
      "avgSavingsPct",
      "totalTokensReclaimed",
      "totalToolCallsCompacted",
    ),
    recent: [],
  },
  mcp: {
    ...zero(
      "totalServers",
      "enabledServers",
      "disabledServers",
      "failingServers",
      "distinctUsers",
      "totalDiscoveredTools",
    ),
    byTransport: zero("http", "sse", "stdio"),
    recentErrors: [],
  },
  secrets: zero(
    "totalSecrets",
    "distinctUsersWithSecrets",
    "sandboxInjectedSecrets",
    "hostRestrictedSecrets",
    "totalUsagesAllTime",
    "secretsUsedInWindow",
  ),
  usersAndBilling: {
    ...zero(
      "adminUsers",
      "newUsersInWindow",
      "githubConnectedUsers",
      "usersAtZeroCredit",
      "totalCreditBalanceCents",
      "totalPlanGrantBalanceCents",
    ),
    totalUsers: 123,
    planDistribution: [],
    transactionsInWindow: [],
  },
  platform: {
    ...zero("totalShares", "unreadFeedback", "feedbackInWindow"),
    totalChats: 123,
    feedbackBySentiment: {},
    freeTierEnabled: true,
    titleModelId: null,
    latestBenchmarkRun: null,
  },
  plugins: {
    ...zero(
      "builtinCatalogCount",
      "totalUserPluginRows",
      "enabledPluginRows",
      "disabledPluginRows",
      "customPluginRows",
      "distinctUsers",
      "secretConfiguredPlugins",
      "totalTriggersAllTime",
      "triggeredInWindow",
      "totalSlashCommands",
    ),
    byHook: {},
    byCategory: {},
    topPlugins: [],
  },
  teamsAndSubagents: {
    ...zero(
      "subagentEventsInWindow",
      "subagentInputTokens",
      "subagentCachedInputTokens",
      "subagentOutputTokens",
      "subagentToolCalls",
      "subagentSpendUsd",
      "subagentShareOfEventsPct",
      "subagentShareOfTokensPct",
      "sampledChatsWithSubagents",
      "sampledChatsWithTeamBoard",
      "totalSubagentsSpawned",
      "boardEntriesTotal",
      "boardTasksTotal",
    ),
    byRole: {},
    byStatus: {},
    boardEntriesByKind: {},
    boardTasksByStatus: {},
  },
  integrationsAndAuth: {
    ...zero("activeAuthSessions", "totalAuthSessions", "activeVerifications"),
    oauthProviders: [],
    githubApp: zero(
      "totalInstallations",
      "orgInstallations",
      "userInstallations",
      "allReposInstallations",
      "selectedReposInstallations",
      "indexedRepoInstallations",
      "totalIndexedRepos",
    ),
    vercelProjects: zero("totalLinks", "distinctUsers", "distinctTeams"),
    composio: zero("totalSessions", "activeUsersInWindow"),
  },
  messagesAndPipeline: {
    ...zero(
      "totalMessagesAllTime",
      "messagesInWindow",
      "userMessagesInWindow",
      "assistantMessagesInWindow",
      "totalChatReads",
    ),
    stepsByFinishReason: [],
    modelOverrides: zero(
      "totalOverrides",
      "disabledModels",
      "enabledOverrides",
    ),
    preferences: {
      ...zero(
        "configuredUsers",
        "autoCommitPushUsers",
        "autoCreatePrUsers",
        "guidedFrontendUsers",
      ),
      byPermissionMode: {},
      bySandboxType: {},
    },
    billingPipeline: {
      ...zero(
        "usageLedgerEventsInWindow",
        "usageLedgerUsdInWindow",
        "webhookEventsAllTime",
        "webhookEventsInWindow",
      ),
      webhooksByType: [],
    },
    benchmarks: {
      ...zero(
        "totalRuns",
        "totalResultRows",
        "passedResultRows",
        "passRatePct",
      ),
      byBenchmark: [],
    },
  },
};
const bucket = {
  requests: 123,
  requests2xx: 120,
  requests4xx: 1,
  requests5xx: 2,
  upstreamErrors: 2,
  fallbacks: 0,
  tokens: {
    input: 1000,
    output: 100,
    cacheRead: 900,
    cacheWrite: 0,
    total: 2000,
  },
  estimatedSpend: 0.123,
  latency: { p50: 100, p95: 200, p99: 300, min: 50, max: 400, count: 123 },
  ttft: { p50: 30, p95: 50, p99: 80, min: 10, max: 100, count: 123 },
  statusBreakdown: { "200": 120, "400": 1, "500": 2 },
};
const chatRow = (status: string) => ({
  id: `fixture-${status}-chat`,
  sessionId: "fixture-session",
  title: `Fixture ${status} chat`,
  status: status === "all" ? "running" : status,
  modelId: "fixture/model",
  activeStreamId: null,
  createdAt: fixtureDate,
  updatedAt: fixtureDate,
  sessionTitle: "Fixture session",
  userId: "fixture-user",
  userEmail: "fixture@example.invalid",
  userName: "Fixture user",
  messageCount: 10,
  runCount: 2,
  totalCostUsd: 0.12,
});
const calls: Array<{ method: string; url: string }> = [];
Object.assign(window, { fixtureCalls: calls });
window.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET",
      url = new URL(String(input), location.origin);
    calls.push({ method, url: url.pathname });
    if (method !== "GET")
      throw new Error("Fixture blocks every admin mutation");
    if (url.pathname === "/api/auth/info")
      return Response.json({
        user: { id: "fixture", username: "fixture" },
        isAdmin: state !== "denied",
      });
    if (current === "loading") return new Promise<Response>(() => {});
    if (
      current === "error" ||
      (current === "partial" && url.pathname === "/api/admin/sandboxes")
    )
      return Response.json({ error: "Fixture unavailable" }, { status: 503 });
    if (url.pathname === "/api/admin/chats") {
      const status = url.searchParams.get("status") ?? "all";
      if (state === "filter-race" && status === "active")
        await new Promise((resolve) => setTimeout(resolve, 750));
      if (state === "filter-race" && status === "failed")
        await new Promise((resolve) => setTimeout(resolve, 50));
      if (
        state === "filter-error" &&
        status === "failed" &&
        current !== "ready"
      )
        return Response.json(
          { error: "Fixture failed query" },
          { status: 503 },
        );
      const empty = state === "empty";
      return Response.json({
        metrics: {
          totalChats: empty ? 0 : 123,
          activeChats: empty ? 0 : 3,
          totalMessages: empty ? 0 : 456,
          totalRuns: empty ? 0 : 34,
        },
        recentChats: empty ? [] : [chatRow(status)],
        pagination: {
          page: 1,
          pageSize: 25,
          totalCount: empty ? 0 : 1,
          totalPages: 1,
        },
      });
    }
    if (url.pathname === "/api/admin/telemetry")
      return Response.json(telemetry);
    if (url.pathname === "/api/admin/telemetry/workflow")
      return Response.json({
        totalRuns: 34,
        totalStepCalls: 65,
        totalLlmSteps: 34,
        totalEstimatedEvents: 200,
        totalRetryRecoveries: 1,
        totalSerializedBytes: 123456,
        avgEventsPerRun: 6,
        stepBreakdown: [],
        topRuns: [],
        pagination: { page: 1, pageSize: 25, totalCount: 0, totalPages: 1 },
      });
    if (url.pathname === "/api/settings/gateway-metrics") {
      const path = url.searchParams.get("path");
      if (current === "gateway-hang" && path === "/health") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () =>
              reject(
                new DOMException("Fixture observation aborted", "AbortError"),
              ),
            { once: true },
          );
        });
      }
      if (current === "gateway-db") {
        if (path !== "/metrics")
          return Response.json({ error: "Unavailable" }, { status: 502 });
        return Response.json({
          metricsSource: "database-snapshot",
          global: bucket,
          byProvider: { fixture: bucket },
          byModel: { "fixture/model": bucket },
          providers: ["fixture"],
          daily: [],
        });
      }
      if (current === "gateway-zero" && path === "/metrics") {
        const zeroBucket = {
          ...bucket,
          requests: 0,
          requests2xx: 0,
          requests4xx: 0,
          requests5xx: 0,
          upstreamErrors: 0,
          estimatedSpend: 0,
          tokens: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0,
          },
          latency: { p50: 0, p95: 0, p99: 0, min: 0, max: 0, count: 0 },
          ttft: { p50: 0, p95: 0, p99: 0, min: 0, max: 0, count: 0 },
          statusBreakdown: {},
        };
        return Response.json({
          activeRequests: 0,
          activeStreams: 0,
          global: zeroBucket,
          byProvider: {},
          byModel: {},
          circuitBreakers: {},
          providers: [],
          daily: [],
        });
      }
      if (
        current === "gateway-partial" &&
        ["/metrics", "/v1/debug/routes"].includes(path ?? "")
      )
        return Response.json({ error: "Fixture unavailable" }, { status: 503 });
      if (current === "gateway-invalid" && path === "/metrics")
        return new Response("invalid JSON");
      if (path === "/health")
        return Response.json({
          ok: true,
          status: "ok",
          uptime: 1000,
          routes: 1,
          routedModels: ["fixture/model"],
          providers: ["fixture"],
          circuitBreakers: {},
          activeRequests: 1,
          activeStreams: 1,
        });
      if (path === "/metrics")
        return Response.json({
          uptime: 1000,
          activeRequests: 1,
          activeStreams: 1,
          global: bucket,
          byProvider: { fixture: bucket },
          byModel: { "fixture/model": bucket },
          circuitBreakers: {},
          providers: ["fixture"],
          modelCount: 1,
          providerCount: 1,
          daily: [],
        });
      if (path === "/v1/models")
        return Response.json({
          data: [
            {
              id: "fixture/model",
              name: "Fixture model",
              owned_by: "fixture",
              protocols: ["openai-chat"],
            },
          ],
        });
      if (path === "/v1/debug/routes")
        return Response.json({
          routes: [
            {
              id: "fixture/model",
              protocol: "openai-chat",
              provider: "fixture",
              priority: 1,
              enabled: true,
            },
          ],
        });
    }
    if (url.pathname === "/api/admin/sandboxes")
      return Response.json({ count: 3, limit: 50 });
    if (
      url.pathname === "/api/admin/sandbox-policy" &&
      current === "policy-partial"
    )
      return Response.json({ error: "Fixture unavailable" }, { status: 503 });
    if (url.pathname === "/api/admin/sandbox-policy")
      return Response.json({
        config: {
          updatedAt: fixtureDate,
          standardOverflowCentsPerHour: 12,
          heavyOverflowCentsPerHour: 24,
          ultraOverflowCentsPerHour: 48,
          includedHoursByPlan: {
            free: 2,
            sprint_weekly: 6,
            sprint_monthly: 12,
            builder_weekly: 10,
            builder_monthly: 20,
            scale_weekly: 20,
            scale_monthly: 60,
          },
          idleDestroySeconds: {
            free: 100,
            sprint: 100,
            builderPrimary: 100,
            builderSecondary: 100,
            scalePrimary: 100,
            scaleSecondary: 100,
          },
        },
      });
    if (url.pathname === "/api/admin/boxd-provider-costs") {
      const window = {
        start: "2026-12-01T00:00:00Z",
        end: "2026-12-28T17:00:00Z",
      };
      const base = {
        count: 1,
        deletedCount: 0,
        costMicro: 100000,
        deletedCostMicro: 0,
        vcpuHours: 2,
        ramGibHours: 3,
        diskGibHours: 4,
      };
      return Response.json({
        configured: true,
        window,
        retailDebitCents: 125,
        provider:
          state === "provider-unavailable"
            ? null
            : {
                window,
                fetchedAt: fixtureDate,
                currency: "eur",
                rates: {
                  vcpuHourMicro: 39000,
                  ramGibHourMicro: 12000,
                  diskGibHourMicro: 80,
                },
                totalCostMicro: 31800000,
                meteringComplete: false,
                charges: {
                  status: state === "provider-partial" ? "partial" : "complete",
                  amountMicro: 31700000,
                },
                hostingConfigured: true,
                attributionAvailable: true,
                groups: {
                  workspace: { ...base, costMicro: 1000000 },
                  hosting: { ...base, costMicro: 120000 },
                  unattributed: {
                    ...base,
                    count: 22058,
                    deletedCount: 22051,
                    costMicro: 30680000,
                    deletedCostMicro: 30400000,
                  },
                },
                liveCosts: [
                  {
                    id: "fixture-machine",
                    costMicro: 1000000,
                    complete: false,
                    category: "workspace",
                  },
                  {
                    id: "fixture-host",
                    costMicro: 120000,
                    complete: false,
                    category: "hosting",
                  },
                ],
                liveCostsTruncated: false,
              },
      });
    }
    if (url.pathname === "/api/admin/sandbox-costs")
      return Response.json({
        fetchedAt: fixtureDate,
        retentionDays: 14,
        rates: {
          vcpuPerHr: 0.039,
          ramGibPerHr: 0.012,
          diskGibPerHr: 0.00008,
          diskGibPerDay: 0.00192,
        },
        summary: {
          totalMachines: 1,
          runningMachines: 1,
          idleMachines: 0,
          orphanedMachines: 1,
          totalSnapshots: 1,
          expiredSnapshots: 0,
          orphanedSnapshots: 0,
          totalSnapshotGib: 1,
          vmBurnPerHrUsd: 0.08,
          snapshotBurnPerDayUsd: 0.002,
          projectedMonthlyVmUsd: 57.6,
          projectedMonthlySnapshotUsd: 0.06,
          projectedMonthlyR2Usd: 0,
          projectedMonthlyTotalUsd: 57.66,
          r2Configured: true,
          r2Bucket: "fixture",
          r2ObjectCount: 2,
          r2TotalGb: 0.002,
          r2FreeTierGb: 10,
        },
        perUser: [],
        machines: [
          {
            id: "fixture-machine",
            name: "fixture-tracked-machine",
            status: "running",
            vcpu: 1,
            memoryMb: 4096,
            diskGb: 100,
            createdAt: fixtureDate,
            ownerUsername: "fixture-owner",
            ownerPlan: "builder_monthly",
            sessionId: "fixture-session",
            projectName: "fixture-project",
            isOrphaned: false,
            computePerHr: 0.08,
            diskPerHr: 0.001,
            totalPerHr: 0.081,
            projectedPerMonth: 58,
          },
        ],
        snapshots: [
          {
            id: "fixture-snapshot",
            name: "fixture-referenced-snapshot",
            status: "ready",
            createdAt: fixtureDate,
            sizeGib: 1,
            isEstimatedSize: false,
            ageDays: 1,
            daysRemaining: 13,
            isExpired: false,
            isOrphaned: false,
            ownerUsername: "fixture-owner",
            ownerPlan: "builder_monthly",
            sessionCount: 1,
            projectName: "fixture-project",
            costPerDay: 0.002,
            costPer14Days: 0.028,
            costPerMonth: 0.06,
          },
        ],
        r2Workspaces: [
          {
            key: "fixture/unverified/archive",
            sizeMb: 1,
            lastModified: fixtureDate,
          },
          {
            key: "fixture/workspace/verified/generation",
            sizeMb: 1,
            lastModified: fixtureDate,
          },
        ],
      });
    return Response.json(
      { error: "Unmocked fixture endpoint" },
      { status: 404 },
    );
  },
  { preconnect: () => {} },
);
const noop = () => {};
if (query.get("theme") === "dark")
  document.documentElement.classList.add("dark");
const navigation: string[] = [];
Object.assign(window, { fixtureNavigation: navigation });
function Fixture() {
  const [path, setPath] = useState(
    screen === "overview" ? "/settings/admin" : `/settings/admin/${screen}`,
  );
  const [params, setParams] = useState(query);
  const push = (href: string) => {
    navigation.push(href);
    const link = new URL(href, location.origin);
    const next = new URLSearchParams(location.search);
    next.delete("section");
    next.delete("tab");
    link.searchParams.forEach((value, key) => next.set(key, value));
    window.history.replaceState(null, "", `/index.html?${next}`);
    setParams(next);
    setPath(link.pathname);
  };
  // Path-only context change models the persistent admin layout without changing
  // fixture page height, so whole-page scrolling can be measured independently.
  Object.assign(window, { fixtureSetAdminPath: setPath });
  return (
    <SWRConfig
      value={{
        provider: () => new Map(),
        revalidateOnFocus: false,
        revalidateOnReconnect: false,
        shouldRetryOnError: false,
      }}
    >
      <AppRouterContext.Provider
        value={{
          push,
          replace: push,
          prefetch: noop,
          refresh: noop,
          back: noop,
          forward: noop,
          bfcacheId: "admin-metrics",
        }}
      >
        <PathnameContext.Provider value={path}>
          <SearchParamsContext.Provider value={params}>
            <SettingsShell>
              <AdminLayout>
                <Page />
              </AdminLayout>
            </SettingsShell>
          </SearchParamsContext.Provider>
        </PathnameContext.Provider>
      </AppRouterContext.Provider>
    </SWRConfig>
  );
}
createRoot(document.querySelector("#root")!).render(<Fixture />);

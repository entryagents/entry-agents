import React from "react";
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
import AdminDangerPage from "../../app/settings/admin/danger/page";
import AdminChatsPage from "../../app/settings/admin/chats/page";

const query = new URLSearchParams(location.search);
const state = query.get("state") ?? "ready";
const danger = query.get("screen") === "danger";
const sandboxes = query.get("screen") === "sandboxes";
const fixtureDate = new Date().toISOString();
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
    if (url.pathname === "/api/admin/chats")
      return Response.json({
        metrics: {
          totalChats: 123,
          activeChats: 3,
          totalMessages: 456,
          totalRuns: 34,
        },
        recentChats: [],
        pagination: { page: 1, pageSize: 25, totalCount: 0, totalPages: 1 },
      });
    if (url.pathname === "/api/admin/sandboxes")
      return Response.json({ count: 3, limit: 50 });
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
          hostingMachines: 1,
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
        retainedCapacity: [
          {
            userId: "fixture-owner",
            username: "fixture-owner",
            exactBoxdIds: 20,
            localMaxVms: 6,
            localMaxVcpus: 8,
            listedExactIds: 1,
            unlistedExactIds: 19,
            unresolvedBoxdNames: 2,
            unknownBoxdSize: 3,
            retiredSessionRefs: 4,
            protectedHostingRefs: 1,
            conflictingOwnerIds: 1,
          },
        ],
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
          {
            id: "fixture-host",
            name: "fixture-host",
            status: "running",
            vcpu: 1,
            memoryMb: 1024,
            diskGb: 20,
            createdAt: fixtureDate,
            ownerUsername: null,
            ownerPlan: null,
            sessionId: null,
            projectName: null,
            isHosting: true,
            isOrphaned: false,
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
createRoot(document.querySelector("#root")!).render(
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
        push: noop,
        replace: noop,
        prefetch: noop,
        refresh: noop,
        back: noop,
        forward: noop,
        bfcacheId: "admin-safety",
      }}
    >
      <PathnameContext.Provider
        value={
          danger
            ? "/settings/admin/danger"
            : sandboxes
              ? "/settings/admin/sandboxes"
              : "/settings/admin/chats"
        }
      >
        <SearchParamsContext.Provider value={query}>
          <SettingsShell>
            <AdminLayout>
              {danger ? (
                <AdminDangerPage />
              ) : sandboxes ? (
                <SandboxCostsClient />
              ) : (
                <AdminChatsPage />
              )}
            </AdminLayout>
          </SettingsShell>
        </SearchParamsContext.Provider>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  </SWRConfig>,
);

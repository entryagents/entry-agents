import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { SWRConfig } from "swr";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathnameContext,
  SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import SettingsShell from "../../app/settings/settings-shell";
import { AdminSubNav } from "../../app/settings/admin/admin-sub-nav";
import ConnectionsPage from "../../app/settings/connections/page";
import McpServersPage from "../../app/settings/mcp-servers/page";
import SecretsPage from "../../app/settings/secrets/page";
import PluginsPage from "../../app/settings/plugins/page";
import SkillsPage from "../../app/settings/skills/page";

const query = new URLSearchParams(location.search);
const state = query.get("state") ?? "ready";
const initialPath = query.get("path") ?? "/settings/connections";
const prefetches: string[] = [];
const networkProfiles: Record<string, unknown> = {
  fast: { effectiveType: "4g", saveData: false, downlink: 8, rtt: 40 },
  twoG: { effectiveType: "2g", saveData: false, downlink: 0.1, rtt: 1200 },
  narrow: { effectiveType: "4g", saveData: false, downlink: 0.4, rtt: 80 },
  latency: { effectiveType: "4g", saveData: false, downlink: 5, rtt: 500 },
  saveData: { effectiveType: "4g", saveData: true, downlink: 5, rtt: 80 },
  unknown: undefined,
  offline: { effectiveType: "4g", saveData: false, downlink: 8, rtt: 40 },
};
const setNetwork = (network: string) => {
  Object.defineProperty(navigator, "connection", {
    configurable: true,
    value: networkProfiles[network],
  });
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: network !== "offline",
  });
};
if (query.has("prefetch")) setNetwork(query.get("prefetch")!);
if (query.get("holdIdle") === "1") {
  const queued = new Map<number, IdleRequestCallback>();
  let idleId = 0;
  window.requestIdleCallback = (callback) => {
    queued.set(++idleId, callback);
    return idleId;
  };
  window.cancelIdleCallback = (id) => {
    queued.delete(id);
  };
  Object.assign(window, {
    fixtureIdleCount: () => queued.size,
    fixtureReleaseIdle: () => {
      const callbacks = [...queued.values()];
      queued.clear();
      callbacks.forEach((callback) =>
        callback({ didTimeout: false, timeRemaining: () => 10 }),
      );
    },
  });
}

Object.assign(window, {
  fixturePrefetches: prefetches,
  fixtureSetNetwork: setNetwork,
});
const ready = [
  "ready",
  "denied",
  "partial",
  "unconfigured",
  "search-pending",
  "invalid",
  "expired-denied",
  "expired-unconfigured",
].includes(state);
const now = "2026-01-01T00:00:00.000Z";
const fakeServer = {
  id: "fixture",
  name: "Fixture MCP",
  transport: "http",
  url: "https://fixture.invalid/mcp",
  command: null,
  args: null,
  hasHeaders: true,
  hasEnv: false,
  enabled: true,
  lastToolCount: 2,
  cachedTools: [{ name: "fixture_tool" }],
  lastConnectionError: null,
  lastConnectionCheckedAt: now,
  createdAt: now,
  updatedAt: now,
};
const fakeSecret = {
  id: "fixture",
  name: "FIXTURE_API_KEY",
  description: null,
  maskedHint: "••••••••abc",
  allowedHosts: ["fixture.invalid"],
  injectInSandbox: false,
  usageCount: 0,
  lastUsedAt: null,
  createdAt: now,
  updatedAt: now,
};
const fakePlugin = {
  id: "fixture",
  slug: "fixture-extension",
  name: "Fixture extension",
  description: "A fabricated local extension",
  category: "custom",
  source: "custom",
  enabled: true,
  manifest: { slashCommands: [], hooks: [], toolPolicies: [] },
  configuredKeys: [],
  triggerCount: 0,
  lastTriggeredAt: null,
  createdAt: null,
  updatedAt: null,
};
const fakeSkill = {
  name: "fixture-skill",
  description: "A fabricated skill",
  category: "ui-design",
  categoryLabel: "UI & Design",
  fileCount: 1,
  files: ["SKILL.md"],
  instructionsPreview: "Fixture instructions.",
};
const fakeToolkit = {
  slug: "fixture-app",
  name: "Fixture app",
  description: "Local only",
  category: "Productivity",
  logo: null,
  isConnected: false,
  status: "NOT_CONNECTED",
  connectedAccountId: null,
  accounts: [],
  sharedAccounts: [],
};
const calls: Array<{ url: string; method: string }> = [];
const navigation: string[] = [];
Object.assign(window, { fixtureCalls: calls, fixtureNavigation: navigation });
const fixtureFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const raw = String(input);
  const method = init?.method ?? "GET";
  const path = raw.split("?")[0]!;
  calls.push({ url: path, method });
  if (method !== "GET")
    return Response.json(
      { error: "Fixture blocks mutations" },
      { status: 403 },
    );
  if (path === "/api/auth/info")
    return Response.json({
      user: { id: "fixture", username: "fixture" },
      isAdmin: false,
    });
  if (state === "loading") return new Promise<Response>(() => {});
  if (
    state === "error" ||
    (state === "partial" && path === "/api/settings/preferences")
  )
    return Response.json({ error: "Fixture unavailable" }, { status: 503 });
  switch (path) {
    case "/api/integrations":
      return Response.json({
        configured: true,
        items: [],
        connectedCount: ready ? 2 : 0,
      });
    case "/api/composio/toolkits":
      if (state === "search-pending" && raw.includes("q=pending"))
        return new Promise<Response>(() => {});
      if (state === "invalid")
        return Response.json({ toolkits: [fakeToolkit], sharedAccounts: [] });
      return Response.json({
        configured:
          state !== "unconfigured" && state !== "expired-unconfigured",
        toolkits: state.startsWith("expired-")
          ? [
              {
                ...fakeToolkit,
                isConnected: true,
                status: "EXPIRED",
                connectedAccountId: "fixture-expired",
                accounts: [
                  {
                    id: "fixture-expired-row",
                    connectedAccountId: "fixture-expired",
                    toolkitSlug: fakeToolkit.slug,
                    alias: "Fixture expired",
                    accountType: "PRIVATE",
                    status: "EXPIRED",
                    isDefault: true,
                    isDisabled: false,
                    lastError: null,
                    ownerUserId: "fixture",
                    isSharedWithMe: false,
                    createdAt: now,
                    updatedAt: now,
                  },
                ],
              },
            ]
          : ready
            ? [fakeToolkit]
            : [],
        connectedCount: ready ? 2 : 0,
        sharedAccounts: [],
        planRestricted: state === "denied" || state === "expired-denied",
        upgradeReason: "Fixture plan restriction",
      });
    case "/api/settings/mcp-servers":
      return Response.json({ servers: ready ? [fakeServer] : [] });
    case "/api/settings/secrets":
      return Response.json({ secrets: ready ? [fakeSecret] : [] });
    case "/api/settings/plugins":
      return Response.json({ builtins: [], custom: ready ? [fakePlugin] : [] });
    case "/api/skills/catalog":
      return Response.json({
        builtinSkills: ready ? [fakeSkill] : [],
        githubPresets: [],
      });
    case "/api/settings/preferences":
      return Response.json({
        preferences: {
          globalSkillRefs: ready
            ? [{ source: "fixture/repository", skillName: "external-skill" }]
            : [],
        },
      });
    default:
      return Response.json(
        { error: "Fixture endpoint not available" },
        { status: 404 },
      );
  }
};
window.fetch = Object.assign(fixtureFetch, { preconnect: () => {} });
const pages = {
  "/settings/connections": ConnectionsPage,
  "/settings/mcp-servers": McpServersPage,
  "/settings/secrets": SecretsPage,
  "/settings/plugins": PluginsPage,
  "/settings/skills": SkillsPage,
};
function Fixture() {
  const [path, setPath] = useState(initialPath);
  const changePath = (href: string) => {
    navigation.push(href);
    if (Object.hasOwn(pages, href)) setPath(href);
  };
  const Page = pages[path as keyof typeof pages] ?? ConnectionsPage;
  if (query.get("theme") === "dark")
    document.documentElement.classList.add("dark");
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
          push: changePath,
          replace: changePath,
          prefetch: (href: string) => {
            prefetches.push(href);
          },
          refresh: () => {},
          back: () => {},
          forward: () => {},
          bfcacheId: "settings-fixture",
        }}
      >
        <PathnameContext.Provider value={path}>
          <SearchParamsContext.Provider value={new URLSearchParams()}>
            <div
              onClickCapture={(event) => {
                const anchor = (event.target as HTMLElement).closest("a");
                const href = anchor?.getAttribute("href");
                if (
                  href &&
                  (Object.hasOwn(pages, href) || query.has("prefetch"))
                ) {
                  event.preventDefault();
                  changePath(href);
                }
              }}
            >
              <SettingsShell>
                {query.get("adminNav") === "1" ? <AdminSubNav /> : null}
                <Page />
              </SettingsShell>
            </div>
          </SearchParamsContext.Provider>
        </PathnameContext.Provider>
      </AppRouterContext.Provider>
    </SWRConfig>
  );
}
createRoot(document.querySelector("#root")!).render(<Fixture />);

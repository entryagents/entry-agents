import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { SWRConfig, useSWRConfig } from "swr";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathnameContext,
  SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import SettingsShell from "../../app/settings/settings-shell";
import ProfilePage from "../../app/settings/profile/page";
import PreferencesPage from "../../app/settings/preferences/page";
import ModelsPage from "../../app/settings/models/page";
import UsagePage from "../../app/settings/usage/page";
import SkillsPage from "../../app/settings/skills/page";

const query = new URLSearchParams(location.search);
const state = query.get("state") ?? "ready";
const initialPath = query.get("path") ?? "/settings/profile";
const ready = state !== "empty";
const prefs = {
  defaultModelId: "fixture/model",
  defaultSubagentModelId: null,
  defaultSandboxType: "boxd",
  defaultDiffMode: "split",
  autoCommitPush: true,
  autoCreatePr: true,
  defaultPermissionMode: "ask",
  compactionThreshold: Number(
    sessionStorage.getItem("fixture-confirmed-threshold") ?? 73,
  ),
  alertsEnabled: false,
  alertSoundEnabled: false,
  publicUsageEnabled: false,
  guidedFrontendWorkflowEnabled: false,
  globalSkillRefs: [{ source: "fixture/original", skillName: "existing" }],
  enabledModelIds: ["fixture/model"],
  emailPreferences: { taskCompleted: false, taskFailed: true },
};
const model = {
  id: "fixture/model",
  name: "Fixture model",
  context_window: 100000,
};
const usage = {
  usage: ready
    ? [
        {
          date: new Date().toISOString().slice(0, 10),
          source: "web",
          agentType: "main",
          provider: "fixture",
          modelId: "fixture/model",
          inputTokens: 2345678901,
          cachedInputTokens: 2300000000,
          outputTokens: 12345,
          messageCount: 123,
          toolCallCount: 45,
          costUsd: null,
        },
      ]
    : [],
  insights: {
    lookbackDays: 365,
    pr: {
      trackedPrCount: 0,
      sessionsWithPrCount: 0,
      openPrCount: 0,
      mergedPrCount: 0,
      closedPrCount: 0,
      mergeRate: 0,
    },
    efficiency: {
      mainAssistantTurnCount: 0,
      averageTokensPerMainTurn: 0,
      largestMainTurnTokens: 0,
      toolCallsPerMainTurn: 0,
      cacheReadRatio: 0,
    },
    code: { linesAdded: 0, linesRemoved: 0, totalLinesChanged: 0 },
    topRepositories: [],
  },
};
const calls: Array<{ url: string; method: string; body?: unknown }> = [];
const navigation: string[] = [];
let currentState = state;
Object.assign(window, {
  fixtureCalls: calls,
  fixtureNavigation: navigation,
  fixtureRecover: () => {
    currentState = "ready";
  },
});
window.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split("?")[0]!;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: path, method, body });
    if (path === "/api/auth/info")
      return Response.json({
        user: {
          id: "fixture",
          username: "fixture-long-username",
          name: "Fixture Long Account Name",
          email: "fixture-long-email-address@fixture.invalid",
        },
        isAdmin: false,
      });
    if (method !== "GET") {
      if (
        path === "/api/settings/preferences" &&
        method === "PATCH" &&
        Array.isArray(body?.globalSkillRefs)
      ) {
        prefs.globalSkillRefs = body.globalSkillRefs;
        return Response.json({ preferences: prefs });
      }
      if (
        path === "/api/settings/preferences" &&
        method === "PATCH" &&
        Object.keys(body ?? {}).length === 1 &&
        typeof body.compactionThreshold === "number"
      ) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        if (currentState === "save-error")
          return Response.json(
            { error: "Fixture unavailable" },
            { status: 503 },
          );
        prefs.compactionThreshold = body.compactionThreshold;
        sessionStorage.setItem(
          "fixture-confirmed-threshold",
          String(prefs.compactionThreshold),
        );
        return Response.json({ preferences: prefs });
      }
      return Response.json(
        { error: "Fixture blocks mutations" },
        { status: 403 },
      );
    }
    if (currentState === "loading") return new Promise<Response>(() => {});
    if (currentState === "error")
      return Response.json({ error: "Fixture unavailable" }, { status: 503 });
    if (path === "/api/settings/preferences") {
      if (currentState === "skills-error")
        return Response.json({ error: "Unavailable" }, { status: 503 });
      if (currentState === "skills-malformed")
        return Response.json({
          preferences: { ...prefs, globalSkillRefs: null },
        });
      return Response.json({ preferences: prefs });
    }
    if (path === "/api/skills/catalog")
      return Response.json({
        builtinSkills: [],
        githubPresets: [
          {
            id: "fixture",
            title: "Fixture preset",
            source: "fixture/new",
            skillName: "new",
            description: "Fixture",
            categoryLabel: "UI",
          },
        ],
      });
    if (path === "/api/models" || path === "/api/models/costs")
      return Response.json({ models: ready ? [model] : [] });
    if (path === "/api/usage") return Response.json(usage);
    return Response.json({ error: "Unmocked endpoint" }, { status: 404 });
  },
  { preconnect: () => {} },
);
const pages = {
  "/settings/profile": ProfilePage,
  "/settings/preferences": PreferencesPage,
  "/settings/models": ModelsPage,
  "/settings/usage": UsagePage,
  "/settings/skills": SkillsPage,
};
function RevalidationControl() {
  const { mutate } = useSWRConfig();
  useEffect(() => {
    Object.assign(window, {
      fixtureRevalidate: async (
        nextState: string,
        threshold?: number,
        path = "/api/settings/preferences",
      ) => {
        currentState = nextState;
        if (typeof threshold === "number")
          prefs.compactionThreshold = threshold;
        try {
          await mutate(path);
        } catch {
          /* fixture injects a failed GET */
        }
      },
    });
  }, [mutate]);
  return null;
}
function Fixture() {
  const [path, setPath] = useState(initialPath);
  const changePath = (href: string) => {
    navigation.push(href);
    if (Object.hasOwn(pages, href)) setPath(href);
  };
  const Page = pages[path as keyof typeof pages] ?? ProfilePage;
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
      <RevalidationControl />
      <AppRouterContext.Provider
        value={{
          push: changePath,
          replace: changePath,
          prefetch: () => {},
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
                if (href && Object.hasOwn(pages, href)) {
                  event.preventDefault();
                  changePath(href);
                }
              }}
            >
              <SettingsShell>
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

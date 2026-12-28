import React from "react";
import { createRoot } from "react-dom/client";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathnameContext,
  PathParamsContext,
  SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { SWRConfig } from "swr";
import { Providers } from "@/app/providers";
import { SessionsRouteShell } from "@/app/sessions/sessions-route-shell";
import { SessionLayoutShell } from "@/app/sessions/[sessionId]/session-layout-shell";
import { ChatTabs } from "@/app/sessions/[sessionId]/chats/[chatId]/chat-tabs";
import type { Session } from "@/lib/db/schema";
import type { SessionWithUnread } from "@/hooks/use-sessions";
import type { SessionChatListItem } from "@/hooks/use-session-chats";

const query = new URLSearchParams(location.search);
const prefetches: string[] = [];
const pushes: string[] = [];
const calls: string[] = [];
const profiles = {
  fast: { effectiveType: "4g", downlink: 10, rtt: 50, saveData: false },
  slow: { effectiveType: "3g", downlink: 0.6, rtt: 300, saveData: false },
  twoG: { effectiveType: "2g", downlink: 0.2, rtt: 800, saveData: false },
  slowTwoG: {
    effectiveType: "slow-2g",
    downlink: 0.07,
    rtt: 2000,
    saveData: false,
  },
  saveData: { effectiveType: "4g", downlink: 10, rtt: 50, saveData: true },
  highRtt: { effectiveType: "4g", downlink: 10, rtt: 900, saveData: false },
  narrow: { effectiveType: "4g", downlink: 0.8, rtt: 80, saveData: false },
  offline: { effectiveType: "4g", downlink: 10, rtt: 50, saveData: false },
  unknown: undefined,
};
let profile = (query.get("network") ?? "slow") as keyof typeof profiles;
Object.defineProperty(navigator, "connection", {
  configurable: true,
  get: () => profiles[profile],
});
Object.defineProperty(navigator, "onLine", {
  configurable: true,
  get: () => profile !== "offline",
});
Object.assign(window, {
  prefetches,
  pushes,
  calls,
  setFixtureNetwork: (next: keyof typeof profiles) => {
    profile = next;
  },
});

const user = {
  id: "fixture-user",
  username: "fixture",
  email: undefined,
  avatar: "",
};
const now = new Date("2026-01-01T00:00:00Z");
const sessions = Array.from(
  { length: 15 },
  (_, index): SessionWithUnread => ({
    id: `session-${index}`,
    title: `Session ${index}`,
    projectId: null,
    status: "completed",
    kind: "interactive",
    repoOwner: null,
    repoName: null,
    branch: null,
    linesAdded: 0,
    linesRemoved: 0,
    prNumber: null,
    prStatus: null,
    createdAt: now,
    lastActivityAt: now,
    latestChatId: `other-chat-${index}`,
    hasUnread: false,
    hasStreaming: false,
  }),
);
const chats = Array.from(
  { length: 6 },
  (_, index): SessionChatListItem => ({
    id: `child-${index}`,
    sessionId: "session-0",
    title: `Child ${index}`,
    hasUnread: false,
    isStreaming: false,
    createdAt: now,
    status: "completed",
    modelId: "fixture-model",
    reasoningEffort: null,
    activeStreamId: null,
    activeAssistantIdentity: null,
    lastSettledStreamId: null,
    assistantCheckpointRevision: 0,
    runStatusUpdatedAt: now,
    queuedPrompts: null,
    lastAssistantMessageAt: null,
    updatedAt: now,
  }),
);
const session: Session = {
  ...sessions[0]!,
  userId: user.id,
  kind: "interactive",
  cloneUrl: null,
  vercelProjectId: null,
  vercelProjectName: null,
  vercelTeamId: null,
  vercelTeamSlug: null,
  isNewBranch: false,
  autoCommitPushOverride: null,
  autoCreatePrOverride: null,
  autoApproveToolsOverride: null,
  permissionModeOverride: null,
  globalSkillRefs: [],
  sandboxState: null,
  lifecycleState: null,
  lifecycleVersion: 0,
  sandboxExpiresAt: null,
  hibernateAfter: null,
  lifecycleRunId: null,
  sandboxProvisioningRunId: null,
  lifecycleError: null,
  migrationFailureCount: 0,
  activeSandboxCommand: null,
  snapshotUrl: null,
  snapshotCreatedAt: null,
  snapshotSizeBytes: null,
  cachedDiff: null,
  cachedDiffUpdatedAt: null,
  readOnlyGithub: false,
  updatedAt: now,
};
const initialSessionsData = { sessions, archivedCount: 0 };
const initialChatsData = { chats, defaultModelId: null };
const router = {
  bfcacheId: "network-fixture",
  push: (href: string) => {
    pushes.push(href);
  },
  replace: (href: string) => {
    pushes.push(href);
  },
  prefetch: (href: string) => {
    prefetches.push(href);
  },
  refresh() {},
  back() {},
  forward() {},
};
const fixtureFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input), location.origin);
  calls.push(url.pathname);
  if (init?.method && init.method !== "GET")
    return Response.json({ error: "No fixture mutations" }, { status: 403 });
  switch (url.pathname) {
    case "/api/auth/info":
      return Response.json({ user, hasGitHub: false });
    case "/api/sessions":
      return Response.json(initialSessionsData);
    case "/api/sessions/session-0/chats":
      return Response.json(initialChatsData);
    case "/api/projects":
      return Response.json({ projects: [] });
    case "/api/settings/preferences":
      return Response.json({
        preferences: { alertsEnabled: false, alertSoundEnabled: false },
      });
    case "/api/triage/pending":
      return Response.json({ prompts: [] });
    default:
      return Response.json(
        { error: "Fixture endpoint unavailable" },
        { status: 503 },
      );
  }
};
window.fetch = Object.assign(fixtureFetch, { preconnect() {} });

createRoot(document.querySelector("#root")!).render(
  <AppRouterContext.Provider value={router}>
    <PathnameContext.Provider value="/chats/child-0">
      <PathParamsContext.Provider
        value={{ sessionId: "session-0", chatId: "child-0" }}
      >
        <SearchParamsContext.Provider value={new URLSearchParams()}>
          <Providers>
            <SWRConfig
              value={{
                provider: () => new Map(),
                shouldRetryOnError: false,
                revalidateOnFocus: false,
                revalidateOnReconnect: false,
              }}
            >
              <SessionsRouteShell
                currentUser={user}
                initialSessionsData={initialSessionsData}
                lastRepo={null}
              >
                <SessionLayoutShell
                  session={session}
                  initialChatsData={initialChatsData}
                >
                  <ChatTabs activeChatId="child-0" />
                  <p id="fixture-chat-shell">Chat is available</p>
                </SessionLayoutShell>
              </SessionsRouteShell>
            </SWRConfig>
          </Providers>
        </SearchParamsContext.Provider>
      </PathParamsContext.Provider>
    </PathnameContext.Provider>
  </AppRouterContext.Provider>,
);

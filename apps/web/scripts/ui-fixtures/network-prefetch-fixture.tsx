import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathnameContext,
  PathParamsContext,
  SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { SWRConfig, useSWRConfig, unstable_serialize } from "swr";
import {
  sessionListCacheKey,
  sessionListCacheMatcher,
} from "@/lib/sessions/list-cache";
import { useSessionsShell } from "@/app/sessions/sessions-shell-context";
import { Providers } from "@/app/providers";
import { CommandPalette } from "@/components/command-palette";
import { useSession } from "@/hooks/use-session";
import { SessionsRouteShell } from "@/app/sessions/sessions-route-shell";
import { SessionLayoutShell } from "@/app/sessions/[sessionId]/session-layout-shell";
import { useSessionLayout } from "@/app/sessions/[sessionId]/session-layout-context";
import { ChatTabs } from "@/app/sessions/[sessionId]/chats/[chatId]/chat-tabs";
import type { Session } from "@/lib/db/schema";
import { useSessions, type SessionWithUnread } from "@/hooks/use-sessions";
import type { SessionChatListItem } from "@/hooks/use-session-chats";

const query = new URLSearchParams(location.search);
const prefetches: string[] = [];
const pushes: string[] = [];
const calls: string[] = [];
const waterfall: Array<{
  url: string;
  startMs: number;
  finishedMs?: number;
  responseBytes?: number;
}> = [];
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
  waterfall,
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
const initialSessionsData = { userId: user.id, sessions, archivedCount: 0 };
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
type FixtureView =
  | "active"
  | "sibling"
  | "archived"
  | "non-owner"
  | "new-account"
  | "signed-out";
let fixtureView: FixtureView = "active";
let fixtureTitle = "Session 0";
let wrongReceipt = false;
let paletteListFailure = false;
let wrongArchiveReceipt = false;
let heldRequest = false;
let holdArchiveOnly = false;
let heldGeneration = 0;
let restoredArchive = false;
let releaseResponse: (() => void) | undefined;
const secondViewer = { ...user, id: "fixture-user-2" };
function fixtureActiveData() {
  if (fixtureView === "new-account" || fixtureView === "non-owner")
    return {
      userId: secondViewer.id,
      sessions: [
        {
          ...sessions[0]!,
          id: "new-account-session",
          title: "New account server title",
          latestChatId: "new-account-chat",
        },
        ...(restoredArchive
          ? [
              {
                ...sessions[0]!,
                id: "fixture-user-2-archived-0",
                status: "running" as const,
                title: "fixture-user-2 archived title 0",
                latestChatId: null,
              },
            ]
          : []),
      ],
      archivedCount: restoredArchive ? 1 : 2,
    };
  return {
    ...initialSessionsData,
    archivedCount: query.get("waterfall") === "1" ? 2 : 0,
    sessions: sessions.map((row) =>
      row.id === "session-0" ? { ...row, title: fixtureTitle } : row,
    ),
  };
}
const fixtureFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input), location.origin);
  calls.push(url.pathname + url.search);
  const trace = { url: url.pathname + url.search, startMs: performance.now() };
  waterfall.push(trace);
  const json = async (body: unknown, status = 200) => {
    const response = Response.json(body, { status });
    if (
      heldRequest &&
      url.pathname === "/api/sessions" &&
      (!holdArchiveOnly || url.searchParams.get("status") === "archived")
    ) {
      heldRequest = false;
      heldGeneration += 1;
      await new Promise<void>((resolve) => {
        releaseResponse = resolve;
        Object.assign(window, {
          releaseFixtureResponse: () => releaseResponse?.(),
          fixtureHeldCount: heldGeneration,
        });
      });
    }
    if (query.get("waterfall") === "1")
      await new Promise((resolve) => setTimeout(resolve, 300));
    Object.assign(trace, {
      finishedMs: performance.now(),
      responseBytes: new TextEncoder().encode(JSON.stringify(body)).byteLength,
    });
    return response;
  };
  if (
    init?.method === "PATCH" &&
    query.get("waterfall") === "1" &&
    url.pathname === "/api/sessions/session-0" &&
    fixtureView === "active"
  ) {
    const body = JSON.parse(String(init.body));
    if (typeof body.title !== "string" || body.title !== "Renamed by fixture")
      return json({ error: "Denied fixture title" }, 403);
    fixtureTitle = body.title;
    return json({ session: { ...session, title: fixtureTitle } });
  }
  if (
    init?.method === "PATCH" &&
    fixtureView === "new-account" &&
    url.pathname === "/api/sessions/fixture-user-2-archived-0"
  ) {
    if (JSON.parse(String(init.body)).status !== "running")
      return json({ error: "Denied fixture mutation" }, 403);
    restoredArchive = true;
    return json({
      session: {
        ...session,
        id: "fixture-user-2-archived-0",
        userId: secondViewer.id,
        status: "running",
        title: "fixture-user-2 archived title 0",
      },
    });
  }
  if (init?.method && init.method !== "GET")
    return json({ error: "No fixture mutations" }, 403);
  switch (url.pathname) {
    case "/api/auth/info":
      return json({
        user:
          fixtureView === "signed-out"
            ? undefined
            : fixtureView === "new-account" || fixtureView === "non-owner"
              ? secondViewer
              : user,
        hasGitHub: false,
      });
    case "/api/sessions":
      if (paletteListFailure)
        return json({ error: "Fixture unavailable" }, 503);
      if (fixtureView === "signed-out")
        return json({ error: "Not authenticated" }, 401);
      if (
        wrongReceipt ||
        (wrongArchiveReceipt && url.searchParams.get("status") === "archived")
      )
        return json({ ...initialSessionsData, userId: "wrong-account" });
      if (url.searchParams.get("status") === "archived") {
        const receipt = fixtureActiveData();
        const offset = Number(url.searchParams.get("offset") ?? "0");
        const index =
          receipt.userId === secondViewer.id && restoredArchive
            ? offset + 1
            : offset;
        return json({
          userId: receipt.userId,
          sessions: [
            {
              ...receipt.sessions[0],
              id: receipt.userId + "-archived-" + index,
              status: "archived",
              title: receipt.userId + " archived title " + index,
            },
          ],
          archivedCount: receipt.archivedCount,
          pagination: {
            hasMore: offset + 1 < receipt.archivedCount,
            nextOffset: offset + 1,
          },
        });
      }
      return json(
        url.searchParams.get("status") === "active"
          ? fixtureActiveData()
          : {
              userId: user.id,
              sessions: [
                ...sessions,
                ...Array.from({ length: 100 }, (_, i) => ({
                  ...sessions[0],
                  id: "archived-" + i,
                  status: "archived",
                  title: "Archived fixture " + i,
                })),
              ],
              archivedCount: 100,
            },
      );
    case "/api/plugins/commands":
      if (paletteListFailure || fixtureView === "signed-out")
        return json({ error: "Unavailable" }, 503);
      return json({
        userId: wrongReceipt
          ? "wrong-viewer"
          : fixtureView === "new-account"
            ? secondViewer.id
            : user.id,
        commands: [
          {
            name:
              fixtureView === "new-account"
                ? "account-b-command"
                : "account-a-command",
            description: "Fixture command",
          },
        ],
      });
    case "/api/sessions/session-0/chats":
      return json(initialChatsData);
    case "/api/sessions/session-1/chats":
      return json({
        ...initialChatsData,
        chats: chats.map((row) => ({
          ...row,
          sessionId: "session-1",
          id: "sibling-" + row.id,
        })),
      });
    case "/api/sessions/new-account-session/chats":
      return json({
        ...initialChatsData,
        chats: chats.map((row) => ({
          ...row,
          sessionId: "new-account-session",
          id: "account-" + row.id,
        })),
      });
    case "/api/projects":
      return json({ projects: [] });
    case "/api/settings/preferences":
      return json({
        preferences: { alertsEnabled: false, alertSoundEnabled: false },
      });
    case "/api/triage/pending":
      return json({ prompts: [] });
    default:
      return json({ error: "Fixture endpoint unavailable" }, 503);
  }
};
window.fetch = Object.assign(fixtureFetch, { preconnect() {} });

function TitleProbe() {
  const { session, renameSessionTitle } = useSessionLayout();
  const { viewerId } = useSessionsShell();
  const { mutate, cache } = useSWRConfig();
  useEffect(() => {
    Object.assign(window, {
      updateFixtureTitle: async () =>
        mutate(
          sessionListCacheMatcher(viewerId),
          (current: typeof initialSessionsData | undefined) =>
            current && {
              ...current,
              sessions: current.sessions.map((row) =>
                row.id === session.id
                  ? { ...row, title: "Changed fixture title" }
                  : row,
              ),
            },
          { revalidate: false },
        ),
      revalidateFixtureSessions: () =>
        mutate(sessionListCacheMatcher(viewerId)),
      renameFixtureTitle: () => renameSessionTitle("Renamed by fixture"),
      holdFixtureArchive: () => {
        heldRequest = true;
        holdArchiveOnly = true;
      },
      setArchiveWrongReceipt: (value: boolean) => {
        wrongArchiveReceipt = value;
      },
      readFixtureTitleState: () => ({
        sessionId: session.id,
        viewerId,
        cache: cache.get(unstable_serialize(sessionListCacheKey(viewerId)))
          ?.data,
      }),
    });
  }, [mutate, session.id, renameSessionTitle, cache, viewerId]);
  return <div id="fixture-title">{session.title}</div>;
}

function MinimalAccountProbe() {
  const [viewer, setViewer] = useState<typeof user | null>(user);
  const verifiedBootstrap = useMemo(
    () => (viewer ? fixtureActiveData() : undefined),
    [viewer],
  );
  const { sessions: visible, refreshSessions } = useSessions({
    enabled: Boolean(viewer),
    viewerId: viewer?.id,
    includeArchived: false,
    initialData: verifiedBootstrap,
  });
  const { mutate } = useSWRConfig();
  useEffect(() => {
    Object.assign(window, {
      switchMinimalAccount: () => {
        fixtureView = "new-account";
        setViewer(secondViewer);
      },
      signoutMinimalAccount: () => {
        fixtureView = "signed-out";
        setViewer(null);
      },
      refreshMinimalAccount: () => refreshSessions(),
      beginHeldRefresh: () => {
        heldRequest = true;
        holdArchiveOnly = false;
        void refreshSessions().catch(() => {});
      },
      captureOldMutation: () => {
        const matcher = sessionListCacheMatcher(viewer?.id);
        Object.assign(window, {
          oldFixtureMutation: () =>
            mutate(
              matcher,
              (current: typeof initialSessionsData | undefined) =>
                current && {
                  ...current,
                  sessions: current.sessions.map((row) => ({
                    ...row,
                    title: "OLD MUTATION",
                  })),
                },
              { revalidate: false },
            ),
        });
      },
      setWrongReceipt: (value: boolean) => {
        wrongReceipt = value;
      },
    });
  }, [mutate, viewer?.id, refreshSessions]);
  return (
    <div
      id="account-probe"
      data-viewer={viewer?.id ?? "signed-out"}
      data-verified-ids={
        verifiedBootstrap?.sessions.map((row) => row.id).join(",") ?? ""
      }
      data-visible-ids={visible.map((row) => row.id).join(",")}
      data-visible-titles={visible.map((row) => row.title).join(",")}
    />
  );
}

function PaletteProbe() {
  const { session: identity } = useSession();
  const { mutate } = useSWRConfig();
  useEffect(() => {
    Object.assign(window, {
      switchPaletteAccount: (next: "active" | "new-account" | "signed-out") => {
        fixtureView = next;
        return mutate("/api/auth/info");
      },
      setPaletteListFailure: (value: boolean) => {
        paletteListFailure = value;
      },
      setPaletteWrongReceipt: (value: boolean) => {
        wrongReceipt = value;
      },
      holdPaletteNextResponse: () => {
        heldRequest = true;
        holdArchiveOnly = false;
      },
      openPalette: () =>
        window.dispatchEvent(new Event("entry:open-command-palette")),
    });
  }, [mutate]);
  return (
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/chats/fixture">
        <div
          id="palette-probe"
          data-viewer={identity?.user?.id ?? "signed-out"}
        />
        <CommandPalette theme="dark" setTheme={() => {}} />
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  );
}

function FixtureRoot() {
  const [view, setView] = useState<FixtureView>("active");
  useEffect(() => {
    Object.assign(window, {
      navigateFixtureView: (next: FixtureView) => {
        fixtureView = next;
        setView(next);
      },
    });
  }, []);
  const viewer =
    view === "new-account" || view === "non-owner" ? secondViewer : user;
  const activeSession: Session =
    view === "sibling"
      ? { ...session, ...sessions[1]!, userId: user.id }
      : view === "archived"
        ? {
            ...session,
            status: "archived",
            title: "Archived title from server",
          }
        : view === "non-owner"
          ? { ...session, title: "Authorized non-owner title" }
          : view === "new-account"
            ? {
                ...session,
                id: "new-account-session",
                userId: secondViewer.id,
                title: "New account server title",
              }
            : { ...session, title: fixtureTitle };
  const activeChat =
    view === "sibling"
      ? "sibling-child-0"
      : view === "new-account"
        ? "new-account-chat"
        : "child-0";
  const activeChats =
    activeSession.id === session.id
      ? initialChatsData
      : {
          ...initialChatsData,
          chats: chats.map((row) => ({
            ...row,
            sessionId: activeSession.id,
            id: activeSession.id + "-" + row.id,
          })),
        };
  return (
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value={"/chats/" + activeChat}>
        <PathParamsContext.Provider
          value={{ sessionId: activeSession.id, chatId: activeChat }}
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
                  currentUser={viewer}
                  initialSessionsData={fixtureActiveData()}
                  lastRepo={null}
                >
                  <SessionLayoutShell
                    session={activeSession}
                    initialChatsData={activeChats}
                  >
                    <div id="fixture-chat-tabs">
                      <ChatTabs activeChatId={activeChat} />
                    </div>
                    <TitleProbe />
                    <p id="fixture-chat-shell">Chat is available</p>
                  </SessionLayoutShell>
                </SessionsRouteShell>
              </SWRConfig>
            </Providers>
          </SearchParamsContext.Provider>
        </PathParamsContext.Provider>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  );
}
createRoot(document.querySelector("#root")!).render(
  query.get("paletteProbe") === "1" ? (
    <SWRConfig
      value={{
        provider: () => new Map(),
        shouldRetryOnError: false,
        revalidateOnFocus: false,
        revalidateOnReconnect: false,
      }}
    >
      <PaletteProbe />
    </SWRConfig>
  ) : query.get("accountProbe") === "1" ? (
    <SWRConfig
      value={{
        provider: () => new Map(),
        shouldRetryOnError: false,
        revalidateOnFocus: false,
        revalidateOnReconnect: false,
      }}
    >
      <MinimalAccountProbe />
    </SWRConfig>
  ) : (
    <FixtureRoot />
  ),
);

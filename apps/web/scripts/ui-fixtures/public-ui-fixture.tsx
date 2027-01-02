import { useEffect, useMemo, useState } from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathnameContext,
  SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { SWRConfig, useSWRConfig } from "swr";
import { Providers } from "@/app/providers";
import { SignedOutHero } from "@/components/auth/signed-out-hero";
import { LoginShell } from "@/app/login/login-shell";
import { GetStartedFlow } from "@/app/get-started/get-started-flow";
import { SessionsIndexShell } from "@/app/sessions/sessions-index-shell";
import { SessionsShellProvider } from "@/app/sessions/sessions-shell-context";
import { InboxSidebar } from "@/components/inbox-sidebar";
import {
  Sidebar,
  SidebarContent,
  SidebarProvider,
} from "@/components/ui/sidebar";
import type { SessionUserInfo } from "@/lib/session/types";
import type { Project } from "@/lib/db/schema";

type RecordCall = (kind: string, value?: unknown) => void;
const signedIn = {
  user: {
    id: "fixture-user",
    username: "fixture-account",
    name: "An exceptionally long fixture account name",
    email:
      "a-very-long-unbroken-fixture-email-address-that-does-not-fit-on-a-narrow-mobile-phone@example.invalid",
    avatar: "",
  },
  authProvider: "github",
  hasGitHub: false,
  hasGitHubAccount: false,
  hasGitHubInstallations: false,
} satisfies SessionUserInfo;
const project: Project = {
  id: "fixture-project",
  userId: "fixture-user",
  name: "very-long-repository-name-for-checking-narrow-project-picker-overflow",
  repoOwner: "fixture-owner",
  repoName:
    "very-long-repository-name-for-checking-narrow-project-picker-overflow",
  defaultBranch: "develop",
  sandboxTier: "standard",
  sandboxSize: "1x4",
  sandboxSizeMode: "session_boost",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
};
const secondProject: Project = {
  ...project,
  id: "fixture-second",
  name: "second-repo",
  repoName: "second-repo",
  defaultBranch: "release",
};
const json = (data: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );

// All auth, API and session writes stay in this disposable fixture. Any
// unknown endpoint fails closed; no request is delegated to window.fetch.
export function installPublicFixture(state: string, record: RecordCall) {
  const publicPage = state.startsWith("landing") || state.startsWith("login");
  const onboard = state.startsWith("onboard");
  let branchAttempts = 0;
  let feedbackAttempts = 0;
  let fixtureViewer: string | null = signedIn.user.id;
  type BalanceMode =
    | "pending"
    | "positive"
    | "expiring"
    | "missing-expiry"
    | "zero"
    | "error"
    | "recovered";
  let balanceMode: BalanceMode =
    state === "sidebar-balance" ? "pending" : "positive";
  let planLotExpiry: string | null = null;
  const pendingBalance: Array<(response: Response) => void> = [];
  const balanceResponse = () => {
    record("fixture-billing-owner", fixtureViewer);
    if (balanceMode === "error")
      return json({ error: "Fixture billing unavailable" }, 503);
    const paid = balanceMode === "expiring" || balanceMode === "missing-expiry";
    const creditBalanceCents =
      balanceMode === "zero" ? 0 : balanceMode === "recovered" ? 1234 : 320;
    return json({
      userId: fixtureViewer,
      detectedCurrency: "USD",
      plan: paid ? "builder_monthly" : "free",
      planName: paid ? "Builder" : "Free",
      creditBalanceCents,
      creditGrantCents: paid ? 1000 : 100,
      expiresAt: paid ? new Date(Date.now() + 86400000).toISOString() : null,
      planCreditCents: paid ? creditBalanceCents : 0,
      ...(balanceMode === "missing-expiry"
        ? {}
        : { planExpiresAt: paid ? planLotExpiry : null }),
      freeCreditCents: 0,
      freeExpiresAt: null,
      giftedCreditCents: 0,
      giftedExpiresAt: null,
      topUpBalanceCents: paid ? 0 : creditBalanceCents,
    });
  };
  function SidebarBalanceControl() {
    const { mutate } = useSWRConfig();
    useEffect(() => {
      Object.assign(window, {
        fixtureSwitchSidebarViewer: async (next: string) => {
          fixtureViewer = next;
          balanceMode = next === signedIn.user.id ? "positive" : "recovered";
          planLotExpiry = null;
          await mutate("/api/auth/info").catch(() => {});
          await mutate(["/api/billing/me", next]).catch(() => {});
        },
        fixtureSetSidebarBalance: async (next: BalanceMode) => {
          balanceMode = next;
          planLotExpiry =
            next === "expiring"
              ? new Date(Date.now() + 3000).toISOString()
              : null;
          if (pendingBalance.length) {
            for (const release of pendingBalance.splice(0))
              release(await balanceResponse());
          } else {
            await mutate(["/api/billing/me", signedIn.user.id]).catch(() => {});
          }
        },
      });
    }, [mutate]);
    return null;
  }
  let saveSequence = 0;
  const pendingSaves: Array<{ resolve: () => void; reject: () => void }> = [];
  let draftSequence = 0;
  const pendingDrafts: Array<() => void> = [];
  window.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        location.origin,
      );
      const method =
        init?.method ?? (input instanceof Request ? input.method : "GET");
      record("public-request", {
        path: url.pathname,
        method,
        limit: url.searchParams.get("limit"),
        query: url.searchParams.get("query"),
        repo: url.searchParams.get("repo"),
      });
      if (
        state === "new-save-child" &&
        url.origin === location.origin &&
        url.pathname === "/api/sessions/fixture-existing/chats" &&
        method === "POST"
      ) {
        record("create-session", JSON.parse(String(init?.body)));
        return new Promise<Response>((resolve) => {
          Object.assign(window, {
            fixtureResolveNewChat: () =>
              resolve(
                Response.json({
                  chat: { id: "fixture-child", title: "Fixture child" },
                  initialMessagePersisted: true,
                }),
              ),
          });
        });
      }
      if (
        state.startsWith("feedback") &&
        url.origin === location.origin &&
        url.pathname === "/api/feedback" &&
        method === "POST" &&
        typeof init?.body === "string"
      ) {
        record("feedback-submit", JSON.parse(init.body));
        record(
          "feedback-idempotency-key",
          new Headers(init.headers).get("Idempotency-Key"),
        );
        feedbackAttempts++;
        if (state !== "feedback" && feedbackAttempts === 1) {
          record("feedback-timeout-signal", init.signal instanceof AbortSignal);
          return Promise.reject(
            state === "feedback-timeout"
              ? new DOMException("Fixture timeout", "TimeoutError")
              : new TypeError("Fixture connection lost"),
          );
        }
        const response =
          feedbackAttempts === 1
            ? json({ error: "Fixture unavailable" }, 503)
            : json({ success: true });
        return new Promise<Response>((resolve) => {
          Object.assign(window, {
            releaseFixtureFeedback: () => resolve(response),
          });
        });
      }
      if (url.origin !== location.origin || method !== "GET")
        return json(
          { error: "Fixture blocks external and mutation requests" },
          503,
        );
      if (
        state.startsWith("review-draft-") &&
        url.pathname === "/api/github/pr-reviews/fixture-review/start-fix"
      ) {
        const requestViewer = fixtureViewer;
        const number = ++draftSequence;
        record("review-draft-request", { viewer: requestViewer, number });
        const result =
          requestViewer === signedIn.user.id
            ? {
                userId:
                  state === "review-draft-mismatch"
                    ? "fixture-other"
                    : requestViewer,
                draft: {
                  selection: {
                    runId: "fixture-review",
                    chatId: "fixture-review-chat",
                    expectedHeadSha: "a".repeat(40),
                    findingIndex: 0,
                  },
                  repoOwner: project.repoOwner,
                  repoName: project.repoName,
                  branch: project.defaultBranch,
                  prNumber: 123,
                  findings: [
                    {
                      severity: "low",
                      title: "Synthetic finding",
                      description: "Fixture only",
                    },
                  ],
                  prompt: `Private A review prompt receipt ${number}`,
                },
              }
            : { error: "Review fix is not available for this account." };
        return new Promise<Response>((resolve) => {
          // Deliberately ignore abort: the UI must fence late completions.
          pendingDrafts.push(() =>
            resolve(
              Response.json(result, {
                status: requestViewer === signedIn.user.id ? 200 : 404,
              }),
            ),
          );
          Object.assign(window, {
            fixtureReleaseReviewDraft: () => pendingDrafts.shift()?.(),
          });
        });
      }
      if (url.pathname === "/api/auth/info")
        return json(
          publicPage
            ? { user: undefined }
            : {
                ...signedIn,
                user: fixtureViewer
                  ? { ...signedIn.user, id: fixtureViewer }
                  : undefined,
                ...(state === "onboard-install"
                  ? { hasGitHubAccount: true }
                  : {}),
              },
        );
      if (url.pathname === "/api/github/branches") {
        branchAttempts++;
        if (state === "branch-bounded") {
          if (url.searchParams.get("repo") === "second-repo")
            return json({
              branches: ["release"],
              defaultBranch: "release",
              incomplete: false,
            });
          const query = url.searchParams.get("query");
          if (query === "slow")
            return new Promise<Response>((resolve) =>
              setTimeout(
                () =>
                  void json({
                    branches: ["slow/old-repo"],
                    defaultBranch: "wrong-old",
                    incomplete: false,
                  }).then(resolve),
                1000,
              ),
            );
          if (query)
            return json({
              branches: query === "remote" ? ["remote/beyond-cap"] : [],
              defaultBranch: "trunk",
              incomplete: false,
            });
          return json({
            branches: ["trunk", "feature/local-substring"],
            defaultBranch: "trunk",
            incomplete: true,
          });
        }
        if (state === "branch-error" && branchAttempts === 1)
          return json({ error: "Fixture unavailable" }, 503);
        if (state === "branch-loading") return new Promise<Response>(() => {});
        return json({
          branches: [
            "develop",
            "main",
            "feature/very-long-branch-name-for-the-branch-picker",
          ],
          defaultBranch: "develop",
          incomplete: false,
        });
      }
      if (url.pathname === "/api/projects")
        return json({
          projects:
            state === "new-empty"
              ? []
              : state === "branch-bounded"
                ? [project, secondProject]
                : [
                    {
                      ...project,
                      ...(state === "branch-error" || state === "branch-loading"
                        ? { defaultBranch: null }
                        : {}),
                    },
                  ],
        });
      if (url.pathname === "/api/sessions")
        return json({
          userId: fixtureViewer,
          sessions: [],
          archivedCount: 0,
        });
      if (url.pathname === "/api/billing/me" && state === "sidebar-balance") {
        if (balanceMode === "pending")
          return new Promise<Response>((resolve) =>
            pendingBalance.push(resolve),
          );
        return balanceResponse();
      }
      if (url.pathname === "/api/billing/me")
        return json({
          userId: fixtureViewer,
          detectedCurrency: "USD",
          plan: "free",
          planName: "Free",
          creditBalanceCents: 100,
          creditGrantCents: 100,
        });
      if (url.pathname === "/api/models")
        return json({
          models: [
            {
              id: "fixture-model",
              name: "Fixture model",
              provider: "anthropic",
              context_window: 100000,
            },
          ],
          userPlan: { id: "fixture", modelAccess: "all" },
          autoModeEnabled: false,
        });
      if (url.pathname === "/api/settings/preferences")
        return json({
          preferences: {
            defaultModelId: "fixture-model",
            defaultPermissionMode: "ask",
          },
        });
      return json({ error: "Unknown fixture endpoint" }, 503);
    },
    { preconnect: () => {} },
  );
  return function PublicFixture() {
    const reviewQuery = new URLSearchParams({
      reviewFixRunId: "fixture-review",
      reviewChatId: "fixture-review-chat",
      expectedHeadSha: "a".repeat(40),
      findingIndex: "0",
      repoOwner: project.repoOwner!,
      repoName: project.repoName!,
      branch: project.defaultBranch!,
    });
    const initial =
      state === "review-draft-url-prefill"
        ? new URLSearchParams({ prompt: "Fixture URL seed" })
        : state.startsWith("review-draft-")
          ? reviewQuery
          : state === "new-save-child"
            ? new URLSearchParams({ sessionId: "fixture-existing" })
            : state.startsWith("branch")
              ? new URLSearchParams({
                  repoOwner: project.repoOwner!,
                  repoName: project.repoName!,
                })
              : new URLSearchParams();
    const [query, setQuery] = useState(initial);
    const [viewer, setViewer] = useState<string | null>(signedIn.user.id);
    const switchViewer = (next: string | null) => {
      fixtureViewer = next;
      setViewer(next);
    };
    if (state.startsWith("review-draft-")) {
      Object.assign(window, {
        fixtureSwitchReviewViewer: () => switchViewer("fixture-viewer-b"),
        fixtureReturnReviewViewer: () => switchViewer(signedIn.user.id),
        fixtureClearReviewViewer: () => switchViewer(null),
        fixtureLeaveReviewToPrompt: () =>
          setQuery(new URLSearchParams({ prompt: "Fixture URL seed" })),
        fixtureChangeReviewUnrelatedQuery: () =>
          setQuery(
            new URLSearchParams({
              ...Object.fromEntries(reviewQuery),
              ...(state === "review-draft-canonical-equivalent"
                ? { reviewChatId: " fixture-review-chat " }
                : {}),
              prompt: "Explicit URL value",
            }),
          ),
      });
    }
    if (state.startsWith("new-save")) {
      Object.assign(window, {
        fixtureChangeNewChatTarget: () =>
          setQuery(new URLSearchParams({ projectId: "fixture-second" })),
        fixtureReturnNewChatTarget: () => setQuery(initial),
        fixtureSwitchNewChatViewer: () => switchViewer("fixture-viewer-b"),
        fixtureReturnNewChatViewer: () => switchViewer(signedIn.user.id),
        fixtureClearNewChatViewer: () => switchViewer(null),
      });
    }
    const router = useMemo(
      () => ({
        bfcacheId: "fixture-public",
        push(href: string) {
          record("public-navigation", href);
        },
        replace(href: string) {
          record("public-navigation", href);
          setQuery(new URL(href, location.origin).searchParams);
        },
        refresh() {},
        back() {},
        forward() {},
        prefetch() {},
      }),
      [],
    );
    const pathname = publicPage
      ? state.startsWith("landing")
        ? "/"
        : "/login"
      : onboard
        ? "/get-started"
        : "/chats";
    return (
      <AppRouterContext.Provider value={router}>
        <PathnameContext.Provider value={pathname}>
          <SearchParamsContext.Provider value={query}>
            <Providers>
              <SWRConfig
                value={{
                  provider: () => new Map(),
                  shouldRetryOnError: false,
                  revalidateOnFocus: false,
                }}
              >
                {state === "sidebar-balance" && <SidebarBalanceControl />}
                {state.startsWith("landing") ? (
                  <SignedOutHero
                    currency={state === "landing-ngn" ? "NGN" : "USD"}
                  />
                ) : publicPage ? (
                  <LoginShell
                    callbackUrl={
                      state === "login-pricing" ? "/pricing" : "/chats"
                    }
                    isPricingReturn={state === "login-pricing"}
                  />
                ) : onboard ? (
                  <GetStartedFlow />
                ) : (
                  <SidebarProvider defaultOpen={false}>
                    <Sidebar
                      collapsible="offcanvas"
                      className="border-r border-border"
                    >
                      <SidebarContent className="bg-muted/20">
                        <InboxSidebar
                          sessions={[]}
                          customProjects={
                            state === "new-empty" ? [] : [project]
                          }
                          archivedCount={0}
                          sessionsLoading={false}
                          activeSessionId=""
                          pendingSessionId={null}
                          onSessionClick={() =>
                            record("unexpected-open-session")
                          }
                          onSessionPrefetch={() => {}}
                          onArchiveSession={async () =>
                            record("unexpected-archive")
                          }
                          onUnarchiveSession={async () =>
                            record("unexpected-unarchive")
                          }
                          onOpenNewSession={() => {
                            record("sidebar-new");
                            router.replace("/chats");
                          }}
                          onCreateSessionForRepo={() =>
                            record("unexpected-repo")
                          }
                          onCreateSessionFromBranch={() =>
                            record("unexpected-branch")
                          }
                          initialUser={signedIn.user}
                        />
                      </SidebarContent>
                    </Sidebar>
                    <SessionsShellProvider
                      value={{
                        viewerId: viewer,
                        openNewSessionDialog: () => record("unexpected-dialog"),
                        createSession: async (input) => {
                          record("create-session", input);
                          const sequence = ++saveSequence;
                          const result = {
                            session: { id: "fixture-created" },
                            chat: {
                              id:
                                sequence === 1
                                  ? "fixture-chat"
                                  : "fixture-chat-next",
                            },
                            initialMessageAccepted: true,
                          };
                          if (state.startsWith("new-save")) {
                            return new Promise<typeof result>(
                              (resolve, reject) => {
                                pendingSaves.push({
                                  resolve: () => resolve(result),
                                  reject: () =>
                                    reject(
                                      new Error("Fixture save unavailable"),
                                    ),
                                });
                                Object.assign(window, {
                                  fixtureResolveNewChat: () =>
                                    pendingSaves.shift()?.resolve(),
                                  fixtureRejectNewChat: () =>
                                    pendingSaves.shift()?.reject(),
                                });
                              },
                            );
                          }
                          return result;
                        },
                      }}
                    >
                      <div className="h-dvh w-full min-w-0 flex-1">
                        <SessionsIndexShell />
                      </div>
                    </SessionsShellProvider>
                  </SidebarProvider>
                )}
              </SWRConfig>
            </Providers>
          </SearchParamsContext.Provider>
        </PathnameContext.Provider>
      </AppRouterContext.Provider>
    );
  };
}

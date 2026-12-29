import { useMemo, useState } from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathnameContext,
  SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { SWRConfig } from "swr";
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
      if (url.pathname === "/api/auth/info")
        return json(
          publicPage
            ? { user: undefined }
            : {
                ...signedIn,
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
        return json({ sessions: [], archivedCount: 0 });
      if (url.pathname === "/api/billing/me")
        return json({
          userId: signedIn.user.id,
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
    const initial = state.startsWith("branch")
      ? new URLSearchParams({
          repoOwner: project.repoOwner!,
          repoName: project.repoName!,
        })
      : new URLSearchParams();
    const [query, setQuery] = useState(initial);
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
                        openNewSessionDialog: () => record("unexpected-dialog"),
                        createSession: async (input) => {
                          record("create-session", input);
                          return {
                            session: { id: "fixture-created" },
                            chat: { id: "fixture-chat" },
                            initialMessageAccepted: true,
                          };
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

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
import AdminDangerPage from "../../app/settings/admin/danger/page";
import AdminChatsPage from "../../app/settings/admin/chats/page";

const query = new URLSearchParams(location.search);
const state = query.get("state") ?? "ready";
const danger = query.get("screen") === "danger";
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
        value={danger ? "/settings/admin/danger" : "/settings/admin/chats"}
      >
        <SearchParamsContext.Provider value={query}>
          <SettingsShell>
            <AdminLayout>
              {danger ? <AdminDangerPage /> : <AdminChatsPage />}
            </AdminLayout>
          </SettingsShell>
        </SearchParamsContext.Provider>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  </SWRConfig>,
);

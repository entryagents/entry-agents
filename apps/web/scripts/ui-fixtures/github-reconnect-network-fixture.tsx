import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { SWRConfig, useSWRConfig } from "swr";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { GitHubReconnectGate } from "@/components/github-reconnect-gate";
import { useSession } from "@/hooks/use-session";
import { useGitHubConnectionStatus } from "@/hooks/use-github-connection-status";

// Actual client hooks, independently fabricated HTTP at the loopback server.
// Other-page consumer demonstrates auth remains when that page needs it.
function OtherPageAuth() {
  const { isAuthenticated } = useSession();
  return <div id="auth-consumer">{String(isAuthenticated)}</div>;
}
function AccountsStatus() {
  const { reconnectRequired } = useGitHubConnectionStatus();
  return <div id="accounts-consumer">{String(reconnectRequired)}</div>;
}

function IdentityProbe() {
  const { session } = useSession();
  const { mutate } = useSWRConfig();
  useEffect(() => {
    Object.assign(window, {
      fixtureRefreshIdentity: () => mutate("/api/auth/info"),
    });
  }, [mutate]);
  return <div id="viewer" data-id={session?.user?.id ?? ""} />;
}

function Fixture() {
  const initial = new URLSearchParams(location.search).get("path") ?? "/";
  const [pathname, setPathname] = useState(initial);
  const router = {
    bfcacheId: "fixture",
    push: setPathname,
    replace: setPathname,
    refresh() {},
    prefetch() {},
    back() {},
    forward() {},
  };
  return (
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value={pathname}>
        <SWRConfig
          value={{
            provider: () => new Map(),
            shouldRetryOnError: false,
            revalidateOnFocus: false,
            revalidateOnReconnect: false,
          }}
        >
          <div id="path">{pathname}</div>
          <button
            type="button"
            id="chat"
            onClick={() => setPathname("/chats/fixture")}
          >
            Chat
          </button>
          <button
            type="button"
            id="session"
            onClick={() => setPathname("/sessions/fixture")}
          >
            Session
          </button>
          <button
            type="button"
            id="billing"
            onClick={() => setPathname("/settings/billing")}
          >
            Billing
          </button>
          {pathname === "/pricing" && <OtherPageAuth />}
          {pathname === "/settings/accounts" && <AccountsStatus />}
          {new URLSearchParams(location.search).has("identityProbe") && (
            <IdentityProbe />
          )}
          <GitHubReconnectGate />
        </SWRConfig>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  );
}
createRoot(document.querySelector("#root")!).render(<Fixture />);

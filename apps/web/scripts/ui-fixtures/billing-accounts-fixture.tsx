import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { SWRConfig, useSWRConfig } from "swr";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import {
  PathnameContext,
  SearchParamsContext,
} from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import SettingsShell from "../../app/settings/settings-shell";
import BillingPage from "../../app/settings/billing/page";
import AccountsPage from "../../app/settings/accounts/page";
import CallbackPage from "../../app/billing/callback/page";
import { PlansCatalog } from "../../app/pricing/plans-catalog";
import { UpgradeLimitModal } from "@/components/billing/upgrade-limit-modal";
import {
  PLAN_CATALOG,
  ACTIVE_PLAN_IDS,
  resolvePlanNairaPrice,
} from "@/lib/billing/plans";

const query = new URLSearchParams(location.search);
const screen = query.get("screen") ?? "billing";
const state = query.get("state") ?? "active";
const quoteScenario = query.get("quote");
let quoteStatus =
  quoteScenario === "delay" ||
  quoteScenario === "race" ||
  quoteScenario === "balance-race"
    ? "delay"
    : quoteScenario === "error"
      ? "error"
      : "ready";
let quoteAccount = "fixture";
let quoteCurrency: "NGN" | "USD" =
  query.get("currency") === "NGN" ? "NGN" : "USD";
const pendingQuotes: Array<() => void> = [];
let authStatus = "ready";
let monthlyStatus: "ready" | "error" | "wrong-period" | "delay" = "ready";
const pendingMonthly: Array<() => void> = [];
let receiptOverride: string | undefined;
const pendingAuth: Array<() => void> = [];
const currency = query.get("currency") === "NGN" ? "NGN" : "USD";
const paid = state !== "free" && state !== "expired" && state !== "topup-free";
const plan = paid ? PLAN_CATALOG.builder_monthly : PLAN_CATALOG.free;
const date = new Date("2027-02-28T14:30:00Z").toISOString();
const credit = paid
  ? state === "zero" || state === "admin-ended"
    ? 200
    : 800
  : 50;
const usage = plan.usageWindows;
const data = {
  userId: "fixture",
  plan: plan.id,
  planName: plan.name,
  creditGrantCents: plan.creditGrantCents,
  creditBalanceCents: credit,
  planCreditCents: paid
    ? state === "zero" || state === "admin-ended"
      ? 0
      : 600
    : 0,
  topUpBalanceCents: paid ? 200 : 0,
  freeCreditCents: paid ? 0 : 50,
  freeExpiresAt: paid ? null : date,
  giftedCreditCents: 0,
  detectedCurrency: currency,
  expiresAt:
    state === "admin-ended" || state === "elapsed"
      ? "2026-01-01T00:00:00.000Z"
      : paid
        ? date
        : null,
  isAdmin: state === "admin-ended",
  maxConcurrentVms: plan.maxConcurrentVms,
  maxConcurrentVcpus: plan.maxConcurrentVcpus,
  heavyVmAllowed: false,
  usageWindows: usage
    ? {
        mode: "fixed",
        fiveHour: {
          usedCents: 10,
          limitCents: usage.fiveHourLimitCents,
          resetsAt: date,
        },
        weekly: {
          usedCents: 20,
          limitCents: usage.weeklyLimitCents,
          resetsAt: date,
        },
        monthly: {
          usedCents: 30,
          limitCents: usage.monthlyLimitCents,
          resetsAt: date,
        },
      }
    : null,
  sandboxUsage: {
    includedHours: plan.sandboxHoursCap,
    includedSeconds: plan.sandboxHoursCap * 3600,
    usedWeightedSeconds: 1200,
    usedHours: 1 / 3,
    overflowCentsThisCycle: 0,
    billingMode: "included",
    standardOverflowCentsPerHour: 12,
    heavyOverflowCentsPerHour: 24,
    ultraOverflowCentsPerHour: 48,
  },
};
const plans = ACTIVE_PLAN_IDS.map((id) => {
  const p = PLAN_CATALOG[id];
  return {
    ...p,
    priceNgn: resolvePlanNairaPrice(id, p.priceUsdCents),
    deals: [],
    heavyVmAllowed: p.tier === "scale",
    overflowAllowed: p.tier !== "free",
  };
});
const rates = {
  standardCentsPerHour: 12,
  heavyCentsPerHour: 24,
  ultraCentsPerHour: 48,
};
const linked = state !== "free" && state !== "empty";
const identity = (providerId: string) => ({
  id: `fixture-${providerId}`,
  providerId,
  accountId: `fixture-${providerId}`,
  username: "fixture-long-username",
  email: "fixture-long-email-address@fixture.invalid",
  name: "Fixture Long Account Name",
  avatarUrl: null,
  tokenExpired: state === "expired" && providerId === "vercel",
});
const authAccounts = linked
  ? {
      providers: ["github", "google", "vercel"],
      accounts: [identity("github"), identity("google"), identity("vercel")],
    }
  : { providers: ["github"], accounts: [identity("github")] };
const sessions = linked
  ? [
      {
        id: "fixture-current",
        createdAt: date,
        updatedAt: date,
        expiresAt: date,
        ipAddress: "192.0.2.1",
        country: "Fixture country",
        city: "Fixture long city",
        deviceType: "desktop",
        browser: "Fixture Browser",
        os: "Fixture OS",
        isCurrent: true,
      },
      {
        id: "fixture-other",
        createdAt: date,
        updatedAt: date,
        expiresAt: date,
        ipAddress: "192.0.2.2",
        country: "Fixture country",
        city: "Fixture city",
        deviceType: "mobile",
        browser: "Fixture Browser",
        os: "Fixture Mobile OS",
        isCurrent: false,
      },
    ]
  : [];
const calls: Array<{ method: string; url: string }> = [];
let currentState = state;
let expiredReceiptServed = false;
Object.assign(window, {
  fixtureCalls: calls,
  fixtureRecover: () => {
    currentState = "active";
  },
});
window.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET",
      raw = String(input),
      url = new URL(raw, location.origin);
    calls.push({ method, url: url.pathname });
    if (method !== "GET")
      return Response.json(
        { error: "Fixture blocks all mutation requests" },
        { status: 403 },
      );
    if (url.pathname === "/api/auth/info") {
      const snapshot = {
        user: { id: quoteAccount, username: "fixture-long-username" },
        hasGitHub: linked,
        hasGitHubAccount: linked,
        hasGitHubInstallations: linked,
        isAdmin: false,
      };
      if (authStatus === "error")
        return Response.json(
          { error: "Fixture auth unavailable" },
          { status: 503 },
        );
      if (authStatus === "delay")
        return new Promise<Response>((resolve) =>
          pendingAuth.push(() => resolve(Response.json(snapshot))),
        );
      return Response.json(snapshot);
    }
    if (url.pathname === "/api/billing/verify") {
      if (state === "callback-pending")
        return Response.json({ status: "pending", credited: false });
      if (state === "callback-uncredited")
        return Response.json({ status: "success", credited: false });
      if (state === "callback-failed")
        return Response.json({ status: "failed", credited: false });
      if (state === "callback-error")
        return Response.json({ error: "Fixture unavailable" }, { status: 503 });
      return Response.json({
        status: "success",
        credited: true,
        kind: "topup",
        amountCents: 500,
        creditBalanceCents: 800,
      });
    }
    if (currentState === "loading") return new Promise<Response>(() => {});
    if (currentState === "error")
      return Response.json({ error: "Fixture unavailable" }, { status: 503 });
    if (url.pathname === "/api/billing/monthly") {
      if (monthlyStatus === "error") {
        return Response.json(
          { error: "Monthly fixture unavailable" },
          { status: 503 },
        );
      }
      const now = new Date();
      const month =
        now.getUTCMonth() - (monthlyStatus === "wrong-period" ? 1 : 0);
      const receipt = {
        userId: quoteAccount,
        start: new Date(Date.UTC(now.getUTCFullYear(), month, 1)).toISOString(),
        end: new Date(
          Date.UTC(now.getUTCFullYear(), month + 1, 1),
        ).toISOString(),
        modelDebitCents: 123,
        sandboxDebitCents: 24,
      };
      if (monthlyStatus === "delay") {
        monthlyStatus = "ready";
        return new Promise<Response>((resolve) =>
          pendingMonthly.push(() => resolve(Response.json(receipt))),
        );
      }
      return Response.json(receipt);
    }
    if (url.pathname === "/api/billing/me") {
      const elapsedReplacement = state === "elapsed" && expiredReceiptServed;
      if (state === "elapsed") expiredReceiptServed = true;
      const snapshot = {
        ...data,
        userId: receiptOverride ?? quoteAccount,
        detectedCurrency: quoteCurrency,
        ...(state === "expired-credit" && currentState === "expired-credit"
          ? {
              giftedCreditCents: 50,
              giftedExpiresAt: "2026-01-01T00:00:00.000Z",
              creditBalanceCents: credit + 50,
            }
          : {}),
        ...(elapsedReplacement
          ? {
              plan: "free",
              planName: "Free",
              expiresAt: null,
              planCreditCents: 0,
              creditBalanceCents: 200,
              creditGrantCents: 50,
              topUpBalanceCents: 200,
              usageWindows: null,
              maxConcurrentVms: PLAN_CATALOG.free.maxConcurrentVms,
              maxConcurrentVcpus: PLAN_CATALOG.free.maxConcurrentVcpus,
              heavyVmAllowed: false,
              sandboxUsage: {
                ...data.sandboxUsage,
                includedHours: PLAN_CATALOG.free.sandboxHoursCap,
                includedSeconds: PLAN_CATALOG.free.sandboxHoursCap * 3600,
                overflowCentsThisCycle: 0,
                billingMode: "included",
              },
            }
          : {}),
        ...(quoteScenario?.startsWith("balance") &&
        (receiptOverride ?? quoteAccount) === "fixture-next"
          ? {
              creditBalanceCents: 222,
              planCreditCents: 222,
              topUpBalanceCents: 0,
            }
          : {}),
      };
      if (quoteScenario && quoteStatus === "error") {
        return Response.json(
          { error: "Fixture quote unavailable" },
          { status: 503 },
        );
      }
      if (quoteScenario && quoteStatus === "delay") {
        return new Promise<Response>((resolve) =>
          pendingQuotes.push(() => resolve(Response.json(snapshot))),
        );
      }
      return Response.json(snapshot);
    }
    if (url.pathname === "/api/billing/plans")
      return Response.json({ plans, overflowRates: rates });
    if (url.pathname === "/api/auth/accounts")
      return Response.json(authAccounts);
    if (url.pathname === "/api/settings/sessions")
      return Response.json({ sessions });
    if (url.pathname === "/api/github/connection-status")
      return Response.json({
        userId: quoteAccount,
        status: "connected",
        reason: null,
        hasInstallations: true,
        syncedInstallationsCount: 1,
      });
    if (url.pathname === "/api/github/orgs/install-status")
      return Response.json({
        user: {
          githubId: 123,
          login: "fixture-long-github-name",
          avatarUrl: "",
        },
        personalInstallStatus: "installed",
        personalInstallationUrl: "https://fixture.invalid",
        personalRepositorySelection: "selected",
        orgs: [
          {
            githubId: 456,
            login: "fixture-long-org-name",
            avatarUrl: "",
            installStatus: "installed",
            installationId: 789,
            installationUrl: "https://fixture.invalid",
            repositorySelection: "all",
          },
        ],
        tokenExpired: false,
      });
    return Response.json(
      { error: "Unmocked fixture endpoint" },
      { status: 404 },
    );
  },
  { preconnect: () => {} },
);
function RevalidationControl() {
  const { mutate } = useSWRConfig();
  useEffect(() => {
    Object.assign(window, {
      fixtureReleaseQuote: () => {
        quoteStatus = "ready";
        for (const resolve of pendingQuotes.splice(0)) resolve();
      },
      fixtureReleaseNextQuote: () => {
        pendingQuotes.shift()?.();
      },
      fixtureRecoverQuote: () => {
        quoteStatus = "ready";
      },
      fixtureStartAuthSwitch: () => {
        quoteAccount = "fixture-next";
        quoteCurrency = quoteCurrency === "NGN" ? "USD" : "NGN";
        quoteStatus = "delay";
        authStatus = "delay";
        void mutate("/api/auth/info").catch(() => {});
      },
      fixtureReleaseAuth: () => {
        authStatus = "ready";
        for (const resolve of pendingAuth.splice(0)) resolve();
      },
      fixtureInjectWrongBillingReceipt: async () => {
        receiptOverride = "fixture-next";
        await mutate(["/api/billing/me", quoteAccount]).catch(() => {});
      },
      fixtureRecoverBillingReceipt: () => {
        receiptOverride = undefined;
      },
      fixtureFailAuthRefresh: async () => {
        authStatus = "error";
        await mutate("/api/auth/info").catch(() => {});
      },
      fixtureRecoverAuth: () => {
        authStatus = "ready";
      },
      fixtureSetMonthlyStatus: (next: typeof monthlyStatus) => {
        monthlyStatus = next;
      },
      fixtureMonthlyPending: () => pendingMonthly.length,
      fixtureReleaseMonthly: () => {
        for (const resolve of pendingMonthly.splice(0)) resolve();
      },
      fixtureRevalidateMonthly: async () => {
        const now = new Date();
        const month = new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
        ).toISOString();
        await mutate(["/api/billing/monthly", quoteAccount, month]).catch(
          () => {},
        );
      },
      fixtureSwitchQuoteAccount: async () => {
        quoteAccount = "fixture-next";
        quoteCurrency = quoteCurrency === "NGN" ? "USD" : "NGN";
        quoteStatus = "delay";
        await mutate("/api/auth/info");
      },
      fixtureRefresh: async (next: string, key: string) => {
        currentState = next;
        try {
          await mutate(key === "/api/billing/me" ? [key, quoteAccount] : key);
        } catch {
          /* injected failure */
        }
      },
    });
  }, [mutate]);
  return null;
}
function Fixture() {
  const [open, setOpen] = useState(true);
  const path =
    screen === "accounts"
      ? "/settings/accounts"
      : screen === "billing"
        ? "/settings/billing"
        : screen === "pricing"
          ? "/pricing"
          : screen === "callback"
            ? "/billing/callback"
            : "/";
  if (query.get("theme") === "dark")
    document.documentElement.classList.add("dark");
  const noop = () => {};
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
          push: noop,
          replace: noop,
          prefetch: noop,
          refresh: noop,
          back: noop,
          forward: noop,
          bfcacheId: "billing-fixture",
        }}
      >
        <PathnameContext.Provider value={path}>
          <SearchParamsContext.Provider value={query}>
            {screen === "billing" ? (
              <SettingsShell>
                <BillingPage />
              </SettingsShell>
            ) : screen === "accounts" ? (
              <SettingsShell>
                <AccountsPage />
              </SettingsShell>
            ) : screen === "pricing" ? (
              <PlansCatalog
                initialPlans={plans}
                initialCurrency={currency}
                initialOverflowRates={rates}
              />
            ) : screen === "callback" ? (
              <CallbackPage />
            ) : (
              <UpgradeLimitModal
                open={open}
                reason={
                  state === "heavy"
                    ? "scale_heavy_vm"
                    : state === "free"
                      ? "free_daily_limit"
                      : "sprint_weekly_or_vm_limit"
                }
                errorCode={
                  state === "zero"
                    ? "PLAN_BALANCE_EXHAUSTED"
                    : state === "heavy"
                      ? "SCALE_REQUIRED_FOR_HEAVY_VM"
                      : state === "free"
                        ? "FREE_DAILY_LIMIT_REACHED"
                        : "PLAN_WINDOW_LIMIT_REACHED"
                }
                onClose={() => setOpen(false)}
              />
            )}
          </SearchParamsContext.Provider>
        </PathnameContext.Provider>
      </AppRouterContext.Provider>
    </SWRConfig>
  );
}
createRoot(document.querySelector("#root")!).render(<Fixture />);

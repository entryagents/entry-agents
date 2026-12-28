"use client";

import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  Lock,
  Search,
  Users,
} from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useMemo, useState } from "react";
import useSWR from "swr";
import { ToolkitBrandIcon } from "@/components/toolkit-icons";
import type {
  ComposioConnectedAccountSummary,
  ComposioToolkitCatalogItem,
} from "@/lib/composio/client";
import { fetcher } from "@/lib/swr";
import { ComposioToolkitDrawer } from "./composio-toolkit-drawer";

interface ComposioToolkitsResponse {
  configured: boolean;
  toolkits: ComposioToolkitCatalogItem[];
  connectedCount: number;
  categoryCounts?: Record<string, number>;
  sharedAccounts: ComposioConnectedAccountSummary[];
  planRestricted: boolean;
  upgradeReason?: string | null;
  error?: string;
}

const CATEGORIES = [
  "All",
  "Connected",
  "Engineering",
  "Communication",
  "Productivity",
  "Design",
  "CRM",
  "Analytics",
] as const;

export function ComposioToolkitsSectionSkeleton() {
  return (
    <div className="space-y-4">
      <div className="h-9 w-full max-w-sm rounded-lg bg-muted/40" />
      <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border/70 bg-border/60 md:grid-cols-2">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="h-[72px] bg-background" />
        ))}
      </div>
    </div>
  );
}

export function ComposioToolkitsSection() {
  const searchParams = useSearchParams();
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<string>("All");
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);

  const callbackBanner = useMemo(() => {
    const status = searchParams.get("composio");
    const toolkit = searchParams.get("toolkit");
    const reason = searchParams.get("reason");
    if (status === "connected") {
      return {
        type: "success" as const,
        message: `${toolkit ? toolkit.charAt(0).toUpperCase() + toolkit.slice(1) : "Integration"} connected and ready`,
      };
    }
    if (status === "error") {
      return {
        type: "error" as const,
        message: reason || "OAuth connection did not complete",
      };
    }
    return null;
  }, [searchParams]);

  const queryUrl = useMemo(() => {
    const params = new URLSearchParams();
    if (search.trim()) params.set("q", search.trim());
    if (category !== "All") params.set("category", category);
    return `/api/composio/toolkits?${params.toString()}`;
  }, [search, category]);

  const { data, error, isLoading, isValidating, mutate } =
    useSWR<ComposioToolkitsResponse>(queryUrl, fetcher);
  // A failed response or stale query must not become an empty catalog or
  // enable connection commands. Never infer entitlement from missing data.
  const snapshot =
    !error &&
    !isLoading &&
    data &&
    typeof data.configured === "boolean" &&
    typeof data.planRestricted === "boolean" &&
    typeof data.connectedCount === "number" &&
    Array.isArray(data.toolkits) &&
    Array.isArray(data.sharedAccounts)
      ? data
      : undefined;
  const canConnect =
    snapshot?.configured === true && snapshot.planRestricted === false;
  const toolkits = useMemo(
    () => snapshot?.toolkits ?? [],
    [snapshot?.toolkits],
  );
  const sharedAccounts = useMemo(
    () => snapshot?.sharedAccounts ?? [],
    [snapshot?.sharedAccounts],
  );
  const selectedToolkit = useMemo(
    () => toolkits.find((t) => t.slug === selectedSlug) ?? null,
    [toolkits, selectedSlug],
  );

  async function handleConnect(
    slug: string,
    options?: { alias?: string; accountType?: "PRIVATE" | "SHARED" },
  ) {
    if (!canConnect) return;
    setBusySlug(slug);
    setFeedback(null);
    try {
      const res = await fetch("/api/composio/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "connect",
          toolkit: slug,
          alias: options?.alias?.trim() || null,
          accountType: options?.accountType ?? "PRIVATE",
          allowMultiple: true,
        }),
      });
      const payload = (await res.json()) as {
        redirectUrl?: string;
        error?: string;
      };
      if (!res.ok || !payload.redirectUrl) {
        setFeedback({
          type: "error",
          message: payload.error || `Failed to connect ${slug}`,
        });
        return;
      }
      window.location.assign(payload.redirectUrl);
    } catch {
      setFeedback({
        type: "error",
        message: "Network error while starting OAuth connection",
      });
    } finally {
      setBusySlug(null);
    }
  }

  async function handleReconnect(connectedAccountId: string) {
    if (!canConnect) return;
    setBusyAccountId(connectedAccountId);
    setFeedback(null);
    try {
      const res = await fetch("/api/composio/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "reconnect",
          connectedAccountId,
        }),
      });
      const payload = (await res.json()) as {
        redirectUrl?: string | null;
        error?: string;
      };
      if (!res.ok) {
        setFeedback({
          type: "error",
          message: payload.error || "Failed to reconnect account",
        });
        return;
      }
      if (payload.redirectUrl) {
        window.location.assign(payload.redirectUrl);
        return;
      }
      setFeedback({
        type: "success",
        message: "Credentials refreshed",
      });
      await mutate();
    } finally {
      setBusyAccountId(null);
    }
  }

  async function handleSetDefault(connectedAccountId: string) {
    setBusyAccountId(connectedAccountId);
    setFeedback(null);
    try {
      const res = await fetch("/api/composio/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_default",
          connectedAccountId,
        }),
      });
      if (res.ok) {
        setFeedback({
          type: "success",
          message: "Default account updated",
        });
        await mutate();
      }
    } finally {
      setBusyAccountId(null);
    }
  }

  async function handleDisconnect(connectedAccountId: string) {
    setBusyAccountId(connectedAccountId);
    setFeedback(null);
    try {
      const res = await fetch(
        `/api/composio/connect?connectedAccountId=${encodeURIComponent(connectedAccountId)}`,
        { method: "DELETE" },
      );
      if (res.ok) {
        setFeedback({
          type: "success",
          message: "Integration disconnected and revoked",
        });
        await mutate();
      } else {
        const err = (await res.json()) as { error?: string };
        setFeedback({
          type: "error",
          message: err.error || "Could not disconnect integration",
        });
      }
    } finally {
      setBusyAccountId(null);
    }
  }

  async function handleGrantSharedAccess(
    connectedAccountId: string,
    granteeUserId: string,
  ): Promise<boolean> {
    setBusyAccountId(connectedAccountId);
    setFeedback(null);
    try {
      const res = await fetch("/api/composio/shared", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "grant",
          connectedAccountId,
          targetUserId: granteeUserId,
        }),
      });
      if (res.ok) {
        setFeedback({
          type: "success",
          message: "Shared access granted",
        });
        await mutate();
        return true;
      }
      const err = (await res.json()) as { error?: string };
      setFeedback({
        type: "error",
        message: err.error || "Failed to grant shared access",
      });
      return false;
    } finally {
      setBusyAccountId(null);
    }
  }

  const activeBanner = feedback ?? callbackBanner;

  return (
    <section className="space-y-4">
      {activeBanner ? (
        <div
          role="status"
          className={`flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-xs ${
            activeBanner.type === "success"
              ? "border-emerald-500/30 bg-emerald-500/8 text-emerald-700 dark:text-emerald-300"
              : "border-destructive/30 bg-destructive/8 text-destructive"
          }`}
        >
          {activeBanner.type === "success" ? (
            <CheckCircle2 className="size-3.5 shrink-0" strokeWidth={1.5} />
          ) : (
            <AlertCircle className="size-3.5 shrink-0" strokeWidth={1.5} />
          )}
          <span className="min-w-0 flex-1">{activeBanner.message}</span>
        </div>
      ) : null}

      {snapshot?.planRestricted ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 bg-card/50 px-4 py-3 text-xs">
          <div className="flex items-center gap-2 text-muted-foreground">
            <Lock className="size-3.5 shrink-0" strokeWidth={1.5} />
            <span>
              {snapshot.upgradeReason ||
                "External app integrations require a paid plan."}
            </span>
          </div>
          <Link
            href="/pricing"
            className="inline-flex h-7 items-center rounded-md bg-foreground px-3 text-xs font-medium text-background transition-opacity hover:opacity-90"
          >
            View plans
          </Link>
        </div>
      ) : null}

      {/* Search + Category filter bar */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="relative w-full sm:max-w-xs">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
              strokeWidth={1.5}
            />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search integrations"
              placeholder="Search integrations…"
              className="h-9 w-full rounded-lg border border-border/70 bg-background pl-9 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-foreground/40 focus:outline-none"
            />
          </div>
          {typeof snapshot?.connectedCount === "number" ? (
            <span className="font-mono text-xs tabular-nums text-muted-foreground">
              {snapshot.connectedCount} connected
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
          {CATEGORIES.map((cat) => {
            const active = category === cat;
            const count = snapshot?.categoryCounts?.[cat];
            return (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                aria-pressed={active}
                className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors duration-150 ${
                  active
                    ? "bg-foreground text-background"
                    : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                }`}
              >
                <span>{cat}</span>
                {typeof count === "number" ? (
                  <span
                    className={`font-mono text-[11px] tabular-nums ${
                      active ? "opacity-75" : "text-muted-foreground/70"
                    }`}
                  >
                    {count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      {snapshot && !snapshot.configured ? (
        <div
          role="status"
          className="rounded-lg border border-border/70 px-3 py-2 text-xs text-muted-foreground"
        >
          Connections unavailable
        </div>
      ) : null}
      {/* Crisp 2-column hairline directory */}
      {!snapshot ? (
        <div className="flex min-h-16 items-center justify-between gap-2 rounded-xl border border-border/70 px-3 py-3 text-xs text-muted-foreground">
          {isLoading && !error ? (
            <span role="status">Loading integrations…</span>
          ) : (
            <>
              <span role="alert">Integrations unavailable</span>
              <button
                type="button"
                disabled={isValidating}
                onClick={() => void mutate()}
                className="inline-flex h-7 items-center rounded-md border border-border/70 px-2.5 font-medium text-foreground hover:bg-muted disabled:opacity-50"
              >
                Retry
              </button>
            </>
          )}
        </div>
      ) : toolkits.length === 0 ? (
        <div className="rounded-xl border border-border/70 py-12 text-center text-xs text-muted-foreground">
          No integrations match your filter
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border/70 bg-border/60 md:grid-cols-2">
          {toolkits.map((tk) => {
            const isConnected = tk.accounts.length > 0;
            const isActive = tk.status.toUpperCase() === "ACTIVE";
            const isBusy = busySlug === tk.slug;

            return (
              <div
                key={tk.slug}
                className="group flex items-center justify-between gap-2 bg-background px-4 py-3.5 transition-colors duration-150 hover:bg-muted/25"
              >
                <button
                  type="button"
                  onClick={() => setSelectedSlug(tk.slug)}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
                >
                  <span className="relative flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-card">
                    <ToolkitBrandIcon
                      slug={tk.slug}
                      logo={tk.logo}
                      className="size-4"
                    />
                    {isConnected ? (
                      <span
                        className={`absolute -right-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background ${
                          isActive ? "bg-emerald-500" : "bg-amber-500"
                        }`}
                        aria-hidden="true"
                      />
                    ) : null}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {tk.name}
                      </span>
                      {isConnected ? (
                        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                          {tk.accounts.length > 1
                            ? `${tk.accounts.length} accts`
                            : isActive
                              ? "Connected"
                              : tk.status.toLowerCase()}
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                      {tk.description}
                    </span>
                  </span>
                </button>

                <div className="flex shrink-0 items-center gap-1.5">
                  {!isConnected && canConnect ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleConnect(tk.slug)}
                      className="inline-flex h-7 items-center rounded-md border border-border/70 bg-card px-2.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted disabled:opacity-50"
                    >
                      {isBusy ? "Connecting" : "Connect"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    aria-label={`Inspect ${tk.name} tools`}
                    onClick={() => setSelectedSlug(tk.slug)}
                    className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-1"
                  >
                    <ChevronRight
                      className="size-4 transition-transform duration-150 group-hover:translate-x-0.5"
                      strokeWidth={1.5}
                      aria-hidden="true"
                    />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Shared connections */}
      {sharedAccounts.length > 0 ? (
        <div className="space-y-2.5 border-t border-border/60 pt-4">
          <div className="flex items-center gap-2">
            <Users
              className="size-3.5 text-muted-foreground"
              strokeWidth={1.5}
            />
            <h3 className="text-xs font-medium text-foreground">
              Shared with you
            </h3>
          </div>
          <div className="divide-y divide-border/60 rounded-xl border border-border/70">
            {sharedAccounts.map((shared) => (
              <div
                key={shared.connectedAccountId}
                className="flex items-center justify-between gap-2 px-4 py-2.5 text-xs"
              >
                <div className="min-w-0">
                  <span className="font-medium capitalize text-foreground">
                    {shared.toolkitSlug}
                  </span>
                  {shared.alias ? (
                    <span className="ml-2 text-muted-foreground">
                      {shared.alias}
                    </span>
                  ) : null}
                </div>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {shared.status.toLowerCase()}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <ComposioToolkitDrawer
        toolkit={selectedToolkit}
        open={Boolean(selectedToolkit)}
        onOpenChange={(open) => {
          if (!open) setSelectedSlug(null);
        }}
        planRestricted={snapshot?.planRestricted !== false}
        connectionUnavailable={snapshot?.configured !== true}
        busySlug={busySlug}
        busyAccountId={busyAccountId}
        onConnect={handleConnect}
        onReconnect={handleReconnect}
        onSetDefault={handleSetDefault}
        onDisconnect={handleDisconnect}
        onGrantSharedAccess={handleGrantSharedAccess}
      />
    </section>
  );
}

"use client";

import {
  AlertCircle,
  ExternalLink,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Share2,
  Star,
  Trash2,
  Users,
  Wrench,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ToolkitBrandIcon } from "@/components/toolkit-icons";
import type {
  ComposioToolkitCatalogItem,
  ComposioToolkitToolSummary,
} from "@/lib/composio/client";

export interface ComposioToolkitDrawerProps {
  toolkit: ComposioToolkitCatalogItem | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  planRestricted: boolean;
  connectionUnavailable: boolean;
  busySlug: string | null;
  busyAccountId: string | null;
  onConnect: (
    slug: string,
    options?: { alias?: string; accountType?: "PRIVATE" | "SHARED" },
  ) => Promise<void>;
  onReconnect: (connectedAccountId: string) => Promise<void>;
  onSetDefault: (connectedAccountId: string) => Promise<void>;
  onDisconnect: (connectedAccountId: string) => Promise<void>;
  onGrantSharedAccess: (
    connectedAccountId: string,
    granteeUserId: string,
  ) => Promise<boolean>;
}

export function ComposioToolkitDrawer({
  toolkit,
  open,
  onOpenChange,
  planRestricted,
  connectionUnavailable,
  busySlug,
  busyAccountId,
  onConnect,
  onReconnect,
  onSetDefault,
  onDisconnect,
  onGrantSharedAccess,
}: ComposioToolkitDrawerProps) {
  const [tools, setTools] = useState<ComposioToolkitToolSummary[]>([]);
  const [loadingTools, setLoadingTools] = useState(false);
  const [toolQuery, setToolQuery] = useState("");
  const [showAddAccount, setShowAddAccount] = useState(false);
  const [alias, setAlias] = useState("");
  const [accountType, setAccountType] = useState<"PRIVATE" | "SHARED">(
    "PRIVATE",
  );
  const [sharingAccountId, setSharingAccountId] = useState<string | null>(null);
  const [granteeUserId, setGranteeUserId] = useState("");

  useEffect(() => {
    if (!open || !toolkit) return;
    let cancelled = false;
    setLoadingTools(true);
    setToolQuery("");
    setShowAddAccount(false);
    setSharingAccountId(null);

    fetch(`/api/composio/toolkits/${encodeURIComponent(toolkit.slug)}/tools`)
      .then(
        (r) => r.json() as Promise<{ tools?: ComposioToolkitToolSummary[] }>,
      )
      .then((payload) => {
        if (!cancelled) {
          setTools(Array.isArray(payload.tools) ? payload.tools : []);
        }
      })
      .catch(() => {
        if (!cancelled) setTools([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingTools(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, toolkit]);

  const filteredTools = useMemo(() => {
    const q = toolQuery.trim().toLowerCase();
    if (!q) return tools;
    return tools.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.slug.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q),
    );
  }, [tools, toolQuery]);

  if (!toolkit) return null;

  const isBusy = busySlug === toolkit.slug;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl">
        {/* Header */}
        <DialogHeader className="border-b border-border/70 px-5 py-4 text-left">
          <div className="flex items-start justify-between gap-3 pr-6">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-card">
                <ToolkitBrandIcon
                  slug={toolkit.slug}
                  logo={toolkit.logo}
                  className="size-5"
                />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <DialogTitle className="truncate text-sm font-semibold text-foreground">
                    {toolkit.name}
                  </DialogTitle>
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">
                    {toolkit.category}
                  </span>
                </div>
                <DialogDescription className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                  {toolkit.description}
                </DialogDescription>
              </div>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            {toolkit.accounts.length === 0 ? (
              <button
                type="button"
                disabled={isBusy || planRestricted || connectionUnavailable}
                onClick={() => void onConnect(toolkit.slug)}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {connectionUnavailable ? (
                  <span>Connection unavailable</span>
                ) : planRestricted ? (
                  <>
                    <Lock className="size-3.5" strokeWidth={1.5} />
                    <span>Upgrade to connect</span>
                  </>
                ) : isBusy ? (
                  <>
                    <Loader2 className="size-3.5 animate-spin" />
                    <span>Connecting</span>
                  </>
                ) : (
                  <>
                    <span>Connect {toolkit.name}</span>
                    <ExternalLink className="size-3" strokeWidth={1.5} />
                  </>
                )}
              </button>
            ) : (
              <button
                type="button"
                disabled={isBusy || planRestricted || connectionUnavailable}
                onClick={() => {
                  setShowAddAccount((v) => !v);
                  setAlias("");
                  setAccountType("PRIVATE");
                }}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-card px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
              >
                <Plus className="size-3.5" strokeWidth={1.5} />
                <span>Add another account</span>
              </button>
            )}
          </div>

          {showAddAccount ? (
            <div className="mt-3 space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3">
              <input
                type="text"
                value={alias}
                onChange={(e) => setAlias(e.target.value)}
                placeholder={`Label (e.g. Work ${toolkit.name})`}
                className="h-8 w-full rounded-md border border-border/70 bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
              />
              <div className="flex items-center justify-between gap-2">
                <select
                  value={accountType}
                  onChange={(e) =>
                    setAccountType(
                      e.target.value === "SHARED" ? "SHARED" : "PRIVATE",
                    )
                  }
                  aria-label="Account visibility"
                  className="h-8 rounded-md border border-border/70 bg-background px-2 text-xs text-foreground"
                >
                  <option value="PRIVATE">Private (only you)</option>
                  <option value="SHARED">Shared (authorized team)</option>
                </select>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setShowAddAccount(false)}
                    className="h-8 rounded-md px-2.5 text-xs text-muted-foreground hover:text-foreground"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={isBusy || planRestricted || connectionUnavailable}
                    onClick={() =>
                      void onConnect(toolkit.slug, { alias, accountType })
                    }
                    className="h-8 rounded-md bg-foreground px-3 text-xs font-medium text-background hover:opacity-90 disabled:opacity-50"
                  >
                    Continue
                  </button>
                </div>
              </div>
            </div>
          ) : null}
        </DialogHeader>

        {/* Scrollable body: Connected accounts + Live tools */}
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {toolkit.accounts.length > 0 ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-medium text-foreground">
                  Connected accounts
                </h4>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {toolkit.accounts.length}
                </span>
              </div>
              <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-card/40">
                {toolkit.accounts.map((acc) => {
                  const accBusy = busyAccountId === acc.connectedAccountId;
                  const isSharing = sharingAccountId === acc.connectedAccountId;
                  const isActive = acc.status.toUpperCase() === "ACTIVE";
                  const needsReconnect =
                    acc.status === "EXPIRED" ||
                    acc.status === "FAILED" ||
                    acc.status === "INACTIVE";

                  return (
                    <div
                      key={acc.connectedAccountId}
                      className="space-y-2 px-3 py-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className={`size-2 shrink-0 rounded-full ${
                              isActive
                                ? "bg-emerald-500"
                                : needsReconnect
                                  ? "bg-amber-500"
                                  : "bg-muted-foreground/50"
                            }`}
                            aria-hidden="true"
                          />
                          <span className="truncate text-xs font-medium text-foreground">
                            {acc.alias || acc.connectedAccountId.slice(0, 14)}
                          </span>
                          {acc.isDefault ? (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                              Default
                            </span>
                          ) : null}
                          {acc.accountType === "SHARED" ? (
                            <span className="inline-flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                              <Users className="size-2.5" strokeWidth={1.5} />
                              Shared
                            </span>
                          ) : null}
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          {!acc.isDefault && isActive ? (
                            <button
                              type="button"
                              disabled={accBusy}
                              onClick={() =>
                                void onSetDefault(acc.connectedAccountId)
                              }
                              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
                            >
                              <Star className="size-3" strokeWidth={1.5} />
                              <span>Default</span>
                            </button>
                          ) : null}
                          {needsReconnect ? (
                            <button
                              type="button"
                              disabled={
                                accBusy ||
                                planRestricted ||
                                connectionUnavailable
                              }
                              onClick={() =>
                                void onReconnect(acc.connectedAccountId)
                              }
                              className="inline-flex h-7 items-center gap-1 rounded-md border border-border/70 px-2 text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
                            >
                              <RefreshCw className="size-3" strokeWidth={1.5} />
                              <span>Reconnect</span>
                            </button>
                          ) : null}
                          {acc.accountType === "SHARED" ? (
                            <button
                              type="button"
                              onClick={() =>
                                setSharingAccountId(
                                  isSharing ? null : acc.connectedAccountId,
                                )
                              }
                              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                            >
                              <Share2 className="size-3" strokeWidth={1.5} />
                              <span>Share</span>
                            </button>
                          ) : null}
                          <button
                            type="button"
                            disabled={accBusy}
                            onClick={() =>
                              void onDisconnect(acc.connectedAccountId)
                            }
                            className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                          >
                            {accBusy ? (
                              <Loader2 className="size-3 animate-spin" />
                            ) : (
                              <Trash2 className="size-3" strokeWidth={1.5} />
                            )}
                            <span>Disconnect</span>
                          </button>
                        </div>
                      </div>

                      {isSharing ? (
                        <div className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={granteeUserId}
                            onChange={(e) => setGranteeUserId(e.target.value)}
                            placeholder="Authorize Entry user ID"
                            className="h-7 flex-1 rounded-md border border-border/70 bg-background px-2 text-xs text-foreground"
                          />
                          <button
                            type="button"
                            disabled={accBusy || !granteeUserId.trim()}
                            onClick={async () => {
                              const ok = await onGrantSharedAccess(
                                acc.connectedAccountId,
                                granteeUserId.trim(),
                              );
                              if (ok) {
                                setGranteeUserId("");
                                setSharingAccountId(null);
                              }
                            }}
                            className="h-7 rounded-md bg-foreground px-2.5 text-xs font-medium text-background disabled:opacity-50"
                          >
                            Grant
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* Available Tools */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Wrench
                  className="size-3.5 text-muted-foreground"
                  strokeWidth={1.5}
                />
                <h4 className="text-xs font-medium text-foreground">
                  Available tools
                </h4>
              </div>
              {!loadingTools ? (
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {filteredTools.length}
                  {toolQuery.trim() ? ` / ${tools.length}` : ""}
                </span>
              ) : null}
            </div>

            {tools.length > 6 ? (
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                  strokeWidth={1.5}
                />
                <input
                  type="text"
                  value={toolQuery}
                  onChange={(e) => setToolQuery(e.target.value)}
                  placeholder={`Filter ${toolkit.name} tools…`}
                  className="h-8 w-full rounded-lg border border-border/70 bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-foreground/40 focus:outline-none"
                />
              </div>
            ) : null}

            {loadingTools ? (
              <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                <span>Loading tools</span>
              </div>
            ) : filteredTools.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-1 rounded-lg border border-border/60 py-8 text-center text-xs text-muted-foreground">
                <AlertCircle className="size-4 opacity-60" strokeWidth={1.5} />
                <span>
                  {toolQuery.trim()
                    ? "No matching tools"
                    : "Tool list unavailable right now"}
                </span>
              </div>
            ) : (
              <div className="divide-y divide-border/50 rounded-lg border border-border/70">
                {filteredTools.map((tool) => (
                  <div key={tool.slug} className="space-y-1 px-3 py-2.5">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                      <span className="text-xs font-medium text-foreground">
                        {tool.name}
                      </span>
                      <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {tool.slug}
                      </code>
                    </div>
                    {tool.description ? (
                      <p className="line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
                        {tool.description}
                      </p>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

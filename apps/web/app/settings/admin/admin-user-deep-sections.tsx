"use client";

import { isPurchasedExpirySentinel } from "./purchased-credit-display";
import {
  Clock,
  Download,
  Globe,
  KeyRound,
  Laptop,
  LogOut,
  MessageSquare,
  Receipt,
  ShieldAlert,
  Smartphone,
  Wallet,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { AdminUserDeepTelemetry } from "@/lib/db/admin-user-deep-telemetry";
import { formatUsdCents } from "@/lib/format-usd";
import { AdminChatTranscriptDialog } from "./components/admin-chat-transcript-dialog";

function formatShortDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function parseUserAgent(ua: string | null): {
  device: "Mobile" | "Tablet" | "Desktop";
  browser: string;
  os: string;
} {
  const raw = typeof ua === "string" ? ua : "";
  const lower = raw.toLowerCase();
  const device = /ipad|tablet/.test(lower)
    ? "Tablet"
    : /iphone|android.*mobile|mobile/.test(lower)
      ? "Mobile"
      : "Desktop";

  const browser = lower.includes("edg/")
    ? "Edge"
    : lower.includes("firefox/")
      ? "Firefox"
      : lower.includes("chrome/") && !lower.includes("chromium")
        ? "Chrome"
        : lower.includes("safari/") && !lower.includes("chrome/")
          ? "Safari"
          : raw
            ? "Other"
            : "Unknown";

  const os =
    lower.includes("iphone") || lower.includes("ipad")
      ? "iOS"
      : lower.includes("android")
        ? "Android"
        : lower.includes("mac os") || lower.includes("macintosh")
          ? "macOS"
          : lower.includes("windows")
            ? "Windows"
            : lower.includes("linux")
              ? "Linux"
              : "Unknown";

  return { device, browser, os };
}

export function UserCreditLotsCard({ deep }: { deep: AdminUserDeepTelemetry }) {
  const active = deep.creditLots.filter(
    (lot) => !lot.expired && lot.remainingCents > 0,
  );
  const historical = deep.creditLots.filter(
    (lot) => lot.expired || lot.remainingCents <= 0,
  );
  const eligibleRecorded = active.reduce(
    (sum, lot) => sum + lot.remainingCents,
    0,
  );
  const expiredPending = historical
    .filter((lot) => lot.expired)
    .reduce((sum, lot) => sum + Math.max(0, lot.remainingCents), 0);
  const renderLots = (lots: typeof deep.creditLots) => (
    <div className="overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Grant</TableHead>
            <TableHead className="text-right">Eligible</TableHead>
            <TableHead className="text-right">Recorded</TableHead>
            <TableHead className="text-right">Expires</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {lots.map((lot) => (
            <TableRow key={lot.id}>
              <TableCell className="font-medium capitalize">
                {lot.kind}
                <span className="block text-xs font-normal text-muted-foreground">
                  {lot.expired
                    ? "Expired"
                    : lot.remainingCents <= 0
                      ? "Spent"
                      : "Active"}
                </span>
              </TableCell>
              <TableCell className="text-right font-mono tabular-nums">
                {formatUsdCents(lot.expired ? 0 : lot.remainingCents)}
              </TableCell>
              <TableCell className="text-right font-mono tabular-nums text-muted-foreground">
                {formatUsdCents(lot.remainingCents)}
                <span className="block text-xs">
                  of {formatUsdCents(lot.originalCents)}
                </span>
              </TableCell>
              <TableCell className="text-right text-xs tabular-nums text-muted-foreground">
                {isPurchasedExpirySentinel(lot)
                  ? "Never expires"
                  : formatShortDate(lot.expiresAt)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
  return (
    <Card className="rounded-xl border-border/70">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base font-medium">
          <Wallet className="size-4 text-muted-foreground" strokeWidth={1.5} />{" "}
          Credit grants
        </CardTitle>
        <CardDescription className="text-xs">
          Recorded lots at this telemetry read; not a reconciled wallet balance.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {deep.creditLots.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No recorded grant rows returned.
          </p>
        ) : (
          <>
            <dl className="grid grid-cols-2 gap-3 rounded-lg border border-border/70 p-3">
              <div>
                <dt className="text-xs text-muted-foreground">
                  Eligible recorded lots
                </dt>
                <dd className="mt-1 font-mono text-lg font-medium tabular-nums">
                  {formatUsdCents(eligibleRecorded)}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">
                  Expired, still recorded
                </dt>
                <dd className="mt-1 font-mono text-lg font-medium tabular-nums">
                  {formatUsdCents(expiredPending)}
                </dd>
              </div>
            </dl>
            {active.length > 0 ? (
              renderLots(active)
            ) : (
              <p className="text-xs text-muted-foreground">
                No active recorded grants.
              </p>
            )}
            {historical.length > 0 ? (
              <details className="rounded-lg border border-border/70 p-3">
                <summary className="cursor-pointer text-sm font-medium">
                  Expired and spent grants ({historical.length})
                </summary>
                <div className="mt-2">{renderLots(historical)}</div>
              </details>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}

export function UserCreditLedgerCard({
  deep,
}: {
  deep: AdminUserDeepTelemetry;
}) {
  return (
    <Card className="rounded-xl border-border/70">
      <CardHeader className="pb-3">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <Receipt
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              <CardTitle className="text-base font-medium">
                Credit ledger (
                {deep.creditLedger.length.toLocaleString("en-US")})
              </CardTitle>
            </div>
            <CardDescription className="mt-1 text-xs">
              Full audit log of grants, top-ups, usage debits, and expirations
            </CardDescription>
          </div>
          {deep.creditLedger.length > 0 ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const header = [
                  "id",
                  "type",
                  "description",
                  "model_id",
                  "amount_usd",
                  "balance_after_usd",
                  "created_at",
                ];
                const csvRows = [
                  header.join(","),
                  ...deep.creditLedger.map((tx) =>
                    [
                      tx.id,
                      tx.type,
                      JSON.stringify(tx.description ?? ""),
                      JSON.stringify(tx.modelId ?? ""),
                      (tx.amountCents / 100).toFixed(4),
                      (tx.balanceAfterCents / 100).toFixed(4),
                      tx.createdAt,
                    ].join(","),
                  ),
                ];
                const blob = new Blob([csvRows.join("\n")], {
                  type: "text/csv;charset=utf-8",
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `entry-user-credit-ledger-${new Date().toISOString().slice(0, 10)}.csv`;
                a.click();
                URL.revokeObjectURL(url);
              }}
              className="h-7 gap-1.5 text-xs"
            >
              <Download className="size-3.5" strokeWidth={1.5} />
              Export CSV
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent>
        {deep.creditLedger.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No credit transactions
          </p>
        ) : (
          <div className="max-h-[460px] overflow-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Type</TableHead>
                  <TableHead>Description</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead className="text-right">Balance after</TableHead>
                  <TableHead className="text-right">Date</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {deep.creditLedger.slice(0, 60).map((tx) => (
                  <TableRow key={tx.id}>
                    <TableCell className="font-mono text-xs">
                      {tx.type}
                    </TableCell>
                    <TableCell className="max-w-[260px] truncate text-xs text-muted-foreground">
                      {tx.description ?? tx.modelId ?? "—"}
                    </TableCell>
                    <TableCell
                      className={`text-right font-mono text-xs tabular-nums ${
                        tx.amountCents < 0
                          ? "text-destructive"
                          : "text-emerald-600 dark:text-emerald-400"
                      }`}
                    >
                      {tx.amountCents >= 0 ? "+" : "-"}
                      {formatUsdCents(Math.abs(tx.amountCents))}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {formatUsdCents(tx.balanceAfterCents)}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                      {formatShortDate(tx.createdAt)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function UserAuthSessionsCard({
  userId,
  deep,
}: {
  userId?: string;
  deep: AdminUserDeepTelemetry;
}) {
  const [revokedIds, setRevokedIds] = useState<Set<string>>(() => new Set());
  const [revokingId, setRevokingId] = useState<string | null>(null);

  async function handleRevokeSession(sessionId: string) {
    if (!userId) return;
    setRevokingId(sessionId);
    try {
      const res = await fetch(
        `/api/admin/users/${encodeURIComponent(userId)}/sessions/${encodeURIComponent(sessionId)}/revoke`,
        { method: "POST" },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        toast.error(body?.error ?? "Failed to revoke session");
        return;
      }
      setRevokedIds((prev) => new Set(prev).add(sessionId));
      toast.success("Session revoked");
    } catch {
      toast.error("Network error revoking session");
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <Card className="rounded-xl border-border/70">
      <CardHeader className="pb-3">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <Globe
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              <CardTitle className="text-base font-medium">
                Auth sessions, IPs &amp; devices (
                {deep.authSessions.length.toLocaleString("en-US")})
              </CardTitle>
            </div>
            <CardDescription className="mt-1 text-xs">
              Login IP addresses, parsed device / OS / browser, and active state
            </CardDescription>
          </div>
          {deep.authSessions.length > 0 ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const header = [
                  "session_id",
                  "ip_address",
                  "country",
                  "city",
                  "device_type",
                  "os",
                  "browser",
                  "is_active",
                  "created_at",
                  "expires_at",
                ];
                const csvRows = [
                  header.join(","),
                  ...deep.authSessions.map((s) =>
                    [
                      s.id,
                      JSON.stringify(s.ipAddress ?? ""),
                      JSON.stringify(s.country ?? ""),
                      JSON.stringify(s.city ?? ""),
                      JSON.stringify(s.deviceType ?? ""),
                      JSON.stringify(s.os ?? ""),
                      JSON.stringify(s.browser ?? ""),
                      s.isActive && !revokedIds.has(s.id),
                      s.createdAt,
                      s.expiresAt,
                    ].join(","),
                  ),
                ];
                const blob = new Blob([csvRows.join("\n")], {
                  type: "text/csv;charset=utf-8",
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `entry-user-auth-sessions-${new Date().toISOString().slice(0, 10)}.csv`;
                a.click();
                URL.revokeObjectURL(url);
              }}
              className="h-7 gap-1.5 text-xs"
            >
              <Download className="size-3.5" strokeWidth={1.5} />
              Export CSV
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent>
        {deep.authSessions.length === 0 ? (
          <p className="text-sm text-muted-foreground">No auth sessions</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Location</TableHead>
                  <TableHead>IP address</TableHead>
                  <TableHead>Device &amp; OS</TableHead>
                  <TableHead>Browser</TableHead>
                  <TableHead className="text-right">Created</TableHead>
                  <TableHead className="text-right">Status</TableHead>
                  {userId ? (
                    <TableHead className="text-right">Action</TableHead>
                  ) : null}
                </TableRow>
              </TableHeader>
              <TableBody>
                {deep.authSessions.slice(0, 25).map((s) => {
                  const parsed = parseUserAgent(s.userAgent);
                  const device = s.deviceType ?? parsed.device;
                  const os = s.os ?? parsed.os;
                  const browser = s.browser ?? parsed.browser;
                  const location =
                    [s.city, s.country].filter(Boolean).join(", ") || "—";
                  const isRevoked = revokedIds.has(s.id);
                  const isActive = s.isActive && !isRevoked;
                  return (
                    <TableRow key={s.id}>
                      <TableCell className="text-xs font-medium text-foreground">
                        {location}
                      </TableCell>
                      <TableCell className="font-mono text-xs tabular-nums">
                        {s.ipAddress ?? "—"}
                      </TableCell>
                      <TableCell className="text-xs">
                        <span className="inline-flex items-center gap-1.5 text-foreground">
                          {device === "Mobile" ? (
                            <Smartphone
                              className="size-3.5 text-muted-foreground"
                              strokeWidth={1.5}
                            />
                          ) : (
                            <Laptop
                              className="size-3.5 text-muted-foreground"
                              strokeWidth={1.5}
                            />
                          )}
                          {device} · {os}
                        </span>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {browser}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                        {formatShortDate(s.createdAt)}
                      </TableCell>
                      <TableCell className="text-right">
                        <Badge
                          variant="outline"
                          className={`text-xs font-normal ${
                            isActive
                              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                              : ""
                          }`}
                        >
                          {isRevoked
                            ? "Revoked"
                            : isActive
                              ? "Active"
                              : "Expired"}
                        </Badge>
                      </TableCell>
                      {userId ? (
                        <TableCell className="text-right">
                          {isActive ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={revokingId === s.id}
                              onClick={() => void handleRevokeSession(s.id)}
                              className="h-7 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                            >
                              <LogOut
                                className="mr-1 size-3"
                                strokeWidth={1.5}
                              />
                              {revokingId === s.id ? "Revoking…" : "Revoke"}
                            </Button>
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              —
                            </span>
                          )}
                        </TableCell>
                      ) : null}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function UserConnectedAccountsCard({
  deep,
}: {
  deep: AdminUserDeepTelemetry;
}) {
  return (
    <Card className="rounded-xl border-border/70">
      <CardHeader className="pb-3">
        <div className="flex items-center gap-2">
          <KeyRound
            className="size-4 text-muted-foreground"
            strokeWidth={1.5}
          />
          <CardTitle className="text-base font-medium">
            Connected accounts &amp; GitHub installations
          </CardTitle>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap gap-2">
          {deep.connectedAccounts.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No connected OAuth accounts
            </p>
          ) : (
            deep.connectedAccounts.map((acc) => (
              <Badge
                key={acc.id}
                variant="outline"
                className="font-mono text-xs font-normal"
              >
                {acc.providerId}: {acc.accountId}
              </Badge>
            ))
          )}
        </div>
        {deep.githubInstallations.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            {deep.githubInstallations.map((inst) => (
              <Badge
                key={inst.installationId}
                variant="secondary"
                className="font-mono text-xs font-normal"
              >
                GitHub {inst.accountLogin} ({inst.accountType})
              </Badge>
            ))}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function UserChatsCard({ deep }: { deep: AdminUserDeepTelemetry }) {
  const [selectedChat, setSelectedChat] = useState<{
    id: string;
    title: string;
  } | null>(null);

  return (
    <Card className="rounded-xl border-border/70">
      <CardHeader className="pb-3">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <MessageSquare
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              <CardTitle className="text-base font-medium">
                All chats ({deep.chats.length.toLocaleString("en-US")})
              </CardTitle>
            </div>
            <CardDescription className="mt-1 text-xs">
              Click any chat to inspect its full transcript, tool calls, tokens,
              and cost
            </CardDescription>
          </div>
          {deep.chats.length > 0 ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const header = [
                  "chat_id",
                  "title",
                  "model_id",
                  "status",
                  "message_count",
                  "total_cost_usd",
                  "updated_at",
                ];
                const csvRows = [
                  header.join(","),
                  ...deep.chats.map((c) =>
                    [
                      c.chatId,
                      JSON.stringify(c.chatTitle || "Untitled"),
                      JSON.stringify(c.modelId ?? ""),
                      c.lifecycleState ?? c.sessionStatus,
                      c.userMessageCount,
                      c.totalCostUsd.toFixed(4),
                      c.updatedAt,
                    ].join(","),
                  ),
                ];
                const blob = new Blob([csvRows.join("\n")], {
                  type: "text/csv;charset=utf-8",
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `entry-user-chats-${new Date().toISOString().slice(0, 10)}.csv`;
                a.click();
                URL.revokeObjectURL(url);
              }}
              className="h-7 gap-1.5 text-xs"
            >
              <Download className="size-3.5" strokeWidth={1.5} />
              Export CSV
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent>
        {deep.chats.length === 0 ? (
          <p className="text-sm text-muted-foreground">No chats yet</p>
        ) : (
          <div className="max-h-[480px] overflow-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Chat</TableHead>
                  <TableHead>Model</TableHead>
                  <TableHead>Sandbox</TableHead>
                  <TableHead className="text-right">Msgs</TableHead>
                  <TableHead className="text-right">Tools</TableHead>
                  <TableHead className="text-right">Tokens</TableHead>
                  <TableHead className="text-right">Cache</TableHead>
                  <TableHead className="text-right">Cost</TableHead>
                  <TableHead className="text-right">Updated</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {deep.chats.slice(0, 50).map((chat) => (
                  <TableRow
                    key={chat.chatId}
                    onClick={() =>
                      setSelectedChat({
                        id: chat.chatId,
                        title: chat.chatTitle,
                      })
                    }
                    className="cursor-pointer transition-colors duration-150 hover:bg-muted/30"
                  >
                    <TableCell className="max-w-[200px]">
                      <div className="truncate font-medium text-foreground underline decoration-border underline-offset-2">
                        {chat.chatTitle}
                      </div>
                      {chat.repoOwner && chat.repoName ? (
                        <div className="truncate font-mono text-[11px] text-muted-foreground">
                          {chat.repoOwner}/{chat.repoName}
                          {chat.branch ? `:${chat.branch}` : ""}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">
                      {chat.modelId ?? "—"}
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline" className="text-xs font-normal">
                        {chat.lifecycleState ?? chat.sessionStatus}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {chat.totalMessageCount.toLocaleString("en-US")}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {chat.toolCallCount.toLocaleString("en-US")}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {(chat.inputTokens + chat.outputTokens).toLocaleString(
                        "en-US",
                      )}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                      {Math.round(chat.cacheHitPercent)}%
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      ${chat.totalCostUsd.toFixed(4)}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                      {formatShortDate(chat.updatedAt)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>

      <AdminChatTranscriptDialog
        chatId={selectedChat?.id ?? null}
        chatTitle={selectedChat?.title ?? ""}
        open={selectedChat !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedChat(null);
        }}
      />
    </Card>
  );
}

export function UserWorkflowRunsCard({
  deep,
}: {
  deep: AdminUserDeepTelemetry;
}) {
  const runs = deep.chats
    .flatMap((c) => c.workflowRuns)
    .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""))
    .slice(0, 30);

  return (
    <Card className="rounded-xl border-border/70">
      <CardHeader className="pb-3">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <Clock
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              <CardTitle className="text-base font-medium">
                Recent workflow runs ({runs.length.toLocaleString("en-US")})
              </CardTitle>
            </div>
            <CardDescription className="mt-1 text-xs">
              Latest agent runs, models, durations, and errors
            </CardDescription>
          </div>
          {runs.length > 0 ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const header = [
                  "run_id",
                  "model_id",
                  "status",
                  "duration_ms",
                  "error_message",
                  "started_at",
                ];
                const csvRows = [
                  header.join(","),
                  ...runs.map((r) =>
                    [
                      r.id,
                      JSON.stringify(r.modelId ?? ""),
                      r.status,
                      r.totalDurationMs ?? "",
                      JSON.stringify(r.errorMessage ?? ""),
                      r.startedAt ?? "",
                    ].join(","),
                  ),
                ];
                const blob = new Blob([csvRows.join("\n")], {
                  type: "text/csv;charset=utf-8",
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `entry-user-workflow-runs-${new Date().toISOString().slice(0, 10)}.csv`;
                a.click();
                URL.revokeObjectURL(url);
              }}
              className="h-7 gap-1.5 text-xs"
            >
              <Download className="size-3.5" strokeWidth={1.5} />
              Export CSV
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent>
        {runs.length === 0 ? (
          <p className="text-sm text-muted-foreground">No workflow runs</p>
        ) : (
          <div className="max-h-[420px] overflow-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Model</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Duration</TableHead>
                  <TableHead>Error</TableHead>
                  <TableHead className="text-right">Started</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {runs.map((run) => (
                  <TableRow key={run.id}>
                    <TableCell className="font-mono text-xs">
                      {run.modelId ?? "—"}
                    </TableCell>
                    <TableCell>
                      <Badge
                        variant="outline"
                        className={
                          run.status === "failed"
                            ? "border-destructive/30 bg-destructive/10 text-destructive text-xs font-normal"
                            : "text-xs font-normal"
                        }
                      >
                        {run.status}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                      {run.totalDurationMs !== null
                        ? `${Math.round(run.totalDurationMs / 1000).toLocaleString("en-US")}s`
                        : "—"}
                    </TableCell>
                    <TableCell className="max-w-[280px] truncate font-mono text-xs text-destructive">
                      {run.errorMessage ? (
                        <span className="inline-flex items-center gap-1">
                          <ShieldAlert
                            className="size-3 shrink-0"
                            strokeWidth={1.5}
                          />
                          {run.errorMessage}
                        </span>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                      {formatShortDate(run.startedAt)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

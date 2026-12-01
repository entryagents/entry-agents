"use client";

import {
  Clock,
  Globe,
  KeyRound,
  MessageSquare,
  Receipt,
  ShieldAlert,
  Wallet,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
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

export function AdminUserDeepSections({
  deep,
}: {
  deep: AdminUserDeepTelemetry;
}) {
  return (
    <div className="space-y-4">
      {/* Credit Lots & Expiration Schedule */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <Wallet
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
            <CardTitle className="text-base font-medium">
              Credit lots &amp; expiration schedule
            </CardTitle>
          </div>
          <CardDescription>
            Active and historical credit buckets tracked per grant (FEFO spend
            order)
          </CardDescription>
        </CardHeader>
        <CardContent>
          {deep.creditLots.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No credit lots recorded yet
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Type</TableHead>
                  <TableHead className="text-right">Remaining</TableHead>
                  <TableHead className="text-right">Original</TableHead>
                  <TableHead className="text-right">Expires</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {deep.creditLots.map((lot) => (
                  <TableRow key={lot.id}>
                    <TableCell className="font-medium capitalize">
                      {lot.kind}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {formatUsdCents(lot.remainingCents)}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums text-muted-foreground">
                      {formatUsdCents(lot.originalCents)}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                      {formatShortDate(lot.expiresAt)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* Auth Sessions & IP Addresses */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <Globe className="size-4 text-muted-foreground" strokeWidth={1.5} />
            <CardTitle className="text-base font-medium">
              Auth sessions &amp; IP tracking
            </CardTitle>
          </div>
          <CardDescription>
            Recent login sessions, IP addresses, and devices
          </CardDescription>
        </CardHeader>
        <CardContent>
          {deep.authSessions.length === 0 ? (
            <p className="text-sm text-muted-foreground">No auth sessions</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>IP address</TableHead>
                  <TableHead>User agent</TableHead>
                  <TableHead className="text-right">Created</TableHead>
                  <TableHead className="text-right">Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {deep.authSessions.slice(0, 15).map((s) => (
                  <TableRow key={s.id}>
                    <TableCell className="font-mono text-xs tabular-nums">
                      {s.ipAddress ?? "—"}
                    </TableCell>
                    <TableCell className="max-w-[260px] truncate text-xs text-muted-foreground">
                      {s.userAgent ?? "—"}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                      {formatShortDate(s.createdAt)}
                    </TableCell>
                    <TableCell className="text-right">
                      <Badge variant="outline" className="text-xs font-normal">
                        {s.isActive ? "Active" : "Expired"}
                      </Badge>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* Connected Accounts */}
      <Card>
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

      {/* Recent Workflow Runs */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <Clock className="size-4 text-muted-foreground" strokeWidth={1.5} />
            <CardTitle className="text-base font-medium">
              Recent workflow runs
            </CardTitle>
          </div>
          <CardDescription>
            Latest agent runs, models, durations, and errors
          </CardDescription>
        </CardHeader>
        <CardContent>
          {(() => {
            const runs = deep.chats
              .flatMap((c) => c.workflowRuns)
              .sort((a, b) =>
                (b.startedAt ?? "").localeCompare(a.startedAt ?? ""),
              )
              .slice(0, 15);
            if (runs.length === 0) {
              return (
                <p className="text-sm text-muted-foreground">
                  No workflow runs
                </p>
              );
            }
            return (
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
                      <TableCell className="max-w-[260px] truncate font-mono text-xs text-destructive">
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
            );
          })()}
        </CardContent>
      </Card>

      {/* All Chats & Per-Chat Telemetry */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <MessageSquare
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
            <CardTitle className="text-base font-medium">
              All chats ({deep.chats.length.toLocaleString("en-US")})
            </CardTitle>
          </div>
          <CardDescription>
            Per-chat model, sandbox state, repo, messages, full token counts,
            cache hit %, tool calls, and cost
          </CardDescription>
        </CardHeader>
        <CardContent>
          {deep.chats.length === 0 ? (
            <p className="text-sm text-muted-foreground">No chats yet</p>
          ) : (
            <div className="overflow-x-auto">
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
                  {deep.chats.slice(0, 30).map((chat) => (
                    <TableRow key={chat.chatId}>
                      <TableCell className="max-w-[200px]">
                        <div className="truncate font-medium text-foreground">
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
                        <Badge
                          variant="outline"
                          className="text-xs font-normal"
                        >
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
      </Card>

      {/* Credit Transaction Ledger */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <Receipt
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
            <CardTitle className="text-base font-medium">
              Credit ledger ({deep.creditLedger.length.toLocaleString("en-US")})
            </CardTitle>
          </div>
          <CardDescription>
            Full audit log of grants, top-ups, usage debits, and expirations
          </CardDescription>
        </CardHeader>
        <CardContent>
          {deep.creditLedger.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No credit transactions
            </p>
          ) : (
            <div className="overflow-x-auto">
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
                  {deep.creditLedger.slice(0, 40).map((tx) => (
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
    </div>
  );
}

"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  Download,
  ExternalLink,
  FolderKanban,
  KeyRound,
  Plug,
  Share2,
} from "lucide-react";
import type { AdminSharesAndMcpPayload } from "@/lib/db/admin-shares-and-mcp";
import { AdminChatTranscriptDialog } from "./admin-chat-transcript-dialog";

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function formatRelative(iso: string): string {
  const diffSec = Math.max(
    0,
    Math.round((Date.now() - new Date(iso).getTime()) / 1000),
  );
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export function AdminSharesAndMcpPanel() {
  const [data, setData] = useState<AdminSharesAndMcpPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [inspectChat, setInspectChat] = useState<{
    id: string;
    title: string;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/admin/shares-and-mcp", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: AdminSharesAndMcpPayload | null) => {
        if (!cancelled && json) setData(json);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (loading && !data) {
    return (
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="h-56 rounded-xl border border-border bg-card p-4" />
        <div className="h-56 rounded-xl border border-border bg-card p-4" />
      </div>
    );
  }

  if (!data) return null;

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {/* Publicly shared chats */}
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <Share2
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Publicly shared chats
              </h3>
              <p className="text-xs text-muted-foreground">
                {formatCount(data.totalShares)} total public share links
              </p>
            </div>
          </div>
          {data.recentShares.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                const header = [
                  "share_id",
                  "chat_id",
                  "chat_title",
                  "user_id",
                  "username",
                  "user_email",
                  "created_at",
                ];
                const csvRows = [
                  header.join(","),
                  ...data.recentShares.map((r) =>
                    [
                      r.id,
                      r.chatId,
                      JSON.stringify(r.chatTitle),
                      r.userId,
                      JSON.stringify(r.username),
                      JSON.stringify(r.userEmail ?? ""),
                      r.createdAt,
                    ].join(","),
                  ),
                ];
                const blob = new Blob([csvRows.join("\n")], {
                  type: "text/csv;charset=utf-8",
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `entry-public-shares-${new Date().toISOString().slice(0, 10)}.csv`;
                a.click();
                URL.revokeObjectURL(url);
              }}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
            >
              <Download className="size-3.5" strokeWidth={1.5} />
              Export CSV
            </button>
          ) : null}
        </div>
        <div className="max-h-72 overflow-x-auto overflow-y-auto">
          {data.recentShares.length === 0 ? (
            <div className="p-6 text-center text-xs text-muted-foreground">
              No public chat shares created yet
            </div>
          ) : (
            <table className="w-full min-w-[440px] text-left text-xs">
              <thead className="sticky top-0 border-b border-border bg-muted/30 text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">Chat</th>
                  <th className="px-3 py-2 font-medium">Owner</th>
                  <th className="px-3 py-2 text-right font-medium">Created</th>
                  <th className="px-4 py-2 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {data.recentShares.map((row) => (
                  <tr key={row.id} className="hover:bg-muted/20">
                    <td className="max-w-[180px] truncate px-4 py-2 font-medium text-foreground">
                      <button
                        type="button"
                        onClick={() =>
                          setInspectChat({
                            id: row.chatId,
                            title: row.chatTitle,
                          })
                        }
                        className="truncate text-left hover:underline"
                      >
                        {row.chatTitle}
                      </button>
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">
                      <Link
                        href={`/settings/admin/users/${row.userId}`}
                        className="hover:underline"
                      >
                        {row.userEmail ?? `@${row.username}`}
                      </Link>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums text-muted-foreground">
                      {formatRelative(row.createdAt)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2 text-right">
                      <Link
                        href={`/share/${row.id}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
                      >
                        Open
                        <ExternalLink className="size-3" strokeWidth={1.5} />
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* Configured MCP servers */}
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <Plug className="size-4 text-muted-foreground" strokeWidth={1.5} />
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Configured MCP servers
              </h3>
              <p className="font-mono text-xs tabular-nums text-muted-foreground">
                {formatCount(data.enabledMcpServers)} enabled ·{" "}
                {formatCount(data.erroredMcpServers)} with errors ·{" "}
                {formatCount(data.totalMcpServers)} total
              </p>
            </div>
          </div>
          {data.recentMcpServers.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                const header = [
                  "server_id",
                  "name",
                  "transport",
                  "user_id",
                  "username",
                  "enabled",
                  "last_tool_count",
                  "has_error",
                  "created_at",
                ];
                const csvRows = [
                  header.join(","),
                  ...data.recentMcpServers.map((r) =>
                    [
                      r.id,
                      JSON.stringify(r.name),
                      r.transport,
                      r.userId,
                      JSON.stringify(r.username),
                      r.enabled,
                      r.lastToolCount ?? "",
                      Boolean(r.lastConnectionError),
                      r.createdAt,
                    ].join(","),
                  ),
                ];
                const blob = new Blob([csvRows.join("\n")], {
                  type: "text/csv;charset=utf-8",
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `entry-mcp-servers-${new Date().toISOString().slice(0, 10)}.csv`;
                a.click();
                URL.revokeObjectURL(url);
              }}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
            >
              <Download className="size-3.5" strokeWidth={1.5} />
              Export CSV
            </button>
          ) : null}
        </div>
        <div className="max-h-72 overflow-x-auto overflow-y-auto">
          {data.recentMcpServers.length === 0 ? (
            <div className="p-6 text-center text-xs text-muted-foreground">
              No custom MCP servers configured yet
            </div>
          ) : (
            <table className="w-full min-w-[440px] text-left text-xs">
              <thead className="sticky top-0 border-b border-border bg-muted/30 text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">Server</th>
                  <th className="px-3 py-2 font-medium">Transport</th>
                  <th className="px-3 py-2 font-medium">Owner</th>
                  <th className="px-3 py-2 text-right font-medium">Tools</th>
                  <th className="px-4 py-2 text-right font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {data.recentMcpServers.map((row) => (
                  <tr key={row.id} className="hover:bg-muted/20">
                    <td className="px-4 py-2 font-mono font-medium text-foreground">
                      {row.name}
                    </td>
                    <td className="px-3 py-2 font-mono text-muted-foreground">
                      {row.transport}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">
                      <Link
                        href={`/settings/admin/users/${row.userId}`}
                        className="hover:underline"
                      >
                        @{row.username}
                      </Link>
                    </td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums text-foreground">
                      {row.lastToolCount !== null
                        ? formatCount(row.lastToolCount)
                        : "—"}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2 text-right">
                      <span
                        className={`inline-flex rounded border px-1.5 py-0.5 text-[11px] font-medium ${
                          row.lastConnectionError
                            ? "border-destructive/30 bg-destructive/10 text-destructive"
                            : row.enabled
                              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                              : "border-border bg-muted/40 text-muted-foreground"
                        }`}
                      >
                        {row.lastConnectionError
                          ? "Error"
                          : row.enabled
                            ? "Enabled"
                            : "Disabled"}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-2">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <FolderKanban
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
            <div>
              <h3 className="text-sm font-medium text-foreground">
                User projects &amp; secrets vault
              </h3>
              <p className="font-mono text-xs tabular-nums text-muted-foreground">
                {formatCount(data.totalProjects)} projects ·{" "}
                {formatCount(data.totalSecrets)} stored secrets across{" "}
                {formatCount(data.usersWithSecrets)} users
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/30 px-2 py-1 font-mono text-xs tabular-nums text-muted-foreground">
              <KeyRound className="size-3.5" strokeWidth={1.5} />
              {formatCount(data.totalSecrets)} secrets
            </span>
            {data.recentProjects.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  const header = [
                    "project_id",
                    "name",
                    "repo",
                    "default_branch",
                    "user_id",
                    "username",
                    "created_at",
                  ];
                  const csvRows = [
                    header.join(","),
                    ...data.recentProjects.map((p) =>
                      [
                        p.id,
                        JSON.stringify(p.name),
                        JSON.stringify(
                          p.repoOwner && p.repoName
                            ? `${p.repoOwner}/${p.repoName}`
                            : "",
                        ),
                        JSON.stringify(p.defaultBranch ?? ""),
                        p.userId,
                        JSON.stringify(p.username),
                        p.createdAt,
                      ].join(","),
                    ),
                  ];
                  const blob = new Blob([csvRows.join("\n")], {
                    type: "text/csv;charset=utf-8",
                  });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = `entry-projects-${new Date().toISOString().slice(0, 10)}.csv`;
                  a.click();
                  URL.revokeObjectURL(url);
                }}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
              >
                <Download className="size-3.5" strokeWidth={1.5} />
                Export CSV
              </button>
            ) : null}
          </div>
        </div>
        <div className="max-h-72 overflow-x-auto overflow-y-auto">
          {data.recentProjects.length === 0 ? (
            <div className="p-6 text-center text-xs text-muted-foreground">
              No projects created yet
            </div>
          ) : (
            <table className="w-full min-w-[520px] text-left text-xs">
              <thead className="sticky top-0 border-b border-border bg-muted/30 text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">Project</th>
                  <th className="px-3 py-2 font-medium">Repository</th>
                  <th className="px-3 py-2 font-medium">Branch</th>
                  <th className="px-3 py-2 font-medium">Owner</th>
                  <th className="px-4 py-2 text-right font-medium">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {data.recentProjects.map((p) => (
                  <tr key={p.id} className="hover:bg-muted/20">
                    <td className="px-4 py-2 font-medium text-foreground">
                      {p.name}
                    </td>
                    <td className="px-3 py-2 font-mono text-muted-foreground">
                      {p.repoOwner && p.repoName
                        ? `${p.repoOwner}/${p.repoName}`
                        : "—"}
                    </td>
                    <td className="px-3 py-2 font-mono text-muted-foreground">
                      {p.defaultBranch ?? "—"}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">
                      <Link
                        href={`/settings/admin/users/${p.userId}`}
                        className="hover:underline"
                      >
                        @{p.username}
                      </Link>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2 text-right font-mono tabular-nums text-muted-foreground">
                      {formatRelative(p.createdAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <AdminChatTranscriptDialog
        chatId={inspectChat?.id ?? null}
        chatTitle={inspectChat?.title ?? ""}
        open={inspectChat !== null}
        onOpenChange={(open) => {
          if (!open) setInspectChat(null);
        }}
      />
    </div>
  );
}

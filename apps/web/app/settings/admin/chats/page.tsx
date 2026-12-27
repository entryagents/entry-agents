"use client";

import {
  Activity,
  Bot,
  Box,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  MessageSquare,
  RefreshCw,
  Search,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import useSWR from "swr";
import { fetcherNoStore } from "@/lib/swr";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { formatUsd } from "@/lib/format-usd";
import { AdminChatTranscriptDialog } from "../components/admin-chat-transcript-dialog";
import {
  ChatsActivityChart,
  type DailyChatActivityPoint,
} from "./chats-activity-chart";

interface ChatMetricData {
  metrics: {
    totalChats: number;
    activeChats: number;
    totalMessages: number;
    totalRuns: number;
  };
  dailyActivity14d?: DailyChatActivityPoint[];
  recentChats: Array<{
    id: string;
    sessionId: string;
    title: string;
    status: string;
    modelId: string | null;
    activeStreamId: string | null;
    createdAt: string;
    updatedAt: string;
    sessionTitle: string | null;
    userId: string | null;
    userEmail: string | null;
    userName: string | null;
    runCount?: number;
    messageCount?: number;
    totalCostUsd?: number;
  }>;
  pagination?: {
    page: number;
    pageSize: number;
    totalCount: number;
    totalPages: number;
  };
}

interface SandboxInfo {
  count: number;
  limit: number;
}

type StatusFilter = "all" | "active" | "failed" | "idle";

export default function AdminChatsPage() {
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [selectedChat, setSelectedChat] = useState<{
    id: string;
    title: string;
  } | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(search.trim());
      setPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const params = new URLSearchParams({
    page: String(page),
    pageSize: String(pageSize),
    status: statusFilter,
  });
  if (debouncedSearch) params.set("search", debouncedSearch);
  // Filtered results are key-scoped; late responses cannot replace a different
  // filter. Capacity has its own key rather than being refetched on each search.
  const {
    data: rawChats,
    error: chatError,
    isLoading: chatLoading,
    isValidating: chatValidating,
    mutate: refreshChats,
  } = useSWR<ChatMetricData>(
    `/api/admin/chats?${params.toString()}`,
    fetcherNoStore,
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      shouldRetryOnError: false,
    },
  );
  const {
    data: rawSandboxes,
    error: sandboxError,
    isLoading: sandboxLoading,
    isValidating: sandboxValidating,
    mutate: refreshSandboxes,
  } = useSWR<SandboxInfo>("/api/admin/sandboxes", fetcherNoStore, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
  });
  const data =
    rawChats?.metrics &&
    Array.isArray(rawChats.recentChats) &&
    [
      rawChats.metrics.totalChats,
      rawChats.metrics.activeChats,
      rawChats.metrics.totalMessages,
      rawChats.metrics.totalRuns,
    ].every(
      (value) =>
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
    )
      ? rawChats
      : null;
  const sandboxes =
    rawSandboxes &&
    [rawSandboxes.count, rawSandboxes.limit].every(
      (value) =>
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
    )
      ? rawSandboxes
      : null;
  const queryPending = search.trim() !== debouncedSearch;
  const resultsPending = queryPending || (chatLoading && !data);
  const chatUnavailable = !data && !chatLoading && !queryPending;
  const sandboxUnavailable = !sandboxes && !sandboxLoading;
  const chatStale = Boolean(data && chatError);
  const sandboxStale = Boolean(sandboxes && sandboxError);
  const isLoading =
    queryPending ||
    chatLoading ||
    sandboxLoading ||
    chatValidating ||
    sandboxValidating;
  const fetchData = () =>
    Promise.allSettled([refreshChats(), refreshSandboxes()]);
  const tableData = queryPending ? null : data;
  const chatsList = tableData?.recentChats ?? [];
  const pagination = tableData?.pagination;
  const resultsVerified = Boolean(tableData && !chatError && !chatValidating);

  return (
    <div className="space-y-6">
      {(chatUnavailable || sandboxUnavailable || chatStale || sandboxStale) && (
        <div
          role={chatUnavailable || sandboxUnavailable ? "alert" : "status"}
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
        >
          <div className="min-w-0 flex-1 space-y-1">
            {chatUnavailable && <p>Chat metrics unavailable.</p>}
            {chatStale && <p>Showing previously loaded chat metrics.</p>}
            {sandboxUnavailable && <p>Sandbox capacity unavailable.</p>}
            {sandboxStale && <p>Showing previously loaded sandbox capacity.</p>}
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void fetchData()}
            disabled={isLoading}
          >
            {isLoading ? "Refreshing…" : "Retry"}
          </Button>
        </div>
      )}
      {/* KPI strip */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="rounded-xl border-border/80 bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Total chats
            </span>
            <MessageSquare
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <div className="mt-2 font-mono text-2xl font-medium tabular-nums">
            {data?.metrics.totalChats.toLocaleString("en-US") ?? "—"}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            Conversations across all sessions
          </p>
        </Card>

        <Card className="rounded-xl border-border/80 bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Active turns
            </span>
            <Activity
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <div className="mt-2 font-mono text-2xl font-medium tabular-nums text-emerald-600 dark:text-emerald-400">
            {data?.metrics.activeChats.toLocaleString("en-US") ?? "—"}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            In-flight streaming and queued runs
          </p>
        </Card>

        <Card className="rounded-xl border-border/80 bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Messages persisted
            </span>
            <Bot className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <div className="mt-2 font-mono text-2xl font-medium tabular-nums">
            {data?.metrics.totalMessages.toLocaleString("en-US") ?? "—"}
          </div>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {data?.metrics.totalRuns.toLocaleString("en-US") ?? "—"} workflow
            runs
          </p>
        </Card>

        <Card className="rounded-xl border-border/80 bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Boxd sandboxes
            </span>
            <Box className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <div className="mt-2 font-mono text-2xl font-medium tabular-nums">
            {sandboxes
              ? `${sandboxes.count.toLocaleString("en-US")} / ${sandboxes.limit.toLocaleString("en-US")}`
              : "—"}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            Allocated VM capacity
          </p>
        </Card>
      </div>

      {/* Organized 2-tab layout */}
      <Tabs defaultValue="chats" className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <TabsList className="h-auto justify-start gap-1 rounded-lg border border-border/80 bg-muted/25 p-1">
            <TabsTrigger value="chats" className="text-xs">
              Chats &amp; activity
            </TabsTrigger>
            <TabsTrigger value="ops" className="text-xs">
              Sandbox &amp; recovery ops
            </TabsTrigger>
          </TabsList>

          <Button
            size="sm"
            variant="outline"
            onClick={() => void fetchData()}
            disabled={isLoading}
            className="h-8 text-xs"
          >
            <RefreshCw
              className={`mr-1.5 size-3.5 ${isLoading ? "animate-spin" : ""}`}
              strokeWidth={1.5}
            />
            Refresh
          </Button>
        </div>

        <TabsContent value="chats" className="space-y-4">
          {data?.dailyActivity14d ? (
            <ChatsActivityChart data={data.dailyActivity14d} />
          ) : null}

          <Card className="rounded-xl border-border/80">
            <CardHeader className="pb-3">
              <div className="flex flex-col justify-between gap-3 lg:flex-row lg:items-center">
                <div>
                  <CardTitle className="text-base font-medium">
                    Chats &amp; assistant runs
                  </CardTitle>
                  <CardDescription className="text-xs">
                    Search by chat ID, session ID, user, title, model, or status
                  </CardDescription>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center gap-0.5 rounded-lg border border-border/80 bg-muted/20 p-0.5 text-xs">
                    {(["all", "active", "failed", "idle"] as const).map(
                      (st) => (
                        <button
                          key={st}
                          type="button"
                          onClick={() => {
                            setStatusFilter(st);
                            setPage(1);
                          }}
                          className={`rounded-md px-2 py-1 font-medium capitalize transition-colors duration-150 ${
                            statusFilter === st
                              ? "bg-background text-foreground shadow-xs"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {st}
                        </button>
                      ),
                    )}
                  </div>

                  <div className="relative w-full sm:w-56">
                    <Search
                      className="absolute top-2.5 left-2.5 size-3.5 text-muted-foreground"
                      strokeWidth={1.5}
                    />
                    <Input
                      placeholder="Search chat ID, user, model…"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      className="h-8 pl-8 text-xs"
                    />
                  </div>
                  <select
                    value={pageSize}
                    onChange={(e) => {
                      setPageSize(Number(e.target.value));
                      setPage(1);
                    }}
                    aria-label="Chats per page"
                    className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
                  >
                    <option value={25}>25 / page</option>
                    <option value={50}>50 / page</option>
                    <option value={100}>100 / page</option>
                  </select>
                  {resultsVerified && chatsList.length > 0 ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        const header = [
                          "chat_id",
                          "title",
                          "user_id",
                          "user_name",
                          "user_email",
                          "model_id",
                          "status",
                          "message_count",
                          "run_count",
                          "total_cost_usd",
                          "updated_at",
                        ];
                        const csvRows = [
                          header.join(","),
                          ...chatsList.map((c) =>
                            [
                              c.id,
                              JSON.stringify(c.title || "Untitled"),
                              c.userId ?? "",
                              JSON.stringify(c.userName ?? ""),
                              JSON.stringify(c.userEmail ?? ""),
                              JSON.stringify(c.modelId ?? ""),
                              c.status,
                              c.messageCount ?? 0,
                              c.runCount ?? 0,
                              (c.totalCostUsd ?? 0).toFixed(4),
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
                        a.download = `entry-chats-page-${page}-${new Date().toISOString().slice(0, 10)}.csv`;
                        a.click();
                        URL.revokeObjectURL(url);
                      }}
                      className="h-8 gap-1.5 text-xs"
                    >
                      <Download className="size-3.5" strokeWidth={1.5} />
                      Export CSV
                    </Button>
                  ) : null}
                </div>
              </div>
            </CardHeader>
            <CardContent className="p-0">
              <div className="overflow-x-auto border-t border-border/60">
                <table className="w-full text-left text-xs">
                  <thead className="bg-muted/40 font-medium text-muted-foreground">
                    <tr>
                      <th className="px-4 py-2.5">Title &amp; chat ID</th>
                      <th className="px-4 py-2.5">User</th>
                      <th className="px-4 py-2.5">Model</th>
                      <th className="px-4 py-2.5 text-right">Msgs / Runs</th>
                      <th className="px-4 py-2.5 text-right">Spend</th>
                      <th className="px-4 py-2.5">Status</th>
                      <th className="px-4 py-2.5">Updated</th>
                      <th className="px-4 py-2.5 text-right">Open</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/40">
                    {chatsList.map((c) => {
                      const isRunActive =
                        ["queued", "running", "sleeping", "resuming"].includes(
                          c.status,
                        ) || Boolean(c.activeStreamId);

                      return (
                        <tr
                          key={c.id}
                          className="transition-colors hover:bg-muted/20"
                        >
                          <td className="max-w-[240px] px-4 py-3">
                            <button
                              type="button"
                              onClick={() =>
                                setSelectedChat({
                                  id: c.id,
                                  title: c.title || "Untitled",
                                })
                              }
                              className="block max-w-full cursor-pointer text-left"
                            >
                              <p className="truncate font-medium text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground">
                                {c.title || "Untitled"}
                              </p>
                              <p className="truncate font-mono text-xs text-muted-foreground">
                                {c.id}
                              </p>
                            </button>
                          </td>
                          <td className="max-w-[180px] px-4 py-3">
                            {c.userId ? (
                              <Link
                                href={`/settings/admin/users/${c.userId}`}
                                className="block hover:underline"
                              >
                                <p className="truncate font-medium text-foreground">
                                  {c.userName || "—"}
                                </p>
                                <p className="truncate text-xs text-muted-foreground">
                                  {c.userEmail || "—"}
                                </p>
                              </Link>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </td>
                          <td className="max-w-[150px] truncate px-4 py-3 font-mono text-xs text-muted-foreground">
                            {c.modelId ?? "default"}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-right font-mono text-xs tabular-nums text-muted-foreground">
                            <span>
                              {(c.messageCount ?? 0).toLocaleString("en-US")}
                            </span>
                            {" · "}
                            {(c.runCount ?? 0) > 0 ? (
                              <Link
                                href={`/settings/admin/workflows?search=${encodeURIComponent(c.id)}`}
                                className="text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground"
                              >
                                {(c.runCount ?? 0).toLocaleString("en-US")} runs
                              </Link>
                            ) : (
                              "0 runs"
                            )}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-right font-mono text-xs tabular-nums text-foreground">
                            {(c.totalCostUsd ?? 0) > 0
                              ? formatUsd(c.totalCostUsd ?? 0)
                              : "—"}
                          </td>
                          <td className="px-4 py-3">
                            <span
                              className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium ${
                                isRunActive
                                  ? "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                                  : c.status === "failed"
                                    ? "border-destructive/30 bg-destructive/10 text-destructive"
                                    : "border-border/70 bg-muted/40 text-muted-foreground"
                              }`}
                            >
                              {isRunActive ? (
                                <span className="size-1.5 rounded-full bg-amber-500" />
                              ) : null}
                              {c.status}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 font-mono text-xs tabular-nums text-muted-foreground">
                            {new Date(c.updatedAt).toLocaleString([], {
                              month: "short",
                              day: "numeric",
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <Button
                              asChild
                              size="sm"
                              variant="ghost"
                              className="size-7 p-0"
                            >
                              <Link href={`/chats/${c.id}`} target="_blank">
                                <ExternalLink
                                  className="size-3.5 text-muted-foreground"
                                  strokeWidth={1.5}
                                />
                              </Link>
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                    {chatsList.length === 0 && (
                      <tr>
                        <td
                          colSpan={8}
                          className="py-8 text-center text-muted-foreground"
                        >
                          {resultsPending
                            ? "Loading chats…"
                            : tableData
                              ? "No chats match this filter"
                              : "Chat results unavailable. Retry."}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              {pagination && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 px-4 py-3 text-xs text-muted-foreground">
                  <span className="tabular-nums">
                    Showing{" "}
                    {(pagination.totalCount === 0
                      ? 0
                      : (pagination.page - 1) * pagination.pageSize + 1
                    ).toLocaleString("en-US")}
                    –
                    {Math.min(
                      pagination.page * pagination.pageSize,
                      pagination.totalCount,
                    ).toLocaleString("en-US")}{" "}
                    of {pagination.totalCount.toLocaleString("en-US")} chats
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={
                        pagination.page <= 1 || isLoading || Boolean(chatError)
                      }
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-border px-2 text-xs text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <ChevronLeft className="size-3.5" strokeWidth={1.5} />
                      Prev
                    </button>
                    <span className="px-2 font-mono text-xs tabular-nums">
                      Page {pagination.page.toLocaleString("en-US")} /{" "}
                      {pagination.totalPages.toLocaleString("en-US")}
                    </span>
                    <button
                      type="button"
                      disabled={
                        pagination.page >= pagination.totalPages ||
                        isLoading ||
                        Boolean(chatError)
                      }
                      onClick={() =>
                        setPage((p) => Math.min(pagination.totalPages, p + 1))
                      }
                      className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-border px-2 text-xs text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Next
                      <ChevronRight className="size-3.5" strokeWidth={1.5} />
                    </button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="ops" className="space-y-4">
          <Card className="rounded-xl border-border/80">
            <CardHeader className="pb-3">
              <CardTitle className="text-base font-medium">
                Agent operations and capacity recovery
              </CardTitle>
              <CardDescription className="text-xs">
                Inspect workspace capacity and workflow recovery evidence.
              </CardDescription>
            </CardHeader>
            <CardContent className="pt-0">
              <div className="space-y-3 text-xs text-muted-foreground">
                <p>
                  Bulk deletion is disabled. Verify each workspace backup before
                  deleting an individual machine.
                </p>
                <p>
                  Blanket reconciliation is disabled. Recovery requires verified
                  evidence for each individual run to avoid interrupting healthy
                  work.
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button asChild size="sm" variant="outline">
                    <Link href="/settings/admin/sandboxes">
                      View sandbox costs
                    </Link>
                  </Button>
                  <Button asChild size="sm" variant="outline">
                    <Link href="/settings/admin/workflows">
                      View workflow telemetry
                    </Link>
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <AdminChatTranscriptDialog
        chatId={selectedChat?.id ?? null}
        chatTitle={selectedChat?.title ?? ""}
        open={selectedChat !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedChat(null);
        }}
      />
    </div>
  );
}

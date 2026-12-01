"use client";

import Link from "next/link";
import { useState } from "react";
import useSWR from "swr";
import { formatDistanceToNow } from "date-fns";
import {
  ArrowUpRight,
  Inbox,
  Bug,
  MailOpen,
  MessageSquare,
  CheckCircle2,
  Download,
  Archive,
  RefreshCw,
  Search,
  Mail,
  User,
  Heart,
  ThumbsUp,
  Minus,
  ThumbsDown,
} from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "sonner";
import { fetcher } from "@/lib/swr";
import { FeedbackSentimentChart } from "./feedback-sentiment-chart";

interface FeedbackItem {
  id: string;
  userId: string | null;
  userEmail: string | null;
  userName: string | null;
  category: "bug" | "feature" | "general";
  sentiment: "love" | "good" | "neutral" | "bad";
  title: string | null;
  message: string;
  status: "new" | "reviewed" | "resolved" | "archived";
  createdAt: string;
}

interface FeedbackApiResponse {
  success: boolean;
  feedback: FeedbackItem[];
  stats: {
    total: number;
    new: number;
    bugs: number;
    features: number;
  };
}

const SENTIMENT_META: Record<
  FeedbackItem["sentiment"],
  { icon: typeof Heart; label: string; className: string }
> = {
  love: {
    icon: Heart,
    label: "Loved it",
    className: "border-emerald-500/30 bg-emerald-500/10 text-emerald-500",
  },
  good: {
    icon: ThumbsUp,
    label: "Good",
    className: "border-border bg-muted/40 text-foreground",
  },
  neutral: {
    icon: Minus,
    label: "Neutral",
    className: "border-border bg-muted/40 text-muted-foreground",
  },
  bad: {
    icon: ThumbsDown,
    label: "Needs work",
    className: "border-amber-500/30 bg-amber-500/10 text-amber-500",
  },
};

export default function AdminFeedbackPage() {
  const { data, isLoading, mutate } = useSWR<FeedbackApiResponse>(
    "/api/admin/feedback",
    fetcher,
  );

  const [activeTab, setActiveTab] = useState<
    "all" | "new" | "bug" | "feature" | "resolved"
  >("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [updatingId, setUpdatingId] = useState<string | null>(null);

  async function handleStatusChange(
    id: string,
    nextStatus: FeedbackItem["status"],
  ) {
    setUpdatingId(id);
    try {
      const res = await fetch(`/api/admin/feedback/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: nextStatus }),
      });
      if (res.ok) {
        toast.success(`Feedback marked as ${nextStatus}`);
        void mutate();
      } else {
        toast.error("Failed to update status");
      }
    } catch {
      toast.error("Network error");
    } finally {
      setUpdatingId(null);
    }
  }

  const items = data?.feedback ?? [];
  const stats = data?.stats ?? { total: 0, new: 0, bugs: 0, features: 0 };

  const filteredItems = items.filter((item) => {
    if (activeTab === "new" && item.status !== "new") return false;
    if (activeTab === "bug" && item.category !== "bug") return false;
    if (activeTab === "feature" && item.category !== "feature") return false;
    if (activeTab === "resolved" && item.status !== "resolved") return false;

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      const matchMessage = item.message.toLowerCase().includes(q);
      const matchTitle = (item.title ?? "").toLowerCase().includes(q);
      const matchEmail = (item.userEmail ?? "").toLowerCase().includes(q);
      const matchName = (item.userName ?? "").toLowerCase().includes(q);
      return matchMessage || matchTitle || matchEmail || matchName;
    }
    return true;
  });

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            User feedback inbox
          </h1>
          <p className="text-sm text-muted-foreground">
            Direct suggestions, bug reports, and sentiment submitted by users
          </p>
        </div>
        <div className="flex items-center gap-2">
          {filteredItems.length > 0 ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const header = [
                  "id",
                  "created_at",
                  "category",
                  "sentiment",
                  "status",
                  "user_id",
                  "user_name",
                  "user_email",
                  "title",
                  "message",
                ];
                const csvRows = [
                  header.join(","),
                  ...filteredItems.map((item) =>
                    [
                      item.id,
                      item.createdAt,
                      item.category,
                      item.sentiment,
                      item.status,
                      item.userId ?? "",
                      JSON.stringify(item.userName ?? ""),
                      JSON.stringify(item.userEmail ?? ""),
                      JSON.stringify(item.title ?? ""),
                      JSON.stringify(item.message),
                    ].join(","),
                  ),
                ];
                const blob = new Blob([csvRows.join("\n")], {
                  type: "text/csv;charset=utf-8",
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `entry-feedback-${new Date().toISOString().slice(0, 10)}.csv`;
                a.click();
                URL.revokeObjectURL(url);
              }}
            >
              <Download className="mr-1.5 size-3.5" strokeWidth={1.5} />
              Export CSV
            </Button>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            onClick={() => void mutate()}
            disabled={isLoading}
          >
            <RefreshCw
              className={`mr-1.5 size-3.5 ${isLoading ? "animate-spin" : ""}`}
              strokeWidth={1.5}
            />
            Refresh
          </Button>
        </div>
      </div>

      {/* Metrics Row */}
      <div className="grid gap-4 sm:grid-cols-4">
        <Card className="p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Total messages
            </span>
            <Inbox className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums">
            {stats.total.toLocaleString("en-US")}
          </p>
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Unread / new
            </span>
            <MailOpen
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums">
            {stats.new.toLocaleString("en-US")}
          </p>
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Bug reports
            </span>
            <Bug className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums">
            {stats.bugs.toLocaleString("en-US")}
          </p>
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Feature requests
            </span>
            <MessageSquare
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums">
            {stats.features.toLocaleString("en-US")}
          </p>
        </Card>
      </div>

      {/* Sentiment & Category Charts */}
      {!isLoading && items.length > 0 ? (
        <FeedbackSentimentChart items={items} />
      ) : null}

      {/* Filter Tabs & Search */}
      <div className="flex flex-col gap-3 border-b border-border pb-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex gap-1.5 overflow-x-auto">
          {(
            [
              { id: "all", label: "All items" },
              {
                id: "new",
                label: `New (${stats.new.toLocaleString("en-US")})`,
              },
              {
                id: "bug",
                label: `Bugs (${stats.bugs.toLocaleString("en-US")})`,
              },
              {
                id: "feature",
                label: `Features (${stats.features.toLocaleString("en-US")})`,
              },
              { id: "resolved", label: "Resolved" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors duration-150 cursor-pointer ${
                activeTab === tab.id
                  ? "bg-foreground text-background font-semibold"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-64">
          <Search
            className="absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground"
            strokeWidth={1.5}
          />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search feedback"
            className="w-full rounded-lg border border-border bg-background pl-8 pr-3 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
          />
        </div>
      </div>

      {/* Feedback Feed */}
      {isLoading ? (
        <div className="space-y-3">
          {[1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-28 w-full rounded-xl" />
          ))}
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border p-12 text-center text-muted-foreground">
          <Inbox className="mx-auto size-8 opacity-40 mb-2" strokeWidth={1.5} />
          <p className="text-sm font-medium">
            No feedback items match this filter
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {filteredItems.map((item) => {
            const isPending = updatingId === item.id;
            const sentimentMeta =
              SENTIMENT_META[item.sentiment] ?? SENTIMENT_META.neutral;
            const SentimentIcon = sentimentMeta.icon;
            return (
              <div
                key={item.id}
                className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 transition-colors duration-150 hover:border-foreground/20"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="flex items-start gap-3">
                    <div
                      className={`mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border ${sentimentMeta.className}`}
                      title={sentimentMeta.label}
                    >
                      <SentimentIcon className="size-4" strokeWidth={1.5} />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-foreground">
                          {item.title || "User feedback"}
                        </span>
                        <Badge
                          variant="outline"
                          className={
                            item.category === "bug"
                              ? "border-destructive/30 bg-destructive/10 text-[11px] font-normal text-destructive"
                              : item.category === "feature"
                                ? "border-border bg-muted/50 text-[11px] font-normal text-foreground"
                                : "border-border text-[11px] font-normal text-muted-foreground"
                          }
                        >
                          {item.category}
                        </Badge>
                        <Badge
                          variant="secondary"
                          className={
                            item.status === "new"
                              ? "bg-amber-500/15 text-[11px] font-normal text-amber-600 dark:text-amber-400"
                              : item.status === "resolved"
                                ? "bg-emerald-500/15 text-[11px] font-normal text-emerald-600 dark:text-emerald-400"
                                : "text-[11px] font-normal"
                          }
                        >
                          {item.status}
                        </Badge>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        {item.userId ? (
                          <Link
                            href={`/settings/admin/users/${item.userId}`}
                            className="inline-flex items-center gap-1 text-foreground transition-colors hover:underline"
                          >
                            <User className="size-3" strokeWidth={1.5} />
                            {item.userName || "View user"}
                            <ArrowUpRight
                              className="size-3 text-muted-foreground"
                              strokeWidth={1.5}
                            />
                          </Link>
                        ) : (
                          <span className="flex items-center gap-1">
                            <User className="size-3" strokeWidth={1.5} />
                            {item.userName || "Anonymous"}
                          </span>
                        )}
                        {item.userEmail && (
                          <span className="flex items-center gap-1 truncate">
                            <Mail className="size-3" strokeWidth={1.5} />
                            {item.userEmail}
                          </span>
                        )}
                        <span>
                          ·{" "}
                          {formatDistanceToNow(new Date(item.createdAt), {
                            addSuffix: true,
                          })}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {item.status !== "resolved" && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs text-emerald-500 hover:bg-emerald-500/10"
                        onClick={() =>
                          void handleStatusChange(item.id, "resolved")
                        }
                        disabled={isPending}
                      >
                        <CheckCircle2
                          className="mr-1 size-3.5"
                          strokeWidth={1.5}
                        />
                        Resolve
                      </Button>
                    )}
                    {item.status !== "archived" && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 text-xs text-muted-foreground hover:text-foreground"
                        onClick={() =>
                          void handleStatusChange(item.id, "archived")
                        }
                        disabled={isPending}
                      >
                        <Archive className="mr-1 size-3.5" strokeWidth={1.5} />
                        Archive
                      </Button>
                    )}
                  </div>
                </div>

                <div className="rounded-lg bg-muted/40 p-3 text-xs leading-relaxed text-foreground whitespace-pre-wrap">
                  {item.message}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

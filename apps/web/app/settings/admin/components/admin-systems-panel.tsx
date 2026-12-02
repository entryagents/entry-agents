"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  Area,
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  Activity,
  Download,
  FolderKanban,
  Mail,
  Plug,
  Send,
  Webhook,
} from "lucide-react";
import { toast } from "sonner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AdminChatTranscriptDialog } from "./admin-chat-transcript-dialog";
import type {
  AdminSystemsTelemetry,
  CountItem,
  DailySystemsPoint,
} from "@/lib/db/admin-systems-telemetry";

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

function DailySystemsTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: DailySystemsPoint }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[180px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-mono font-medium text-foreground">{row.date}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Emails sent</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {formatCount(row.emailsSent)}
          </span>
        </div>
        {row.emailsFailed > 0 ? (
          <div className="flex justify-between gap-4">
            <span className="font-sans text-muted-foreground">
              Emails failed
            </span>
            <span className="text-destructive">
              {formatCount(row.emailsFailed)}
            </span>
          </div>
        ) : null}
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Webhooks</span>
          <span className="text-foreground">{formatCount(row.webhooks)}</span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Diagnostics</span>
          <span className="text-amber-600 dark:text-amber-400">
            {formatCount(row.diagnostics)}
          </span>
        </div>
      </div>
    </div>
  );
}

function CountTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: CountItem }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="rounded-lg border border-border bg-popover/95 px-3 py-2 text-xs shadow-md backdrop-blur-xs">
      <p className="font-mono font-medium text-foreground">{row.name}</p>
      <p className="mt-0.5 font-mono tabular-nums text-muted-foreground">
        {formatCount(row.count)}
      </p>
    </div>
  );
}

export function AdminSystemsPanel() {
  const [data, setData] = useState<AdminSystemsTelemetry | null>(null);
  const [loading, setLoading] = useState(true);
  const [inspectChatId, setInspectChatId] = useState<string | null>(null);
  const [testTemplate, setTestTemplate] = useState("chat-failed");
  const [testRecipient, setTestRecipient] = useState("");
  const [sendingTest, setSendingTest] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/admin/systems-telemetry", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: AdminSystemsTelemetry | null) => {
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
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
        {Array.from({ length: 5 }).map((_, idx) => (
          <div
            key={idx}
            className="h-24 rounded-xl border border-border bg-card p-4"
          >
            <div className="h-3 w-20 rounded bg-muted/60" />
            <div className="mt-3 h-6 w-16 rounded bg-muted/70" />
          </div>
        ))}
      </div>
    );
  }

  if (!data) {
    return (
      <div className="rounded-xl border border-border bg-card p-6 text-center text-xs text-muted-foreground">
        Unable to load systems &amp; communications telemetry
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* KPI strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Emails delivered (30d)
            </span>
            <Mail className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(data.emails.sent30d)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {data.emails.deliveryRatePct.toFixed(1)}% success ·{" "}
            {formatCount(data.emails.failed30d)} failed
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Billing webhooks (30d)
            </span>
            <Webhook
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(data.webhooks.total30d)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(data.webhooks.byEventType.length)} event types
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Stream diagnostics (30d)
            </span>
            <Activity
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(data.diagnostics.total30d)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            Reconnects, stalls &amp; rollbacks
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Connected apps
            </span>
            <Plug className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(data.integrations.activeConnectedAccounts)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {data.integrations.oauthConversionPct.toFixed(0)}% OAuth success
            (30d)
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Projects &amp; shares
            </span>
            <FolderKanban
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(data.artifacts.totalProjects)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(data.artifacts.totalPublicShares)} public shared chats
          </p>
        </div>
      </div>

      {/* Charts row */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Daily systems activity (14d)
              </h3>
              <p className="text-xs text-muted-foreground">
                Transactional emails, inbound billing webhooks, and stream
                diagnostics
              </p>
            </div>
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-emerald-500" />
                Emails
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-stone-500" />
                Webhooks
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-amber-500" />
                Diagnostics
              </span>
            </div>
          </div>

          <div className="p-4">
            <div className="h-56 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart
                  data={data.daily14d}
                  margin={{ top: 8, right: 12, left: 4, bottom: 0 }}
                >
                  <CartesianGrid
                    stroke="var(--border)"
                    strokeDasharray="3 3"
                    strokeOpacity={0.55}
                    vertical={false}
                  />
                  <XAxis
                    dataKey="label"
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    width={48}
                    tickFormatter={(v: number) => formatCount(v)}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<DailySystemsTooltip />}
                  />
                  <Bar
                    dataKey="emailsSent"
                    fill="#10b981"
                    radius={[3, 3, 0, 0]}
                    maxBarSize={18}
                  />
                  <Bar
                    dataKey="webhooks"
                    fill="#78716c"
                    radius={[3, 3, 0, 0]}
                    maxBarSize={18}
                  />
                  <Area
                    type="monotone"
                    dataKey="diagnostics"
                    stroke="#f59e0b"
                    strokeWidth={2}
                    fill="#f59e0b"
                    fillOpacity={0.12}
                  />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="border-b border-border px-4 py-3">
            <h3 className="text-sm font-medium text-foreground">
              Diagnostics &amp; integrations
            </h3>
            <p className="text-xs text-muted-foreground">
              Top stream events (30d) and connected app toolkits
            </p>
          </div>
          <div className="p-4">
            {data.diagnostics.byEventType.length === 0 &&
            data.integrations.byToolkit.length === 0 ? (
              <div className="flex h-52 items-center justify-center text-xs text-muted-foreground">
                No diagnostic events or connected apps yet
              </div>
            ) : (
              <div className="h-56 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={
                      data.diagnostics.byEventType.length > 0
                        ? data.diagnostics.byEventType.slice(0, 7)
                        : data.integrations.byToolkit.slice(0, 7)
                    }
                    layout="vertical"
                    margin={{ top: 4, right: 16, left: 4, bottom: 0 }}
                  >
                    <CartesianGrid
                      stroke="var(--border)"
                      strokeDasharray="3 3"
                      strokeOpacity={0.55}
                      horizontal={false}
                    />
                    <XAxis
                      type="number"
                      tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                      axisLine={false}
                      tickLine={false}
                      tickFormatter={(v: number) => formatCount(v)}
                    />
                    <YAxis
                      type="category"
                      dataKey="name"
                      width={126}
                      tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <Tooltip
                      cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                      content={<CountTooltip />}
                    />
                    <Bar
                      dataKey="count"
                      fill="#78716c"
                      radius={[0, 4, 4, 0]}
                      maxBarSize={18}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Tabbed Audit Logs */}
      <Tabs defaultValue="emails" className="space-y-3">
        <TabsList className="h-auto w-full flex-wrap justify-start gap-1 rounded-lg border border-border/80 bg-muted/25 p-1">
          <TabsTrigger value="emails" className="text-xs">
            Recent emails ({formatCount(data.emails.recent.length)})
          </TabsTrigger>
          <TabsTrigger value="webhooks" className="text-xs">
            Billing webhooks ({formatCount(data.webhooks.recent.length)})
          </TabsTrigger>
          <TabsTrigger value="diagnostics" className="text-xs">
            Stream diagnostics ({formatCount(data.diagnostics.recent.length)})
          </TabsTrigger>
        </TabsList>

        <TabsContent value="emails">
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
              <span className="text-xs font-medium text-muted-foreground">
                Recent transactional emails
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={testTemplate}
                  onChange={(e) => setTestTemplate(e.target.value)}
                  aria-label="Test email template"
                  className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <option value="chat-failed">Run failed</option>
                  <option value="background-task-completed">
                    Background task finished
                  </option>
                  <option value="welcome">Welcome</option>
                  <option value="low-credit-balance">Low credit balance</option>
                  <option value="credits-depleted">Credits depleted</option>
                  <option value="new-location-login">New location login</option>
                  <option value="pull-request-opened">
                    Pull request opened
                  </option>
                  <option value="subscription-confirmed">
                    Subscription confirmed
                  </option>
                  <option value="subscription-cancelled">
                    Subscription cancelled
                  </option>
                  <option value="credit-topup-receipt">
                    Credit top-up receipt
                  </option>
                </select>
                <input
                  type="email"
                  value={testRecipient}
                  onChange={(e) => setTestRecipient(e.target.value)}
                  placeholder="Recipient email (optional)…"
                  aria-label="Test email recipient"
                  className="h-7 w-48 rounded-md border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                />
                <button
                  type="button"
                  disabled={sendingTest}
                  onClick={async () => {
                    setSendingTest(true);
                    try {
                      const trimmedTo = testRecipient.trim();
                      const res = await fetch("/api/admin/email-preview/send", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                          template: testTemplate,
                          ...(trimmedTo ? { to: trimmedTo } : {}),
                        }),
                      });
                      const body = (await res.json().catch(() => null)) as {
                        ok?: boolean;
                        result?: { status?: string; error?: string };
                        error?: string;
                      } | null;
                      if (res.ok && body?.ok) {
                        toast.success(
                          `Test "${testTemplate}" email sent${trimmedTo ? ` to ${trimmedTo}` : ""}`,
                        );
                      } else {
                        toast.error(
                          body?.result?.error ??
                            body?.error ??
                            "Failed to send test email",
                        );
                      }
                    } catch {
                      toast.error("Network error sending test email");
                    } finally {
                      setSendingTest(false);
                    }
                  }}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                >
                  <Send className="size-3.5" strokeWidth={1.5} />
                  {sendingTest ? "Sending…" : "Send test email"}
                </button>
                {data.emails.recent.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      const header = [
                        "id",
                        "to_email",
                        "template",
                        "subject",
                        "status",
                        "user_id",
                        "created_at",
                      ];
                      const csvRows = [
                        header.join(","),
                        ...data.emails.recent.map((row) =>
                          [
                            row.id,
                            JSON.stringify(row.toEmail),
                            JSON.stringify(row.template),
                            JSON.stringify(row.subject),
                            row.status,
                            row.userId ?? "",
                            row.createdAt,
                          ].join(","),
                        ),
                      ];
                      const blob = new Blob([csvRows.join("\n")], {
                        type: "text/csv;charset=utf-8",
                      });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = `entry-email-logs-${new Date().toISOString().slice(0, 10)}.csv`;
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
            <div className="overflow-x-auto">
              {data.emails.recent.length === 0 ? (
                <div className="p-6 text-center text-xs text-muted-foreground">
                  No transactional emails logged yet
                </div>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-border bg-muted/30 text-muted-foreground">
                    <tr>
                      <th className="px-4 py-2.5 font-medium">Recipient</th>
                      <th className="px-4 py-2.5 font-medium">Template</th>
                      <th className="px-4 py-2.5 font-medium">Subject</th>
                      <th className="px-4 py-2.5 font-medium">Status</th>
                      <th className="px-4 py-2.5 text-right font-medium">
                        When
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/60">
                    {data.emails.recent.map((row) => (
                      <tr key={row.id} className="hover:bg-muted/20">
                        <td className="px-4 py-2.5 font-mono text-foreground">
                          {row.userId ? (
                            <Link
                              href={`/settings/admin/users/${row.userId}`}
                              className="hover:underline"
                            >
                              {row.toEmail}
                            </Link>
                          ) : (
                            row.toEmail
                          )}
                        </td>
                        <td className="px-4 py-2.5 font-mono text-muted-foreground">
                          {row.template}
                        </td>
                        <td className="max-w-xs truncate px-4 py-2.5 text-foreground">
                          {row.subject}
                        </td>
                        <td className="px-4 py-2.5">
                          <span
                            className={`rounded border px-1.5 py-0.5 font-mono text-xs ${
                              row.status === "sent"
                                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                                : row.status === "failed"
                                  ? "border-destructive/30 bg-destructive/10 text-destructive"
                                  : "border-border bg-muted/40 text-muted-foreground"
                            }`}
                          >
                            {row.status}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                          {formatRelative(row.createdAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </TabsContent>

        <TabsContent value="webhooks">
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            {data.webhooks.recent.length > 0 ? (
              <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
                <span className="text-xs font-medium text-muted-foreground">
                  Recent billing webhooks
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const header = [
                      "id",
                      "event_type",
                      "event_key",
                      "processed_at",
                    ];
                    const csvRows = [
                      header.join(","),
                      ...data.webhooks.recent.map((row) =>
                        [
                          row.id,
                          JSON.stringify(row.eventType),
                          JSON.stringify(row.eventKey),
                          row.processedAt,
                        ].join(","),
                      ),
                    ];
                    const blob = new Blob([csvRows.join("\n")], {
                      type: "text/csv;charset=utf-8",
                    });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement("a");
                    a.href = url;
                    a.download = `entry-billing-webhooks-${new Date().toISOString().slice(0, 10)}.csv`;
                    a.click();
                    URL.revokeObjectURL(url);
                  }}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                >
                  <Download className="size-3.5" strokeWidth={1.5} />
                  Export CSV
                </button>
              </div>
            ) : null}
            <div className="overflow-x-auto">
              {data.webhooks.recent.length === 0 ? (
                <div className="p-6 text-center text-xs text-muted-foreground">
                  No billing webhooks processed yet
                </div>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-border bg-muted/30 text-muted-foreground">
                    <tr>
                      <th className="px-4 py-2.5 font-medium">Event type</th>
                      <th className="px-4 py-2.5 font-medium">
                        Idempotency key
                      </th>
                      <th className="px-4 py-2.5 text-right font-medium">
                        Processed
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/60 font-mono">
                    {data.webhooks.recent.map((row) => (
                      <tr key={row.id} className="hover:bg-muted/20">
                        <td className="px-4 py-2.5 font-medium text-foreground">
                          {row.eventType}
                        </td>
                        <td className="max-w-md truncate px-4 py-2.5 text-muted-foreground">
                          {row.eventKey}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums text-muted-foreground">
                          {formatRelative(row.processedAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </TabsContent>

        <TabsContent value="diagnostics">
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            {data.diagnostics.recent.length > 0 ? (
              <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
                <span className="text-xs font-medium text-muted-foreground">
                  Recent stream diagnostic events
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const header = [
                      "id",
                      "event_type",
                      "chat_id",
                      "user_id",
                      "created_at",
                    ];
                    const csvRows = [
                      header.join(","),
                      ...data.diagnostics.recent.map((row) =>
                        [
                          row.id,
                          JSON.stringify(row.eventType),
                          row.chatId,
                          row.userId,
                          row.createdAt,
                        ].join(","),
                      ),
                    ];
                    const blob = new Blob([csvRows.join("\n")], {
                      type: "text/csv;charset=utf-8",
                    });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement("a");
                    a.href = url;
                    a.download = `entry-stream-diagnostics-${new Date().toISOString().slice(0, 10)}.csv`;
                    a.click();
                    URL.revokeObjectURL(url);
                  }}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                >
                  <Download className="size-3.5" strokeWidth={1.5} />
                  Export CSV
                </button>
              </div>
            ) : null}
            <div className="overflow-x-auto">
              {data.diagnostics.recent.length === 0 ? (
                <div className="p-6 text-center text-xs text-muted-foreground">
                  Zero stream diagnostic events recorded
                </div>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-border bg-muted/30 text-muted-foreground">
                    <tr>
                      <th className="px-4 py-2.5 font-medium">Event type</th>
                      <th className="px-4 py-2.5 font-medium">Chat ID</th>
                      <th className="px-4 py-2.5 font-medium">User</th>
                      <th className="px-4 py-2.5 text-right font-medium">
                        When
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/60 font-mono">
                    {data.diagnostics.recent.map((row) => (
                      <tr key={row.id} className="hover:bg-muted/20">
                        <td className="px-4 py-2.5 font-medium text-foreground">
                          {row.eventType}
                        </td>
                        <td className="px-4 py-2.5 text-muted-foreground">
                          <button
                            type="button"
                            onClick={() => setInspectChatId(row.chatId)}
                            className="text-left font-mono text-foreground hover:underline"
                          >
                            {row.chatId}
                          </button>
                        </td>
                        <td className="px-4 py-2.5 text-muted-foreground">
                          <Link
                            href={`/settings/admin/users/${row.userId}`}
                            className="hover:underline"
                          >
                            {row.userId.slice(0, 14)}…
                          </Link>
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums text-muted-foreground">
                          {formatRelative(row.createdAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </TabsContent>
      </Tabs>

      <AdminChatTranscriptDialog
        chatId={inspectChatId}
        chatTitle={inspectChatId ? `Chat ${inspectChatId.slice(0, 12)}` : ""}
        open={inspectChatId !== null}
        onOpenChange={(open) => {
          if (!open) setInspectChatId(null);
        }}
      />
    </div>
  );
}

"use client";

import { useMemo, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  Blocks,
  Code2,
  GitPullRequest,
  Inbox,
  KeyRound,
  Plug,
  Sliders,
  Wrench,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type { AdminUserDeepTelemetry } from "@/lib/db/admin-user-deep-telemetry";
import type { AdminUserModelRow } from "@/lib/db/admin-user-detail";
import { formatUsd } from "@/lib/format-usd";

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

interface ModelRowPoint {
  modelId: string;
  shortName: string;
  spendUsd: number;
  totalTokens: number;
  events: number;
}

function UserModelTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: ModelRowPoint }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[190px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-mono font-medium text-foreground">
        {row.modelId}
      </p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Spend</span>
          <span className="font-medium text-emerald-600 dark:text-emerald-400">
            {formatUsd(row.spendUsd)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Tokens</span>
          <span className="text-foreground">
            {formatCount(row.totalTokens)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Events</span>
          <span className="text-muted-foreground">
            {formatCount(row.events)}
          </span>
        </div>
      </div>
    </div>
  );
}

function UserToolTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: { toolName: string; calls: number } }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="min-w-[160px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-1 font-mono font-medium text-foreground">
        {row.toolName}
      </p>
      <p className="font-mono tabular-nums text-muted-foreground">
        {formatCount(row.calls)} invocations
      </p>
    </div>
  );
}

export function UserBehaviorCharts({
  modelBreakdown,
  deep,
}: {
  modelBreakdown: AdminUserModelRow[];
  deep: AdminUserDeepTelemetry | null | undefined;
}) {
  const [modelMetric, setModelMetric] = useState<"spend" | "tokens">("spend");

  const modelData = useMemo<ModelRowPoint[]>(() => {
    return modelBreakdown
      .map((row) => ({
        modelId: row.modelId,
        shortName:
          row.modelId.length > 24
            ? `${row.modelId.slice(0, 22)}…`
            : row.modelId,
        spendUsd: row.estimatedCostUsd ?? 0,
        totalTokens: row.totalInputTokens + row.totalOutputTokens,
        events: row.eventCount,
      }))
      .sort((a, b) =>
        modelMetric === "spend"
          ? b.spendUsd - a.spendUsd
          : b.totalTokens - a.totalTokens,
      )
      .slice(0, 8);
  }, [modelBreakdown, modelMetric]);

  const topTools = deep?.topTools.slice(0, 8) ?? [];

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {/* Model comparison chart */}
      <Card className="rounded-xl border-border/70">
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-sm font-medium">
                Models used by this account
              </CardTitle>
              <CardDescription className="text-xs">
                Top models ranked by spend or token volume
              </CardDescription>
            </div>
            <div className="flex items-center gap-0.5 rounded-lg border border-border/80 bg-muted/25 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setModelMetric("spend")}
                className={`rounded-md px-2 py-1 font-medium transition-colors duration-150 ${
                  modelMetric === "spend"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Spend
              </button>
              <button
                type="button"
                onClick={() => setModelMetric("tokens")}
                className={`rounded-md px-2 py-1 font-medium transition-colors duration-150 ${
                  modelMetric === "tokens"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Tokens
              </button>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {modelData.length === 0 ? (
            <div className="flex h-48 items-center justify-center text-xs text-muted-foreground">
              No model usage recorded
            </div>
          ) : (
            <div
              style={{ height: Math.max(192, modelData.length * 30 + 20) }}
              className="w-full"
            >
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={modelData}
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
                    tickFormatter={(v: number) =>
                      modelMetric === "spend" ? formatUsd(v) : formatCount(v)
                    }
                  />
                  <YAxis
                    type="category"
                    dataKey="shortName"
                    width={150}
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<UserModelTooltip />}
                  />
                  <Bar
                    dataKey={
                      modelMetric === "spend" ? "spendUsd" : "totalTokens"
                    }
                    fill={modelMetric === "spend" ? "#10b981" : "#78716c"}
                    radius={[0, 4, 4, 0]}
                    maxBarSize={18}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Top tools & surface distribution */}
      <Card className="rounded-xl border-border/70">
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-2 text-sm font-medium">
                <Wrench
                  className="size-4 text-muted-foreground"
                  strokeWidth={1.5}
                />
                Top agent tools
              </CardTitle>
              <CardDescription className="text-xs">
                Tool invocations across recent conversations
              </CardDescription>
            </div>
            {deep ? (
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {formatCount(deep.billingAndUsage.totalToolCalls)} calls
              </span>
            ) : null}
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {topTools.length === 0 ? (
            <div className="flex h-44 items-center justify-center text-xs text-muted-foreground">
              No tool calls recorded
            </div>
          ) : (
            <div
              style={{ height: Math.max(176, topTools.length * 28 + 16) }}
              className="w-full"
            >
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={topTools}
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
                    dataKey="toolName"
                    width={126}
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<UserToolTooltip />}
                  />
                  <Bar
                    dataKey="calls"
                    fill="#78716c"
                    radius={[0, 4, 4, 0]}
                    maxBarSize={18}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}

          {deep ? (
            <div className="grid grid-cols-3 gap-2 border-t border-border/70 pt-3 font-mono text-xs tabular-nums">
              <div>
                <p className="font-sans text-muted-foreground">Client mix</p>
                <p className="mt-0.5 text-foreground">
                  {formatCount(deep.billingAndUsage.webTurns)} web ·{" "}
                  {formatCount(deep.billingAndUsage.desktopTurns)} desk
                </p>
              </div>
              <div>
                <p className="font-sans text-muted-foreground">Agent mix</p>
                <p className="mt-0.5 text-foreground">
                  {formatCount(deep.billingAndUsage.mainAgentTurns)} main ·{" "}
                  {formatCount(deep.billingAndUsage.subagentTurns)} sub
                </p>
              </div>
              <div>
                <p className="font-sans text-muted-foreground">Runs</p>
                <p className="mt-0.5 text-foreground">
                  <span className="text-emerald-600 dark:text-emerald-400">
                    {formatCount(deep.billingAndUsage.completedRuns)}
                  </span>{" "}
                  /{" "}
                  <span className="text-destructive">
                    {formatCount(deep.billingAndUsage.failedRuns)}
                  </span>{" "}
                  fail
                </p>
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

export function UserConfigAndImpactTab({
  deep,
}: {
  deep: AdminUserDeepTelemetry;
}) {
  const { codeImpact, billingAndUsage, preferences } = deep;

  return (
    <div className="space-y-4">
      {/* Code & Productivity Impact */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Card className="rounded-xl border-border/70 p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Active days (30d)
            </span>
            <Code2 className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(codeImpact.activeDays30d)}{" "}
            <span className="font-sans text-xs font-normal text-muted-foreground">
              / 30d
            </span>
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(codeImpact.uniqueIpsCount)} IPs ·{" "}
            {formatCount(codeImpact.uniqueCountries.length)} countries
          </p>
        </Card>

        <Card className="rounded-xl border-border/70 p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Code impact
            </span>
            <GitPullRequest
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-xl font-medium tabular-nums">
            <span className="text-emerald-600 dark:text-emerald-400">
              +{formatCount(codeImpact.totalLinesAdded)}
            </span>{" "}
            <span className="text-destructive">
              -{formatCount(codeImpact.totalLinesRemoved)}
            </span>
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(codeImpact.totalPrsOpened)} PRs (
            {formatCount(codeImpact.totalPrsMerged)} merged)
          </p>
        </Card>

        <Card className="rounded-xl border-border/70 p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Run latency
            </span>
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatDurationMs(codeImpact.avgRunDurationMs)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            P95 {formatDurationMs(codeImpact.p95RunDurationMs)} ·{" "}
            {formatCount(billingAndUsage.sandboxVcpus)} vCPU
          </p>
        </Card>

        <Card className="rounded-xl border-border/70 p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Compactions
            </span>
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(billingAndUsage.compactionCount)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(billingAndUsage.compactionTokensSaved)} tokens
            reclaimed
          </p>
        </Card>
      </div>

      {/* Repos worked on */}
      {codeImpact.distinctRepos.length > 0 && (
        <Card className="rounded-xl border-border/70">
          <CardHeader className="pb-3">
            <CardTitle className="text-sm font-medium">
              Repositories worked on (
              {formatCount(codeImpact.distinctRepos.length)})
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex flex-wrap gap-2">
              {codeImpact.distinctRepos.map((repo) => (
                <Badge
                  key={repo}
                  variant="outline"
                  className="font-mono text-xs font-normal"
                >
                  {repo}
                </Badge>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* MCP Servers & Plugins */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card className="rounded-xl border-border/70">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-sm font-medium">
              <Plug
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              MCP servers ({formatCount(deep.mcpServers.length)})
            </CardTitle>
          </CardHeader>
          <CardContent>
            {deep.mcpServers.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No MCP servers configured
              </p>
            ) : (
              <div className="space-y-2">
                {deep.mcpServers.map((srv) => (
                  <div
                    key={srv.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-mono font-medium text-foreground">
                        {srv.name}
                      </p>
                      <p className="text-muted-foreground">
                        {srv.transport}
                        {srv.lastToolCount !== null
                          ? ` · ${formatCount(srv.lastToolCount)} tools`
                          : ""}
                      </p>
                    </div>
                    <Badge
                      variant="outline"
                      className={
                        srv.lastConnectionError
                          ? "border-destructive/40 text-destructive"
                          : srv.enabled
                            ? "border-emerald-500/30 text-emerald-600 dark:text-emerald-400"
                            : "text-muted-foreground"
                      }
                    >
                      {srv.lastConnectionError
                        ? "Error"
                        : srv.enabled
                          ? "Enabled"
                          : "Disabled"}
                    </Badge>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="rounded-xl border-border/70">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-sm font-medium">
              <Blocks
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              Plugins ({formatCount(deep.plugins.length)})
            </CardTitle>
          </CardHeader>
          <CardContent>
            {deep.plugins.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No custom or overridden plugins
              </p>
            ) : (
              <div className="space-y-2">
                {deep.plugins.map((plg) => (
                  <div
                    key={plg.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-foreground">
                        {plg.name}{" "}
                        <span className="font-mono text-muted-foreground">
                          ({plg.source})
                        </span>
                      </p>
                      <p className="font-mono text-muted-foreground tabular-nums">
                        {formatCount(plg.triggerCount)} triggers
                      </p>
                    </div>
                    <Badge variant="outline" className="text-xs font-normal">
                      {plg.enabled ? "Enabled" : "Disabled"}
                    </Badge>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Vault Secrets Metadata + User Preferences */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card className="rounded-xl border-border/70">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-sm font-medium">
              <KeyRound
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              Vault secrets ({formatCount(deep.secretsSummary.length)})
            </CardTitle>
            <CardDescription className="text-xs">
              Key names and usage counts only — values remain encrypted
            </CardDescription>
          </CardHeader>
          <CardContent>
            {deep.secretsSummary.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No saved vault secrets
              </p>
            ) : (
              <div className="space-y-2">
                {deep.secretsSummary.map((sec) => (
                  <div
                    key={sec.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs"
                  >
                    <span className="truncate font-mono font-medium text-foreground">
                      {sec.name}
                    </span>
                    <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                      {formatCount(sec.usageCount)} uses
                      {sec.injectInSandbox ? " · sandbox" : ""}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="rounded-xl border-border/70">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-sm font-medium">
              <Sliders
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              User preferences
            </CardTitle>
          </CardHeader>
          <CardContent>
            {!preferences ? (
              <p className="text-xs text-muted-foreground">
                Using default platform settings
              </p>
            ) : (
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div>
                  <p className="text-muted-foreground">Default model</p>
                  <p className="mt-0.5 truncate font-mono text-foreground">
                    {preferences.defaultModelId ?? "Platform default"}
                  </p>
                </div>
                <div>
                  <p className="text-muted-foreground">Permission mode</p>
                  <p className="mt-0.5 font-mono text-foreground">
                    {preferences.defaultPermissionMode}
                  </p>
                </div>
                <div>
                  <p className="text-muted-foreground">Auto commit / PR</p>
                  <p className="mt-0.5 text-foreground">
                    {preferences.autoCommitPush ? "Commit on" : "Commit off"} ·{" "}
                    {preferences.autoCreatePr ? "PR on" : "PR off"}
                  </p>
                </div>
                <div>
                  <p className="text-muted-foreground">Alerts / public usage</p>
                  <p className="mt-0.5 text-foreground">
                    {preferences.alertsEnabled ? "Alerts on" : "Alerts off"} ·{" "}
                    {preferences.publicUsageEnabled ? "Public" : "Private"}
                  </p>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Feedback history */}
      {deep.feedbackItems.length > 0 && (
        <Card className="rounded-xl border-border/70">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-sm font-medium">
              <Inbox
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              Submitted feedback ({formatCount(deep.feedbackItems.length)})
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {deep.feedbackItems.map((fb) => (
              <div
                key={fb.id}
                className="rounded-lg border border-border/70 bg-muted/20 p-3 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Badge variant="outline" className="text-xs font-normal">
                      {fb.category}
                    </Badge>
                    {fb.sentiment ? (
                      <span className="text-muted-foreground">
                        {fb.sentiment}
                      </span>
                    ) : null}
                    {fb.title ? (
                      <span className="font-medium text-foreground">
                        {fb.title}
                      </span>
                    ) : null}
                  </div>
                  <span className="font-mono text-muted-foreground">
                    {fb.status}
                  </span>
                </div>
                <p className="mt-1.5 text-muted-foreground">{fb.message}</p>
              </div>
            ))}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

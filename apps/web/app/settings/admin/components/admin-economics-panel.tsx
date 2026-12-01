"use client";

import { useEffect, useState } from "react";
import {
  Area,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ComposedChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  Clock,
  Coins,
  Download,
  Flame,
  TrendingUp,
  Wallet,
} from "lucide-react";
import type {
  AdminDeepAnalytics,
  CreditLotKindSummary,
  DailyCreditFlowPoint,
  PlanEconomicsRow,
} from "@/lib/db/admin-deep-analytics";

function formatCents(cents: number): string {
  const usd = cents / 100;
  return `$${usd.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatUsdNum(usd: number): string {
  const neg = usd < 0;
  const abs = Math.abs(usd);
  return `${neg ? "-" : ""}$${abs.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function PlanEconomicsTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: PlanEconomicsRow }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  return (
    <div className="min-w-[196px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-medium text-foreground">
        {row.planName} ({formatCount(row.users)} users)
      </p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Est. MRR</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {formatUsdNum(row.mrrUsd)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">30d LLM cost</span>
          <span className="text-foreground">
            {formatUsdNum(row.llmSpend30dUsd)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Avg / user</span>
          <span className="text-muted-foreground">
            {formatUsdNum(row.avgSpendPerUserUsd)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">30d turns</span>
          <span className="text-muted-foreground">
            {formatCount(row.usageEvents30d)}
          </span>
        </div>
      </div>
    </div>
  );
}

function CreditFlowTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: DailyCreditFlowPoint }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  return (
    <div className="min-w-[196px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-mono font-medium text-foreground">{row.date}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Usage burn</span>
          <span className="font-medium text-foreground">
            {formatUsdNum(row.burnUsd)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Top-ups</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {formatUsdNum(row.topupsUsd)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Grants</span>
          <span className="text-muted-foreground">
            {formatUsdNum(row.grantsUsd)}
          </span>
        </div>
        {row.expiredUsd > 0 ? (
          <div className="flex items-center justify-between gap-4">
            <span className="font-sans text-muted-foreground">Expired</span>
            <span className="text-amber-600 dark:text-amber-400">
              {formatUsdNum(row.expiredUsd)}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function LotKindTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{
    payload?: CreditLotKindSummary & { remainingUsd: number };
  }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  const pctLeft =
    row.originalCents > 0 ? (row.remainingCents / row.originalCents) * 100 : 0;

  return (
    <div className="min-w-[196px] rounded-lg border border-border bg-popover/95 p-3 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-2 font-medium text-foreground">{row.label}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Remaining</span>
          <span className="font-medium text-foreground">
            {formatCents(row.remainingCents)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Original</span>
          <span className="text-muted-foreground">
            {formatCents(row.originalCents)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Active lots</span>
          <span className="text-foreground">{formatCount(row.lotCount)}</span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="font-sans text-muted-foreground">Unspent</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {pctLeft.toFixed(1)}%
          </span>
        </div>
      </div>
    </div>
  );
}

const LOT_COLORS: Record<CreditLotKindSummary["kind"], string> = {
  plan: "#10b981",
  purchased: "#78716c",
  gifted: "#a8a29e",
  free: "#d6d3d1",
};

export function AdminEconomicsPanel({
  initialEconomics,
}: {
  initialEconomics?: AdminDeepAnalytics["economics"];
}) {
  const [economics, setEconomics] = useState<
    AdminDeepAnalytics["economics"] | null
  >(initialEconomics ?? null);
  const [loading, setLoading] = useState(!initialEconomics);

  useEffect(() => {
    if (initialEconomics) return;
    let cancelled = false;
    fetch("/api/admin/deep-analytics", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: AdminDeepAnalytics | null) => {
        if (!cancelled && json?.economics) {
          setEconomics(json.economics);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [initialEconomics]);

  if (loading && !economics) {
    return (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, idx) => (
          <div
            key={idx}
            className="h-24 rounded-xl border border-border bg-card p-4"
          >
            <div className="h-3 w-24 rounded bg-muted/60" />
            <div className="mt-3 h-6 w-20 rounded bg-muted/70" />
          </div>
        ))}
      </div>
    );
  }

  if (!economics) {
    return (
      <div className="rounded-xl border border-border bg-card p-6 text-center text-xs text-muted-foreground">
        Unable to load credit flow and unit economics
      </div>
    );
  }

  const lotChartData = economics.lotsByKind.map((row) => ({
    ...row,
    remainingUsd: Math.round(row.remainingCents) / 100,
  }));

  const netCashIn30dCents = economics.topups30dCents;
  const issuedTotal30dCents =
    economics.topups30dCents + economics.grants30dCents;

  function handleExportFlowCsv() {
    if (!economics) return;
    const header = "date,burn_usd,topups_usd,grants_usd,expired_usd";
    const lines = economics.dailyFlow30d.map((r) =>
      [r.date, r.burnUsd, r.topupsUsd, r.grantsUsd, r.expiredUsd].join(","),
    );
    const blob = new Blob([[header, ...lines].join("\n")], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `credit-flow-30d-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-4">
      {/* KPI strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Est. gross margin (30d)
            </span>
            <TrendingUp
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p
            className={`mt-2 font-mono text-2xl font-medium tracking-tight tabular-nums ${
              economics.grossMarginPct >= 50
                ? "text-emerald-600 dark:text-emerald-400"
                : economics.grossMarginPct >= 0
                  ? "text-foreground"
                  : "text-destructive"
            }`}
          >
            {economics.grossMarginPct.toFixed(1)}%
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatUsdNum(economics.netContribution30dUsd)} net ·{" "}
            {formatUsdNum(economics.llmCost30dUsd)} LLM
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Active credit liability
            </span>
            <Wallet
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tracking-tight tabular-nums text-foreground">
            {formatCents(economics.totalLiabilityCents)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(
              economics.lotsByKind.reduce((s, r) => s + r.lotCount, 0),
            )}{" "}
            active lots
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              30d credit burn
            </span>
            <Flame className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tracking-tight tabular-nums text-foreground">
            {formatCents(economics.burn30dCents)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCents(Math.round(economics.burn30dCents / 30))} / day avg
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              30d top-ups &amp; grants
            </span>
            <Coins className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tracking-tight tabular-nums text-foreground">
            {formatCents(issuedTotal30dCents)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCents(netCashIn30dCents)} top-ups ·{" "}
            {formatCents(economics.grants30dCents)} grants
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Expiring soon
            </span>
            <Clock className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tracking-tight tabular-nums text-foreground">
            {formatCents(economics.expiring7dCents)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            Within 7d · {formatCents(economics.expiring30dCents)} within 30d
          </p>
        </div>
      </div>

      {/* Charts grid */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* Daily burn vs issuance */}
        <div className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Daily credit flow (30d)
              </h3>
              <p className="text-xs text-muted-foreground">
                Daily usage burn compared against top-ups and plan/free grants
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-stone-500" />
                Burn
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-emerald-500" />
                Top-ups
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-stone-400/60" />
                Grants
              </span>
              <button
                type="button"
                onClick={handleExportFlowCsv}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted"
              >
                <Download className="size-3" strokeWidth={1.5} />
                CSV
              </button>
            </div>
          </div>

          <div className="p-4">
            <div className="h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart
                  data={economics.dailyFlow30d}
                  margin={{ top: 8, right: 12, left: 4, bottom: 0 }}
                >
                  <defs>
                    <linearGradient
                      id="creditBurnArea"
                      x1="0"
                      y1="0"
                      x2="0"
                      y2="1"
                    >
                      <stop
                        offset="5%"
                        stopColor="#78716c"
                        stopOpacity={0.28}
                      />
                      <stop
                        offset="95%"
                        stopColor="#78716c"
                        stopOpacity={0.02}
                      />
                    </linearGradient>
                  </defs>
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
                    minTickGap={24}
                  />
                  <YAxis
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    width={64}
                    tickFormatter={(v: number) => formatUsdNum(v)}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<CreditFlowTooltip />}
                  />
                  <Bar
                    dataKey="grantsUsd"
                    stackId="inflow"
                    fill="#a8a29e"
                    fillOpacity={0.55}
                    radius={[0, 0, 0, 0]}
                    maxBarSize={16}
                  />
                  <Bar
                    dataKey="topupsUsd"
                    stackId="inflow"
                    fill="#10b981"
                    radius={[3, 3, 0, 0]}
                    maxBarSize={16}
                  />
                  <Area
                    type="monotone"
                    dataKey="burnUsd"
                    stroke="#78716c"
                    strokeWidth={2}
                    fill="url(#creditBurnArea)"
                    activeDot={{ r: 4, strokeWidth: 0 }}
                  />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>

        {/* Active Credit Lots Breakdown */}
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="border-b border-border px-4 py-3">
            <h3 className="text-sm font-medium text-foreground">
              Active credit lots by bucket
            </h3>
            <p className="text-xs text-muted-foreground">
              Unexpired FEFO balances across all users
            </p>
          </div>

          <div className="p-4">
            <div className="h-44 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={lotChartData}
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
                    tickFormatter={(v: number) => `$${v}`}
                  />
                  <YAxis
                    type="category"
                    dataKey="label"
                    width={112}
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<LotKindTooltip />}
                  />
                  <Bar
                    dataKey="remainingUsd"
                    radius={[0, 4, 4, 0]}
                    maxBarSize={20}
                  >
                    {lotChartData.map((row) => (
                      <Cell key={row.kind} fill={LOT_COLORS[row.kind]} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>

            <div className="mt-3 space-y-2 border-t border-border/70 pt-3">
              {economics.lotsByKind.map((row) => (
                <div
                  key={row.kind}
                  className="flex items-center justify-between text-xs"
                >
                  <span className="text-muted-foreground">
                    {row.label}{" "}
                    <span className="font-mono tabular-nums">
                      ({formatCount(row.lotCount)})
                    </span>
                  </span>
                  <span className="font-mono font-medium tabular-nums text-foreground">
                    {formatCents(row.remainingCents)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Plan Unit Economics: MRR vs 30d LLM Cost */}
      {economics.planEconomics.length > 0 ? (
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Plan unit economics (30d)
              </h3>
              <p className="text-xs text-muted-foreground">
                Estimated monthly subscription revenue compared against actual
                30d LLM provider spend by plan tier
              </p>
            </div>
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-emerald-500" />
                Est. MRR
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-stone-500" />
                30d LLM cost
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 p-4 lg:grid-cols-12">
            <div className="h-52 w-full lg:col-span-5">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={economics.planEconomics}
                  margin={{ top: 8, right: 12, left: 4, bottom: 0 }}
                >
                  <CartesianGrid
                    stroke="var(--border)"
                    strokeDasharray="3 3"
                    strokeOpacity={0.55}
                    vertical={false}
                  />
                  <XAxis
                    dataKey="planName"
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    width={60}
                    tickFormatter={(v: number) => `$${v}`}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--muted)", fillOpacity: 0.35 }}
                    content={<PlanEconomicsTooltip />}
                  />
                  <Bar
                    dataKey="mrrUsd"
                    fill="#10b981"
                    radius={[4, 4, 0, 0]}
                    maxBarSize={28}
                  />
                  <Bar
                    dataKey="llmSpend30dUsd"
                    fill="#78716c"
                    radius={[4, 4, 0, 0]}
                    maxBarSize={28}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>

            <div className="overflow-x-auto lg:col-span-7">
              <table className="w-full min-w-[460px] text-left text-xs">
                <thead>
                  <tr className="border-b border-border/70 text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">Plan</th>
                    <th className="py-2 px-3 text-right font-medium">Users</th>
                    <th className="py-2 px-3 text-right font-medium">
                      Est. MRR
                    </th>
                    <th className="py-2 px-3 text-right font-medium">
                      30d LLM cost
                    </th>
                    <th className="py-2 px-3 text-right font-medium">
                      Avg / user
                    </th>
                    <th className="py-2 pl-3 text-right font-medium">
                      30d turns
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60 font-mono tabular-nums">
                  {economics.planEconomics.map((row) => (
                    <tr key={row.planId}>
                      <td className="py-2.5 pr-3 font-sans font-medium text-foreground">
                        {row.planName}
                      </td>
                      <td className="py-2.5 px-3 text-right text-foreground">
                        {formatCount(row.users)}
                      </td>
                      <td className="py-2.5 px-3 text-right text-emerald-600 dark:text-emerald-400">
                        {formatUsdNum(row.mrrUsd)}
                      </td>
                      <td className="py-2.5 px-3 text-right text-foreground">
                        {formatUsdNum(row.llmSpend30dUsd)}
                      </td>
                      <td className="py-2.5 px-3 text-right text-muted-foreground">
                        {formatUsdNum(row.avgSpendPerUserUsd)}
                      </td>
                      <td className="py-2.5 pl-3 text-right text-muted-foreground">
                        {formatCount(row.usageEvents30d)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2.5 text-xs text-muted-foreground">
                <span>
                  Est. 30d revenue (MRR + top-ups):{" "}
                  <span className="font-mono font-medium tabular-nums text-foreground">
                    {formatUsdNum(economics.estimatedRevenue30dUsd)}
                  </span>
                </span>
                <span>
                  Net contribution:{" "}
                  <span
                    className={`font-mono font-medium tabular-nums ${
                      economics.netContribution30dUsd >= 0
                        ? "text-emerald-600 dark:text-emerald-400"
                        : "text-destructive"
                    }`}
                  >
                    {formatUsdNum(economics.netContribution30dUsd)}
                  </span>
                </span>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

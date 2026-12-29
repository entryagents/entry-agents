"use client";

import {
  AlertTriangle,
  ArrowLeft,
  Download,
  ExternalLink,
  Loader2,
  Minus,
  Plus,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  adjustAdminUserCredit,
  getAdminUserDetail,
  setAdminUserPlan,
} from "@/lib/admin/actions";
import {
  ACTIVE_PLAN_IDS,
  PLAN_CATALOG,
  type PlanId,
} from "@/lib/billing/plans";
import type { AdminUserDeepTelemetry } from "@/lib/db/admin-user-deep-telemetry";
import type {
  AdminUserModelCallRow,
  AdminUserModelRow,
  AdminUserProfile,
  AdminUserSessionRow,
  AdminUserUsageDayRow,
} from "@/lib/db/admin-user-detail";
import { formatUsd, formatUsdCents } from "@/lib/format-usd";
import { cn } from "@/lib/utils";
import { AdminStatCard } from "./admin-stat-card";
import {
  UserAuthSessionsCard,
  UserChatsCard,
  UserConnectedAccountsCard,
  UserCreditLedgerCard,
  UserCreditLotsCard,
  UserWorkflowRunsCard,
} from "./admin-user-deep-sections";
import {
  UserClientEventsCard,
  UserEmailsAndAppsCard,
} from "./components/admin-user-activity-cards";
import { UserActivityHeatmapCard } from "./components/admin-user-activity-heatmap";
import { UserCreditRunwayCard } from "./components/user-credit-runway-card";
import {
  UserBehaviorCharts,
  UserConfigAndImpactTab,
} from "./components/admin-user-charts";
import { UserVitalsAndCompactionCard } from "./components/admin-user-vitals-compaction-card";

const formatFullTokens = (value: number) =>
  Math.round(value).toLocaleString("en-US");

function formatDate(date: Date): string {
  return new Date(date).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function formatDateTime(date: Date): string {
  return new Date(date).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function initialsFor(profile: AdminUserProfile): string {
  const source = profile.name ?? profile.username;
  return source.slice(0, 2).toUpperCase();
}

const SESSION_STATUS_BADGE_CLASS: Record<
  AdminUserSessionRow["status"],
  string
> = {
  running: "border-border bg-muted text-foreground/70",
  completed: "border-emerald-500/30 bg-emerald-500/10 text-emerald-500",
  failed: "border-destructive/30 bg-destructive/10 text-destructive",
  archived: "border-muted-foreground/30 bg-muted text-muted-foreground",
};

interface UserDetailState {
  profile: AdminUserProfile | null;
  usageTrend: AdminUserUsageDayRow[];
  modelBreakdown: AdminUserModelRow[];
  modelCallLog: AdminUserModelCallRow[];
  sessions: AdminUserSessionRow[];
  deepTelemetry?: AdminUserDeepTelemetry | null;
}

function UserUsageTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: AdminUserUsageDayRow }>;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;

  return (
    <div className="min-w-[175px] rounded-lg border border-border bg-popover/95 p-2.5 text-xs shadow-md backdrop-blur-xs">
      <p className="mb-1.5 font-medium text-foreground">{row.date}</p>
      <div className="space-y-1 font-mono tabular-nums">
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Tokens</span>
          <span className="font-medium text-foreground">
            {formatFullTokens(row.totalTokens)}
          </span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="font-sans text-muted-foreground">Spend</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {formatUsd(row.estimatedCostUsd)}
          </span>
        </div>
      </div>
    </div>
  );
}

function UsageTrendChart({
  usageTrend,
}: {
  usageTrend: AdminUserUsageDayRow[];
}) {
  const [mode, setMode] = useState<"tokens" | "spend">("tokens");

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-end">
        <div className="flex items-center gap-0.5 rounded-lg border border-border/80 bg-muted/25 p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setMode("tokens")}
            className={cn(
              "rounded-md px-2.5 py-1 font-medium transition-colors duration-150",
              mode === "tokens"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            Tokens
          </button>
          <button
            type="button"
            onClick={() => setMode("spend")}
            className={cn(
              "rounded-md px-2.5 py-1 font-medium transition-colors duration-150",
              mode === "spend"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            Spend (USD)
          </button>
        </div>
      </div>

      <div className="h-[240px] w-full">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart
            data={usageTrend}
            margin={{ top: 8, right: 12, left: 16, bottom: 0 }}
          >
            <defs>
              <linearGradient id="userUsageGrad" x1="0" y1="0" x2="0" y2="1">
                <stop
                  offset="0%"
                  stopColor={mode === "spend" ? "#10b981" : "#78716c"}
                  stopOpacity={0.28}
                />
                <stop
                  offset="100%"
                  stopColor={mode === "spend" ? "#10b981" : "#78716c"}
                  stopOpacity={0}
                />
              </linearGradient>
            </defs>
            <CartesianGrid
              strokeDasharray="3 3"
              vertical={false}
              stroke="currentColor"
              strokeOpacity={0.1}
            />
            <XAxis
              dataKey="date"
              tickLine={false}
              axisLine={false}
              minTickGap={24}
              tickFormatter={(v: string) => v.slice(5)}
              tick={{
                fontSize: 11,
                fill: "currentColor",
                opacity: 0.55,
                fontFamily: "var(--font-mono, monospace)",
              }}
            />
            <YAxis
              tickLine={false}
              axisLine={false}
              width={90}
              tickFormatter={(v: number) =>
                mode === "spend" ? formatUsd(v) : formatFullTokens(v)
              }
              tick={{
                fontSize: 11,
                fill: "currentColor",
                opacity: 0.55,
                fontFamily: "var(--font-mono, monospace)",
              }}
            />
            <Tooltip
              cursor={{
                stroke: "currentColor",
                strokeOpacity: 0.2,
                strokeDasharray: "3 3",
              }}
              content={<UserUsageTooltip />}
            />
            <Area
              type="monotone"
              dataKey={mode === "spend" ? "estimatedCostUsd" : "totalTokens"}
              stroke={mode === "spend" ? "#10b981" : "#78716c"}
              strokeWidth={2}
              fill="url(#userUsageGrad)"
              activeDot={{ r: 4, strokeWidth: 2 }}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

/**
 * Admin drill-down: one user's full profile, daily usage trend, per-model
 * breakdown, and recent sessions. Linked from the Users tab's lookup and
 * signups tables so "how much has this person used, and on what" is one
 * click away instead of a database query.
 */
/**
 * Admin-only plan override control. Lets support change a user's plan
 * tier directly (model access takes effect immediately -- see
 * modelAccess on PLAN_CATALOG and the free-tier gate in
 * app/workflows/chat.ts) for cases like a missed Paystack webhook or
 * comping an account. On upgrade to a costlier plan, offers to also
 * grant that plan's credit (since the admin action itself doesn't touch
 * Paystack/billing cycle state -- see setAdminUserPlan's doc comment).
 */
function PlanManagementCard({
  userId,
  profile,
  onChanged,
}: {
  userId: string;
  profile: AdminUserProfile;
  onChanged: (update: { plan: string; creditBalanceCents: number }) => void;
}) {
  const [selectedPlan, setSelectedPlan] = useState<PlanId>(
    (profile.plan as PlanId) ?? "free",
  );
  const [durationDaysInput, setDurationDaysInput] = useState("30");
  const [grantCredit, setGrantCredit] = useState(true);
  const [decreaseBalance, setDecreaseBalance] = useState(false);
  const [decreaseAmountInput, setDecreaseAmountInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedPlan((profile.plan as PlanId) ?? "free");
    setDecreaseBalance(false);
    setDecreaseAmountInput("");
  }, [profile.plan]);

  const currentPlanDef = PLAN_CATALOG[(profile.plan as PlanId) ?? "free"];
  const targetPlanDef = PLAN_CATALOG[selectedPlan];
  const isUpgradeInPrice =
    targetPlanDef.priceUsdCents > currentPlanDef.priceUsdCents;
  const isDowngradeInPrice =
    targetPlanDef.priceUsdCents < currentPlanDef.priceUsdCents;
  const isChanged = selectedPlan !== profile.plan;
  const isPaidSelection = selectedPlan !== "free";

  const parsedDurationDays = Number.parseInt(durationDaysInput, 10);
  const isDurationValid =
    !isPaidSelection ||
    (Number.isFinite(parsedDurationDays) &&
      parsedDurationDays >= 1 &&
      parsedDurationDays <= 31);

  const parsedDecreaseAmountCents = Math.round(
    (Number.parseFloat(decreaseAmountInput) || 0) * 100,
  );
  const isDecreaseAmountValid =
    !decreaseBalance ||
    (parsedDecreaseAmountCents > 0 &&
      Number.isFinite(parsedDecreaseAmountCents));

  async function handleSave() {
    setSaving(true);
    setSaveError(null);
    try {
      const grantCents =
        isChanged && grantCredit && isUpgradeInPrice
          ? targetPlanDef.creditGrantCents
          : 0;
      const debitCents =
        isChanged && isDowngradeInPrice && decreaseBalance
          ? parsedDecreaseAmountCents
          : 0;

      if (debitCents > 0 && !isDecreaseAmountValid) {
        setSaveError("Enter a valid amount to decrease.");
        setSaving(false);
        return;
      }

      if (!isDurationValid) {
        setSaveError("Enter an expiration between 1 and 31 days.");
        setSaving(false);
        return;
      }

      const result = await setAdminUserPlan(
        userId,
        selectedPlan,
        grantCents,
        debitCents,
        isPaidSelection ? parsedDurationDays : null,
      );
      onChanged(result);
      setDecreaseBalance(false);
      setDecreaseAmountInput("");
    } catch (err) {
      setSaveError(
        err instanceof Error ? err.message : "Failed to update plan.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Plan &amp; credit</CardTitle>
        <CardDescription>
          Edit the recorded plan and expiration window.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span className="text-muted-foreground">Recorded balance</span>
          <span className="font-medium font-mono tabular-nums">
            {formatUsdCents(profile.creditBalanceCents)}
          </span>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-[160px]">
            <p className="mb-1.5 text-xs text-muted-foreground">Plan</p>
            <Select
              value={selectedPlan}
              onValueChange={(value) => setSelectedPlan(value as PlanId)}
            >
              <SelectTrigger className="w-full">
                <SelectValue placeholder="Select a plan" />
              </SelectTrigger>
              <SelectContent>
                {ACTIVE_PLAN_IDS.map((id) => (
                  <SelectItem key={id} value={id}>
                    {PLAN_CATALOG[id].name}
                    {PLAN_CATALOG[id].priceUsdCents > 0
                      ? ` — $${(PLAN_CATALOG[id].priceUsdCents / 100).toFixed(2)}/${PLAN_CATALOG[id].cadence === "weekly" ? "7d" : "mo"}`
                      : " — Free"}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {isPaidSelection && (
            <div className="w-32">
              <p className="mb-1.5 text-xs text-muted-foreground">
                Expires in (1–31d)
              </p>
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={31}
                step={1}
                value={durationDaysInput}
                onChange={(e) => setDurationDaysInput(e.target.value)}
                className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm font-mono tabular-nums"
              />
            </div>
          )}

          <Button
            onClick={handleSave}
            disabled={
              (!isChanged && !isPaidSelection) ||
              saving ||
              !isDecreaseAmountValid ||
              !isDurationValid
            }
          >
            {saving ? (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" />
            ) : null}
            Save plan
          </Button>
        </div>

        {isChanged && isUpgradeInPrice && (
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <input
              type="checkbox"
              checked={grantCredit}
              onChange={(e) => setGrantCredit(e.target.checked)}
              className="size-3.5"
            />
            Also grant {targetPlanDef.name}&apos;s credit (
            {formatUsdCents(targetPlanDef.creditGrantCents)}) -- for comping
            this account or fixing a missed payment webhook.
          </label>
        )}

        {isChanged && isDowngradeInPrice && (
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              <input
                type="checkbox"
                checked={decreaseBalance}
                onChange={(e) => setDecreaseBalance(e.target.checked)}
                className="size-3.5"
              />
              Also decrease this user&apos;s balance -- e.g. clawing back unused
              credit on a downgrade.
            </label>

            {decreaseBalance && (
              <div className="flex items-center gap-2 pl-6">
                <span className="text-sm text-muted-foreground">$</span>
                <input
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="0.01"
                  value={decreaseAmountInput}
                  onChange={(e) => setDecreaseAmountInput(e.target.value)}
                  placeholder="0.00"
                  className="w-24 rounded-md border border-input bg-background px-2 py-1 text-sm"
                />
                <span className="text-xs text-muted-foreground">
                  Amount to decrease (capped at their current balance of{" "}
                  {formatUsdCents(profile.creditBalanceCents)})
                </span>
              </div>
            )}

            {decreaseBalance && !isDecreaseAmountValid && (
              <p className="pl-6 text-xs text-destructive">
                Enter an amount greater than $0.
              </p>
            )}
          </div>
        )}

        {isChanged && !isUpgradeInPrice && !isDowngradeInPrice && (
          <p className="text-xs text-muted-foreground">
            Lateral plan change -- model access changes only, credit balance is
            left untouched.
          </p>
        )}

        {saveError && <p className="text-sm text-destructive">{saveError}</p>}
      </CardContent>
    </Card>
  );
}

/**
 * Standalone add/remove credit control -- for one-off corrections (e.g.
 * crediting a user back for a billing bug, or clawing back a mistaken
 * grant) that aren't tied to a plan change. Always logged as an
 * "admin_adjustment" ledger entry with an optional reason for the audit
 * trail. Remove is capped server-side at the user's current balance.
 */
function CreditAdjustmentCard({
  userId,
  creditBalanceCents,
  onChanged,
}: {
  userId: string;
  creditBalanceCents: number;
  onChanged: (creditBalanceCents: number) => void;
}) {
  const [amountInput, setAmountInput] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState<"add" | "remove" | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [lastSuccess, setLastSuccess] = useState<string | null>(null);

  const parsedAmountCents = Math.round(
    (Number.parseFloat(amountInput) || 0) * 100,
  );
  const isAmountValid =
    parsedAmountCents > 0 && Number.isFinite(parsedAmountCents);

  async function handleAdjust(direction: "add" | "remove") {
    if (!isAmountValid) {
      setSaveError("Enter an amount greater than $0.");
      return;
    }
    setSaving(direction);
    setSaveError(null);
    setLastSuccess(null);
    try {
      const result = await adjustAdminUserCredit(
        userId,
        direction,
        parsedAmountCents,
        reason,
      );
      onChanged(result.creditBalanceCents);
      setLastSuccess(
        `${direction === "add" ? "Added" : "Removed"} $${(parsedAmountCents / 100).toFixed(2)}. New balance: ${formatUsdCents(result.creditBalanceCents)}.`,
      );
      setAmountInput("");
      setReason("");
    } catch (err) {
      setSaveError(
        err instanceof Error ? err.message : "Failed to adjust credit.",
      );
    } finally {
      setSaving(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Add / remove credit</CardTitle>
        <CardDescription>
          One-off manual correction to this user&apos;s balance. Logged in the
          ledger with your admin id and the reason below.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span className="text-muted-foreground">Current balance</span>
          <span className="font-medium">
            {formatUsdCents(creditBalanceCents)}
          </span>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <div>
            <p className="mb-1.5 text-xs text-muted-foreground">Amount</p>
            <div className="flex items-center gap-1.5">
              <span className="text-sm text-muted-foreground">$</span>
              <input
                type="number"
                inputMode="decimal"
                min="0"
                step="0.01"
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                placeholder="0.00"
                className="w-28 rounded-md border border-input bg-background px-2 py-1 text-sm"
              />
            </div>
          </div>

          <div className="min-w-[200px] flex-1">
            <p className="mb-1.5 text-xs text-muted-foreground">
              Reason (optional, shown in the ledger)
            </p>
            <input
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. refund for gpt-5.6 pricing bug"
              className="w-full rounded-md border border-input bg-background px-2 py-1 text-sm"
            />
          </div>

          <Button
            onClick={() => handleAdjust("add")}
            disabled={!isAmountValid || saving !== null}
          >
            {saving === "add" ? (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" />
            ) : (
              <Plus className="mr-1.5 size-3.5" />
            )}
            Add credit
          </Button>

          <Button
            variant="outline"
            onClick={() => handleAdjust("remove")}
            disabled={!isAmountValid || saving !== null}
          >
            {saving === "remove" ? (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" />
            ) : (
              <Minus className="mr-1.5 size-3.5" />
            )}
            Remove credit
          </Button>
        </div>

        {saveError && <p className="text-sm text-destructive">{saveError}</p>}
        {lastSuccess && !saveError && (
          <p className="text-sm text-emerald-500">{lastSuccess}</p>
        )}
      </CardContent>
    </Card>
  );
}

export function AdminUserDetailView({ userId }: { userId: string }) {
  const [data, setData] = useState<UserDetailState | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    getAdminUserDetail(userId)
      .then((result) => {
        if (!cancelled) setData(result);
      })
      .catch(() => {
        if (!cancelled) setError("Failed to load user detail.");
      });

    return () => {
      cancelled = true;
    };
  }, [userId]);

  return (
    <div className="space-y-6">
      <Link
        href="/settings/admin/users"
        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-3.5" />
        Back to Users
      </Link>

      {error && (
        <div className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          <AlertTriangle className="h-4 w-4" />
          {error}
        </div>
      )}

      {!error && !data && (
        <div className="py-6 text-sm text-muted-foreground">Loading…</div>
      )}

      {!error && data && !data.profile && (
        <p className="py-8 text-sm text-muted-foreground">
          No user found with id {userId}.
        </p>
      )}

      {!error && data?.profile && (
        <>
          {/* Profile header */}
          <Card className="rounded-xl border-border/70">
            <CardContent className="flex flex-wrap items-center justify-between gap-6 pt-6">
              <div className="flex items-center gap-4">
                <Avatar className="size-14">
                  {data.profile.avatarUrl && (
                    <AvatarImage
                      src={data.profile.avatarUrl}
                      alt={data.profile.name ?? data.profile.username}
                    />
                  )}
                  <AvatarFallback>{initialsFor(data.profile)}</AvatarFallback>
                </Avatar>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-lg font-semibold tracking-tight">
                      {data.profile.name ?? data.profile.username}
                    </h2>
                    <Badge variant="outline" className="text-xs font-normal">
                      {data.deepTelemetry
                        ? data.deepTelemetry.billingAndUsage.planName
                        : `Recorded: ${PLAN_CATALOG[(data.profile.plan as PlanId) ?? "free"]?.name ?? data.profile.plan}`}
                      {data.deepTelemetry &&
                      data.deepTelemetry.billingAndUsage.planId !==
                        data.profile.plan
                        ? " (telemetry)"
                        : ""}
                    </Badge>
                    {data.profile.isAdmin && (
                      <Badge
                        variant="secondary"
                        className="text-xs font-normal"
                      >
                        Admin
                      </Badge>
                    )}
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {data.profile.email ?? `@${data.profile.username}`}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {data.profile.githubConnected && (
                      <Badge
                        variant="outline"
                        className="text-[11px] font-normal"
                      >
                        GitHub
                      </Badge>
                    )}
                    {data.profile.vercelConnected && (
                      <Badge
                        variant="outline"
                        className="text-[11px] font-normal"
                      >
                        Vercel
                      </Badge>
                    )}
                    <Badge
                      variant="outline"
                      className="font-mono text-[11px] font-normal"
                    >
                      Joined {formatDate(data.profile.createdAt)}
                    </Badge>
                    <Badge
                      variant="outline"
                      className="font-mono text-[11px] font-normal"
                    >
                      Last login {formatDate(data.profile.lastLoginAt)}
                    </Badge>
                  </div>
                </div>
              </div>

              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  const blob = new Blob([JSON.stringify(data, null, 2)], {
                    type: "application/json;charset=utf-8",
                  });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = `user-telemetry-${data.profile?.username || userId}-${new Date().toISOString().slice(0, 10)}.json`;
                  a.click();
                  URL.revokeObjectURL(url);
                }}
                className="shrink-0 gap-1.5 text-xs"
              >
                <Download className="size-3.5" strokeWidth={1.5} />
                Export JSON
              </Button>
            </CardContent>
          </Card>

          {/* Top-level KPI strip */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <AdminStatCard
              label="Recorded balance"
              value={formatUsdCents(data.profile.creditBalanceCents)}
              description={
                data.deepTelemetry
                  ? `${data.deepTelemetry.creditLots.filter((l) => !l.expired && l.remainingCents > 0).length.toLocaleString("en-US")} active lots`
                  : undefined
              }
            />
            <AdminStatCard
              label={
                data.deepTelemetry?.billingAndUsage.monthlyCreditReport
                  ? `${new Date(data.deepTelemetry.billingAndUsage.monthlyCreditReport.start).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" })} · posted debits`
                  : "Monthly posted debits"
              }
              value={
                data.deepTelemetry?.billingAndUsage.monthlyCreditReport
                  ? formatUsdCents(
                      data.deepTelemetry.billingAndUsage.monthlyCreditReport
                        .modelDebitCents +
                        data.deepTelemetry.billingAndUsage.monthlyCreditReport
                          .sandboxDebitCents,
                    )
                  : "Unavailable"
              }
              description={`All-time estimated cost: ${formatUsd(data.profile.estimatedCostUsd)}${data.profile.hasUnpricedUsage ? "+" : ""}`}
            />
            <AdminStatCard
              label="Total tokens"
              value={formatFullTokens(
                data.profile.totalInputTokens + data.profile.totalOutputTokens,
              )}
              description={
                data.deepTelemetry
                  ? `${Math.round(data.deepTelemetry.billingAndUsage.cacheHitRatePercent)}% cache hit`
                  : undefined
              }
            />
            <AdminStatCard
              label="Sessions & chats"
              value={data.profile.sessionCount.toLocaleString("en-US")}
              description={
                data.deepTelemetry
                  ? `${data.deepTelemetry.billingAndUsage.totalChatsCount.toLocaleString("en-US")} chats · ${data.deepTelemetry.billingAndUsage.totalWorkflowRuns.toLocaleString("en-US")} runs`
                  : undefined
              }
            />
          </div>

          {/* Uncluttered 6-tab detail workspace */}
          <Tabs defaultValue="overview" className="space-y-4">
            <TabsList className="h-auto w-full justify-start gap-1 overflow-x-auto rounded-lg border border-border/70 bg-muted/25 p-1">
              <TabsTrigger value="overview" className="text-xs">
                Overview
              </TabsTrigger>
              <TabsTrigger value="chats" className="text-xs">
                Chats &amp; runs
              </TabsTrigger>
              <TabsTrigger value="billing" className="text-xs">
                Billing &amp; credits
              </TabsTrigger>
              <TabsTrigger value="impact" className="text-xs">
                Config &amp; impact
              </TabsTrigger>
              <TabsTrigger value="security" className="text-xs">
                Security &amp; access
              </TabsTrigger>
              <TabsTrigger value="activity" className="text-xs">
                Activity log
              </TabsTrigger>
            </TabsList>

            <TabsContent value="overview" className="space-y-4">
              <Card className="rounded-xl border-border/70">
                <CardHeader className="pb-2">
                  <CardTitle className="text-base font-medium">
                    Usage history
                  </CardTitle>
                  <CardDescription className="text-xs">
                    Daily tokens and spend over the last 30 days
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <UsageTrendChart usageTrend={data.usageTrend} />
                </CardContent>
              </Card>

              {data.deepTelemetry?.activityHeatmap ? (
                <UserActivityHeatmapCard
                  heatmap={data.deepTelemetry.activityHeatmap}
                />
              ) : null}

              <UserBehaviorCharts
                modelBreakdown={data.modelBreakdown}
                deep={data.deepTelemetry}
              />

              <Card className="rounded-xl border-border/70">
                <CardHeader className="pb-3">
                  <CardTitle className="text-base font-medium">
                    Model breakdown
                  </CardTitle>
                  <CardDescription className="text-xs">
                    All-time usage and spend by model
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {data.modelBreakdown.length === 0 ? (
                    <p className="py-4 text-sm text-muted-foreground">
                      No usage recorded
                    </p>
                  ) : (
                    <div className="overflow-x-auto">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Model</TableHead>
                            <TableHead className="text-right">Events</TableHead>
                            <TableHead className="text-right">Tokens</TableHead>
                            <TableHead className="text-right">Spend</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {data.modelBreakdown.map((row) => (
                            <TableRow key={row.modelId}>
                              <TableCell className="font-mono text-xs font-medium">
                                {row.modelId}
                              </TableCell>
                              <TableCell className="text-right font-mono text-xs tabular-nums">
                                {row.eventCount.toLocaleString("en-US")}
                              </TableCell>
                              <TableCell className="text-right font-mono text-xs tabular-nums">
                                {formatFullTokens(
                                  row.totalInputTokens + row.totalOutputTokens,
                                )}
                              </TableCell>
                              <TableCell className="text-right font-mono text-xs tabular-nums">
                                {row.estimatedCostUsd === undefined
                                  ? "—"
                                  : formatUsd(row.estimatedCostUsd)}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="impact" className="space-y-4">
              {data.deepTelemetry ? (
                <UserConfigAndImpactTab deep={data.deepTelemetry} />
              ) : (
                <p className="py-6 text-sm text-muted-foreground">
                  No configuration or impact telemetry available
                </p>
              )}
            </TabsContent>

            <TabsContent value="chats" className="space-y-4">
              {data.deepTelemetry ? (
                <>
                  <UserChatsCard deep={data.deepTelemetry} />
                  <UserWorkflowRunsCard deep={data.deepTelemetry} />
                </>
              ) : (
                <p className="py-6 text-sm text-muted-foreground">
                  No chat telemetry available
                </p>
              )}
            </TabsContent>

            <TabsContent value="billing" className="space-y-4">
              <div className="grid gap-4 lg:grid-cols-2">
                <PlanManagementCard
                  userId={userId}
                  profile={data.profile}
                  onChanged={(update) => {
                    setData((prev) =>
                      prev?.profile
                        ? {
                            ...prev,
                            profile: {
                              ...prev.profile,
                              plan: update.plan,
                              creditBalanceCents: update.creditBalanceCents,
                            },
                          }
                        : prev,
                    );
                  }}
                />
                <CreditAdjustmentCard
                  userId={userId}
                  creditBalanceCents={data.profile.creditBalanceCents}
                  onChanged={(creditBalanceCents) => {
                    setData((prev) =>
                      prev?.profile
                        ? {
                            ...prev,
                            profile: {
                              ...prev.profile,
                              creditBalanceCents,
                            },
                          }
                        : prev,
                    );
                  }}
                />
              </div>

              {data.deepTelemetry ? (
                <>
                  <UserCreditRunwayCard
                    creditBalanceCents={data.profile.creditBalanceCents}
                    deep={data.deepTelemetry}
                  />
                  <UserCreditLotsCard deep={data.deepTelemetry} />
                  <UserCreditLedgerCard deep={data.deepTelemetry} />
                </>
              ) : null}
            </TabsContent>

            <TabsContent value="security" className="space-y-4">
              <Card className="rounded-xl border-border/70">
                <CardHeader className="pb-3">
                  <CardTitle className="text-base font-medium">
                    Location, network &amp; device
                  </CardTitle>
                  <CardDescription className="text-xs">
                    Captured automatically from live authenticated requests
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <div className="grid grid-cols-2 gap-4 text-sm sm:grid-cols-3 lg:grid-cols-4">
                    <div>
                      <p className="text-xs text-muted-foreground">Country</p>
                      <p className="mt-0.5 font-mono font-medium">
                        {data.profile.lastCountry ?? "—"}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">
                        City / region
                      </p>
                      <p className="mt-0.5 font-medium">
                        {[data.profile.lastCity, data.profile.lastRegion]
                          .filter(Boolean)
                          .join(", ") || "—"}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">Timezone</p>
                      <p className="mt-0.5 font-mono text-xs font-medium">
                        {data.profile.lastTimezone ?? "—"}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">Last IP</p>
                      <p className="mt-0.5 font-mono text-xs font-medium">
                        {data.profile.lastIpAddress ?? "—"}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">
                        Device &amp; OS
                      </p>
                      <p className="mt-0.5 font-medium">
                        {[data.profile.lastDeviceType, data.profile.lastOs]
                          .filter(Boolean)
                          .join(" · ") || "—"}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">Browser</p>
                      <p className="mt-0.5 font-medium">
                        {data.profile.lastBrowser ?? "—"}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">
                        Signup country / IP
                      </p>
                      <p className="mt-0.5 font-mono text-xs font-medium">
                        {[data.profile.signupCountry, data.profile.signupIp]
                          .filter(Boolean)
                          .join(" · ") || "—"}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">
                        Tracked visits
                      </p>
                      <p className="mt-0.5 font-mono font-medium tabular-nums">
                        {data.profile.totalRequests.toLocaleString("en-US")}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">
                        Language / locale
                      </p>
                      <p className="mt-0.5 font-mono text-xs font-medium">
                        {data.profile.lastLocale ?? "—"}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">
                        Network ASN
                      </p>
                      <p className="mt-0.5 font-mono text-xs font-medium">
                        {data.profile.lastAsn ?? "—"}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">
                        Coordinates
                      </p>
                      <p className="mt-0.5 font-mono text-xs font-medium tabular-nums">
                        {data.profile.lastLatitude && data.profile.lastLongitude
                          ? `${data.profile.lastLatitude}, ${data.profile.lastLongitude}`
                          : "—"}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">
                        First referrer
                      </p>
                      <p className="mt-0.5 truncate font-mono text-xs font-medium">
                        {data.profile.firstReferrer ?? "Direct"}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">
                        Viewport / screen
                      </p>
                      <p className="mt-0.5 font-mono text-xs font-medium tabular-nums">
                        {[data.profile.lastViewport, data.profile.lastScreen]
                          .filter(Boolean)
                          .join(" · ") || "—"}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">
                        Theme / network
                      </p>
                      <p className="mt-0.5 font-mono text-xs font-medium">
                        {[data.profile.lastTheme, data.profile.lastNetworkType]
                          .filter(Boolean)
                          .join(" · ") || "—"}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">
                        Hardware / display
                      </p>
                      <p className="mt-0.5 font-mono text-xs font-medium tabular-nums">
                        {[
                          data.profile.lastCpuCores
                            ? `${data.profile.lastCpuCores} cores`
                            : null,
                          data.profile.lastMemoryGb
                            ? `${data.profile.lastMemoryGb} GB`
                            : null,
                          data.profile.lastPixelRatio
                            ? `${data.profile.lastPixelRatio}x`
                            : null,
                        ]
                          .filter(Boolean)
                          .join(" · ") || "—"}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">
                        UTM attribution
                      </p>
                      <p className="mt-0.5 truncate font-mono text-xs font-medium">
                        {[
                          data.profile.utmSource,
                          data.profile.utmMedium,
                          data.profile.utmCampaign,
                        ]
                          .filter(Boolean)
                          .join(" / ") || "None"}
                      </p>
                    </div>
                  </div>
                </CardContent>
              </Card>

              {data.deepTelemetry ? (
                <>
                  <UserAuthSessionsCard
                    userId={data.profile.id}
                    deep={data.deepTelemetry}
                  />
                  <UserConnectedAccountsCard deep={data.deepTelemetry} />
                </>
              ) : (
                <p className="py-6 text-sm text-muted-foreground">
                  No security telemetry available
                </p>
              )}
            </TabsContent>

            <TabsContent value="activity" className="space-y-4">
              {data.deepTelemetry ? (
                <>
                  <UserVitalsAndCompactionCard deep={data.deepTelemetry} />
                  <UserClientEventsCard deep={data.deepTelemetry} />
                  <UserEmailsAndAppsCard deep={data.deepTelemetry} />
                </>
              ) : null}

              <Card className="rounded-xl border-border/70">
                <CardHeader className="pb-3">
                  <CardTitle className="text-base font-medium">
                    Recent sessions &amp; sandboxes
                  </CardTitle>
                  <CardDescription className="text-xs">
                    Last 10 workspace sessions
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {data.sessions.length === 0 ? (
                    <p className="py-4 text-sm text-muted-foreground">
                      No sessions yet
                    </p>
                  ) : (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Session</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead className="text-right">Updated</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {data.sessions.map((session) => (
                          <TableRow key={session.id}>
                            <TableCell>
                              <Link
                                href={`/chats/${session.id}`}
                                className="flex items-center gap-1 font-medium hover:underline"
                              >
                                <span className="max-w-[240px] truncate">
                                  {session.title}
                                </span>
                                <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
                              </Link>
                              {session.repoOwner && session.repoName && (
                                <p className="font-mono text-xs text-muted-foreground">
                                  {session.repoOwner}/{session.repoName}
                                </p>
                              )}
                            </TableCell>
                            <TableCell>
                              <Badge
                                variant="outline"
                                className={cn(
                                  "text-xs font-normal",
                                  SESSION_STATUS_BADGE_CLASS[session.status],
                                )}
                              >
                                {session.status}
                              </Badge>
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                              {formatDate(session.updatedAt)}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}
                </CardContent>
              </Card>

              <Card className="rounded-xl border-border/70">
                <CardHeader className="pb-3">
                  <CardTitle className="text-base font-medium">
                    Model call log (
                    {data.modelCallLog.length.toLocaleString("en-US")})
                  </CardTitle>
                  <CardDescription className="text-xs">
                    Individual model calls with input, cached, output tokens,
                    and cost
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {data.modelCallLog.length === 0 ? (
                    <p className="py-4 text-sm text-muted-foreground">
                      No model calls recorded
                    </p>
                  ) : (
                    <div className="max-h-[480px] overflow-auto">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Time</TableHead>
                            <TableHead>Model</TableHead>
                            <TableHead className="text-right">
                              Tool calls
                            </TableHead>
                            <TableHead className="text-right">Input</TableHead>
                            <TableHead className="text-right">Cached</TableHead>
                            <TableHead className="text-right">Output</TableHead>
                            <TableHead className="text-right">Cost</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {data.modelCallLog.map((row) => (
                            <TableRow key={row.id}>
                              <TableCell className="whitespace-nowrap font-mono text-xs text-muted-foreground">
                                {formatDateTime(row.createdAt)}
                              </TableCell>
                              <TableCell className="font-mono text-xs font-medium">
                                {row.modelId}
                              </TableCell>
                              <TableCell
                                className={cn(
                                  "text-right font-mono text-xs tabular-nums",
                                  row.toolCallCount >= 15 &&
                                    "font-semibold text-amber-500",
                                )}
                              >
                                {row.toolCallCount.toLocaleString("en-US")}
                              </TableCell>
                              <TableCell className="text-right font-mono text-xs tabular-nums">
                                {formatFullTokens(row.inputTokens)}
                              </TableCell>
                              <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                                {formatFullTokens(row.cachedInputTokens)}
                              </TableCell>
                              <TableCell className="text-right font-mono text-xs tabular-nums">
                                {formatFullTokens(row.outputTokens)}
                              </TableCell>
                              <TableCell className="text-right font-mono text-xs tabular-nums">
                                {row.estimatedCostUsd === undefined
                                  ? "—"
                                  : formatUsd(row.estimatedCostUsd)}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                </CardContent>
              </Card>
            </TabsContent>
          </Tabs>
        </>
      )}
    </div>
  );
}

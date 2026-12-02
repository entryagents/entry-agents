import "server-only";

import { and, desc, eq, gt, gte, sql } from "drizzle-orm";
import { getPlanDefinition } from "@/lib/billing/plans";
import { db } from "@/lib/db/client";
import {
  accounts,
  chatMessages,
  chats,
  creditLots,
  creditTransactions,
  sessions,
  usageEvents,
  users,
  workflowRuns,
  workflowRunSteps,
} from "@/lib/db/schema";

export interface DailyCreditFlowPoint {
  date: string;
  label: string;
  burnUsd: number;
  grantsUsd: number;
  topupsUsd: number;
  expiredUsd: number;
}

export interface CreditLotKindSummary {
  kind: "plan" | "free" | "gifted" | "purchased";
  label: string;
  lotCount: number;
  remainingCents: number;
  originalCents: number;
}

export interface PlanEconomicsRow {
  planId: "free" | "plus" | "entry";
  planName: string;
  users: number;
  mrrUsd: number;
  llmSpend30dUsd: number;
  usageEvents30d: number;
  avgSpendPerUserUsd: number;
}

export interface ErrorCategoryRow {
  category: string;
  count: number;
  sharePct: number;
}

export interface DailyErrorPoint {
  date: string;
  label: string;
  failed: number;
  aborted: number;
  completed: number;
}

export interface ErrorSignatureRow {
  category: string;
  signature: string;
  count: number;
  affectedUsers: number;
  topModel: string;
  lastSeenAt: string;
}

export interface ToolUsageRow {
  toolName: string;
  calls: number;
  errors: number;
  errorRatePct: number;
}

export interface StepDepthBucket {
  bucket: string;
  runs: number;
}

export interface FunnelStage {
  stage: string;
  users: number;
  conversionPct: number;
}

export interface HourlyActivityPoint {
  hour: number;
  label: string;
  messages: number;
  runs: number;
}

export interface AdminDeepAnalytics {
  generatedAt: string;
  economics: {
    totalLiabilityCents: number;
    expiring7dCents: number;
    expiring30dCents: number;
    burn30dCents: number;
    topups30dCents: number;
    grants30dCents: number;
    refunds30dCents: number;
    estimatedMrrCents: number;
    estimatedRevenue30dUsd: number;
    llmCost30dUsd: number;
    netContribution30dUsd: number;
    grossMarginPct: number;
    planEconomics: PlanEconomicsRow[];
    lotsByKind: CreditLotKindSummary[];
    dailyFlow30d: DailyCreditFlowPoint[];
  };
  errors: {
    totalFailed30d: number;
    totalAborted30d: number;
    totalCompleted30d: number;
    failureRatePct: number;
    categories: ErrorCategoryRow[];
    dailyTrend14d: DailyErrorPoint[];
    topSignatures: ErrorSignatureRow[];
  };
  tools: {
    totalToolCallsSampled: number;
    totalToolErrorsSampled: number;
    toolErrorRatePct: number;
    avgStepsPerRun: number;
    maxStepsObserved: number;
    topTools: ToolUsageRow[];
    stepDepth: StepDepthBucket[];
    finishReasons: Array<{ reason: string; count: number }>;
  };
  engagement: {
    funnel: FunnelStage[];
    hourlyUtc30d: HourlyActivityPoint[];
  };
}

function formatDayKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function formatDayLabel(isoDay: string): string {
  const parts = isoDay.split("-");
  if (parts.length !== 3) return isoDay;
  return `${parts[1]}/${parts[2]}`;
}

function classifyErrorCategory(message: string | null): string {
  const s = (message ?? "").toLowerCase();
  if (!s) return "Unspecified";
  if (
    s.includes("402") ||
    s.includes("insufficient credits") ||
    s.includes("payment required") ||
    s.includes("credit")
  ) {
    return "Billing / 402";
  }
  if (
    s.includes("429") ||
    s.includes("rate limit") ||
    s.includes("too many requests") ||
    s.includes("quota")
  ) {
    return "Rate limit (429)";
  }
  if (
    s.includes("500") ||
    s.includes("502") ||
    s.includes("503") ||
    s.includes("504") ||
    s.includes("overloaded") ||
    s.includes("upstream") ||
    s.includes("bad gateway")
  ) {
    return "Provider 5xx";
  }
  if (
    s.includes("timeout") ||
    s.includes("timed out") ||
    s.includes("etimedout") ||
    s.includes("deadline") ||
    s.includes("stall")
  ) {
    return "Timeout / stall";
  }
  if (
    s.includes("sandbox") ||
    s.includes("boxd") ||
    s.includes("container") ||
    s.includes("vm ") ||
    s.includes("econnrefused")
  ) {
    return "Sandbox / VM";
  }
  if (
    s.includes("context length") ||
    s.includes("maximum context") ||
    s.includes("too many tokens") ||
    s.includes("prompt is too long")
  ) {
    return "Context limit";
  }
  if (
    s.includes("abort") ||
    s.includes("cancelled") ||
    s.includes("canceled") ||
    s.includes("disconnect")
  ) {
    return "Client abort";
  }
  if (s.includes("tool") || s.includes("schema") || s.includes("validation")) {
    return "Tool / schema";
  }
  return "Other";
}

function normalizeSignature(message: string | null): string {
  const firstLine = (message ?? "Unknown error").split("\n")[0]?.trim() ?? "";
  const cleaned = firstLine
    .replaceAll(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, "<id>")
    .replaceAll(/\b[A-Za-z0-9_-]{20,}\b/g, "<token>")
    .replaceAll(/\b\d{4,}\b/g, "<n>");
  return cleaned.length > 110
    ? `${cleaned.slice(0, 108)}…`
    : cleaned || "Unknown error";
}

const LOT_KIND_LABELS: Record<CreditLotKindSummary["kind"], string> = {
  plan: "Plan credits",
  free: "Free credits",
  gifted: "Gifted credits",
  purchased: "Purchased top-ups",
};

export async function getAdminDeepAnalytics(
  window: import("./admin-telemetry").AdminTelemetryWindow = "30d",
): Promise<AdminDeepAnalytics> {
  const { getAdminTelemetryWindowMs } = await import("./admin-telemetry");
  const now = new Date();
  const cutoff30d = new Date(now.getTime() - getAdminTelemetryWindowMs(window));
  const cutoff14d = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
  const cutoff7d = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const plus7d = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  const plus30d = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

  const [
    txRows,
    activeLotsRows,
    runRows30d,
    stepAggRows,
    finishReasonRows,
    toolCallRows,
    funnelCountsRow,
    hourlyMessagesRows,
    hourlyRunsRows,
    planUserRows,
    planUsage30dRows,
  ] = await Promise.all([
    // 1. 30d daily credit transactions
    db
      .select({
        day: sql<string>`to_char(date_trunc('day', ${creditTransactions.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
        type: creditTransactions.type,
        sumCents: sql<number>`coalesce(sum(${creditTransactions.amountCents}), 0)::bigint`,
      })
      .from(creditTransactions)
      .where(gte(creditTransactions.createdAt, cutoff30d))
      .groupBy(
        sql`to_char(date_trunc('day', ${creditTransactions.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
        creditTransactions.type,
      )
      .catch(() => []),

    // 2. Active non-expired credit lots
    db
      .select({
        kind: creditLots.kind,
        originalCents: creditLots.originalCents,
        remainingCents: creditLots.remainingCents,
        expiresAt: creditLots.expiresAt,
      })
      .from(creditLots)
      .where(
        and(gt(creditLots.remainingCents, 0), gt(creditLots.expiresAt, now)),
      )
      .catch(() => []),

    // 3. Workflow runs (last 30d) for error taxonomy & trend
    db
      .select({
        status: workflowRuns.status,
        modelId: workflowRuns.modelId,
        userId: workflowRuns.userId,
        errorMessage: workflowRuns.errorMessage,
        createdAt: workflowRuns.createdAt,
      })
      .from(workflowRuns)
      .where(gte(workflowRuns.createdAt, cutoff30d))
      .orderBy(desc(workflowRuns.createdAt))
      .limit(5000)
      .catch(() => []),

    // 4. Step counts per run (last 30d)
    db
      .select({
        workflowRunId: workflowRunSteps.workflowRunId,
        steps: sql<number>`count(*)::int`,
      })
      .from(workflowRunSteps)
      .where(gte(workflowRunSteps.createdAt, cutoff30d))
      .groupBy(workflowRunSteps.workflowRunId)
      .catch(() => []),

    // 5. Step finish reasons (last 30d)
    db
      .select({
        reason: sql<string>`coalesce(${workflowRunSteps.finishReason}, 'unknown')`,
        count: sql<number>`count(*)::int`,
      })
      .from(workflowRunSteps)
      .where(gte(workflowRunSteps.createdAt, cutoff30d))
      .groupBy(sql`coalesce(${workflowRunSteps.finishReason}, 'unknown')`)
      .orderBy(desc(sql`count(*)`))
      .limit(10)
      .catch(() => []),

    // 6. Tool call mining across recent assistant messages (30d, capped at 1,500 msgs)
    db
      .execute<{
        tool_name: string;
        calls: number;
        errors: number;
      }>(sql`
        WITH recent_msgs AS (
          SELECT parts
          FROM chat_messages
          WHERE role = 'assistant'
            AND created_at >= ${cutoff30d.toISOString()}::timestamptz
            AND jsonb_typeof(parts) = 'array'
          ORDER BY created_at DESC
          LIMIT 1500
        ),
        extracted AS (
          SELECT
            CASE
              WHEN (p->>'type') = 'dynamic-tool' THEN coalesce(p->>'toolName', 'dynamic-tool')
              WHEN (p->>'type') LIKE 'tool-%' THEN substring(p->>'type' from 6)
              ELSE NULL
            END AS tool_name,
            CASE
              WHEN (p->>'state') = 'output-error' OR (p->>'isError') = 'true' THEN 1
              ELSE 0
            END AS is_error
          FROM recent_msgs,
               LATERAL jsonb_array_elements(recent_msgs.parts) AS p
          WHERE (p->>'type') LIKE 'tool-%' OR (p->>'type') = 'dynamic-tool'
        )
        SELECT
          tool_name,
          count(*)::int AS calls,
          sum(is_error)::int AS errors
        FROM extracted
        WHERE tool_name IS NOT NULL AND tool_name <> ''
        GROUP BY tool_name
        ORDER BY calls DESC
        LIMIT 16
      `)
      .then(
        (res) =>
          Array.from(res) as Array<{
            tool_name: string;
            calls: number;
            errors: number;
          }>,
      )
      .catch(
        (): Array<{ tool_name: string; calls: number; errors: number }> => [],
      ),

    // 7. Activation funnel counts
    Promise.all([
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(users)
        .then((r) => r[0]?.count ?? 0),
      db
        .select({ count: sql<number>`count(distinct ${accounts.userId})::int` })
        .from(accounts)
        .where(eq(accounts.providerId, "github"))
        .then((r) => r[0]?.count ?? 0),
      db
        .select({ count: sql<number>`count(distinct ${sessions.userId})::int` })
        .from(sessions)
        .then((r) => r[0]?.count ?? 0),
      db
        .select({ count: sql<number>`count(distinct ${sessions.userId})::int` })
        .from(chatMessages)
        .innerJoin(chats, eq(chatMessages.chatId, chats.id))
        .innerJoin(sessions, eq(chats.sessionId, sessions.id))
        .where(eq(chatMessages.role, "user"))
        .then((r) => r[0]?.count ?? 0),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(users)
        .where(
          sql`coalesce(${users.lastSeenAt}, ${users.lastLoginAt}) >= ${cutoff7d.toISOString()}::timestamptz`,
        )
        .then((r) => r[0]?.count ?? 0),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(users)
        .where(sql`${users.plan} <> 'free'`)
        .then((r) => r[0]?.count ?? 0),
    ]).catch(() => [0, 0, 0, 0, 0, 0] as const),

    // 8. Hourly user messages (UTC, 30d)
    db
      .select({
        hour: sql<number>`extract(hour from ${chatMessages.createdAt} AT TIME ZONE 'UTC')::int`,
        count: sql<number>`count(*)::int`,
      })
      .from(chatMessages)
      .where(
        and(
          eq(chatMessages.role, "user"),
          gte(chatMessages.createdAt, cutoff30d),
        ),
      )
      .groupBy(
        sql`extract(hour from ${chatMessages.createdAt} AT TIME ZONE 'UTC')::int`,
      )
      .catch((): Array<{ hour: number; count: number }> => []),

    // 9. Hourly workflow runs (UTC, 30d)
    db
      .select({
        hour: sql<number>`extract(hour from ${workflowRuns.createdAt} AT TIME ZONE 'UTC')::int`,
        count: sql<number>`count(*)::int`,
      })
      .from(workflowRuns)
      .where(gte(workflowRuns.createdAt, cutoff30d))
      .groupBy(
        sql`extract(hour from ${workflowRuns.createdAt} AT TIME ZONE 'UTC')::int`,
      )
      .catch((): Array<{ hour: number; count: number }> => []),

    // 10. Users grouped by plan (for MRR & per-plan economics)
    db
      .select({
        plan: users.plan,
        count: sql<number>`count(*)::int`,
      })
      .from(users)
      .groupBy(users.plan)
      .catch((): Array<{ plan: string; count: number }> => []),

    // 11. 30d LLM provider spend grouped by user plan
    db
      .select({
        plan: users.plan,
        spendUsd: sql<number>`coalesce(sum(${usageEvents.costUsd}), 0)::double precision`,
        events: sql<number>`count(*)::int`,
      })
      .from(usageEvents)
      .innerJoin(users, eq(usageEvents.userId, users.id))
      .where(gte(usageEvents.createdAt, cutoff30d))
      .groupBy(users.plan)
      .catch(
        (): Array<{ plan: string; spendUsd: number; events: number }> => [],
      ),
  ]);

  // --- Process Unit Economics ---
  const dailyFlowMap = new Map<
    string,
    {
      burnCents: number;
      grantsCents: number;
      topupsCents: number;
      expiredCents: number;
    }
  >();
  for (let i = 29; i >= 0; i -= 1) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
    dailyFlowMap.set(formatDayKey(d), {
      burnCents: 0,
      grantsCents: 0,
      topupsCents: 0,
      expiredCents: 0,
    });
  }

  let burn30dCents = 0;
  let topups30dCents = 0;
  let grants30dCents = 0;
  let refunds30dCents = 0;

  for (const row of txRows) {
    const amt = Number(row.sumCents) || 0;
    const bucket = dailyFlowMap.get(row.day);
    if (row.type === "usage_debit") {
      const absAmt = Math.abs(amt);
      burn30dCents += absAmt;
      if (bucket) bucket.burnCents += absAmt;
    } else if (row.type === "topup") {
      const pos = Math.max(0, amt);
      topups30dCents += pos;
      if (bucket) bucket.topupsCents += pos;
    } else if (
      row.type === "subscription_grant" ||
      row.type === "signup_trial" ||
      row.type === "admin_adjustment"
    ) {
      const pos = Math.max(0, amt);
      grants30dCents += pos;
      if (bucket) bucket.grantsCents += pos;
    } else if (row.type === "grant_expiry") {
      const absAmt = Math.abs(amt);
      if (bucket) bucket.expiredCents += absAmt;
    } else if (row.type === "refund") {
      refunds30dCents += Math.abs(amt);
    }
  }

  const dailyFlow30d: DailyCreditFlowPoint[] = Array.from(
    dailyFlowMap.entries(),
  ).map(([date, val]) => ({
    date,
    label: formatDayLabel(date),
    burnUsd: Math.round(val.burnCents) / 100,
    grantsUsd: Math.round(val.grantsCents) / 100,
    topupsUsd: Math.round(val.topupsCents) / 100,
    expiredUsd: Math.round(val.expiredCents) / 100,
  }));

  const lotBuckets = new Map<
    CreditLotKindSummary["kind"],
    { lotCount: number; remainingCents: number; originalCents: number }
  >([
    ["plan", { lotCount: 0, remainingCents: 0, originalCents: 0 }],
    ["free", { lotCount: 0, remainingCents: 0, originalCents: 0 }],
    ["gifted", { lotCount: 0, remainingCents: 0, originalCents: 0 }],
    ["purchased", { lotCount: 0, remainingCents: 0, originalCents: 0 }],
  ]);

  let totalLiabilityCents = 0;
  let expiring7dCents = 0;
  let expiring30dCents = 0;

  for (const lot of activeLotsRows) {
    const rem = Number(lot.remainingCents) || 0;
    const orig = Number(lot.originalCents) || 0;
    totalLiabilityCents += rem;
    const exp = new Date(lot.expiresAt);
    if (exp <= plus7d) expiring7dCents += rem;
    if (exp <= plus30d) expiring30dCents += rem;
    const entry = lotBuckets.get(lot.kind);
    if (entry) {
      entry.lotCount += 1;
      entry.remainingCents += rem;
      entry.originalCents += orig;
    }
  }

  const lotsByKind: CreditLotKindSummary[] = (
    ["plan", "free", "gifted", "purchased"] as const
  ).map((kind) => {
    const entry = lotBuckets.get(kind)!;
    return {
      kind,
      label: LOT_KIND_LABELS[kind],
      lotCount: entry.lotCount,
      remainingCents: entry.remainingCents,
      originalCents: entry.originalCents,
    };
  });

  // --- Process Plan Unit Economics & Gross Margin ---
  const planBuckets = new Map<
    "free" | "plus" | "entry",
    { users: number; mrrCents: number; llmSpend30dUsd: number; events: number }
  >([
    ["free", { users: 0, mrrCents: 0, llmSpend30dUsd: 0, events: 0 }],
    ["plus", { users: 0, mrrCents: 0, llmSpend30dUsd: 0, events: 0 }],
    ["entry", { users: 0, mrrCents: 0, llmSpend30dUsd: 0, events: 0 }],
  ]);

  let estimatedMrrCents = 0;
  for (const row of planUserRows) {
    const def = getPlanDefinition(row.plan);
    const count = Number(row.count) || 0;
    const bucket = planBuckets.get(def.id as "free" | "plus" | "entry");
    if (bucket) {
      bucket.users += count;
      if (def.id !== "free") {
        const mrrAdd = count * def.priceUsdCents;
        bucket.mrrCents += mrrAdd;
        estimatedMrrCents += mrrAdd;
      }
    }
  }

  let llmCost30dUsd = 0;
  for (const row of planUsage30dRows) {
    const def = getPlanDefinition(row.plan);
    const spend = Number(row.spendUsd) || 0;
    const events = Number(row.events) || 0;
    llmCost30dUsd += spend;
    const bucket = planBuckets.get(def.id as "free" | "plus" | "entry");
    if (bucket) {
      bucket.llmSpend30dUsd += spend;
      bucket.events += events;
    }
  }

  const planEconomics: PlanEconomicsRow[] = (
    ["free", "plus", "entry"] as const
  ).map((planId) => {
    const def = getPlanDefinition(planId);
    const b = planBuckets.get(planId)!;
    return {
      planId,
      planName: def.name,
      users: b.users,
      mrrUsd: Math.round(b.mrrCents) / 100,
      llmSpend30dUsd: Math.round(b.llmSpend30dUsd * 100) / 100,
      usageEvents30d: b.events,
      avgSpendPerUserUsd:
        b.users > 0 ? Math.round((b.llmSpend30dUsd / b.users) * 100) / 100 : 0,
    };
  });

  const estimatedRevenue30dUsd =
    Math.round(estimatedMrrCents + topups30dCents) / 100;
  const roundedLlmCost30dUsd = Math.round(llmCost30dUsd * 100) / 100;
  const netContribution30dUsd =
    Math.round((estimatedRevenue30dUsd - roundedLlmCost30dUsd) * 100) / 100;
  const grossMarginPct =
    estimatedRevenue30dUsd > 0
      ? Math.round((netContribution30dUsd / estimatedRevenue30dUsd) * 1000) / 10
      : 0;

  // --- Process Error Taxonomy ---
  const dailyErrMap = new Map<
    string,
    { failed: number; aborted: number; completed: number }
  >();
  for (let i = 13; i >= 0; i -= 1) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
    dailyErrMap.set(formatDayKey(d), { failed: 0, aborted: 0, completed: 0 });
  }

  let totalFailed30d = 0;
  let totalAborted30d = 0;
  let totalCompleted30d = 0;
  const categoryMap = new Map<string, number>();
  const sigMap = new Map<
    string,
    {
      category: string;
      signature: string;
      count: number;
      users: Set<string>;
      models: Map<string, number>;
      lastSeenAt: Date;
    }
  >();

  for (const run of runRows30d) {
    const created = new Date(run.createdAt);
    const dayKey = formatDayKey(created);
    const dayBucket =
      created >= cutoff14d ? dailyErrMap.get(dayKey) : undefined;

    if (run.status === "failed") {
      totalFailed30d += 1;
      if (dayBucket) dayBucket.failed += 1;

      const category = classifyErrorCategory(run.errorMessage);
      categoryMap.set(category, (categoryMap.get(category) ?? 0) + 1);

      const signature = normalizeSignature(run.errorMessage);
      const sigKey = `${category}::${signature}`;
      const existing = sigMap.get(sigKey);
      const model = run.modelId ?? "unknown";
      if (existing) {
        existing.count += 1;
        existing.users.add(run.userId);
        existing.models.set(model, (existing.models.get(model) ?? 0) + 1);
        if (created > existing.lastSeenAt) existing.lastSeenAt = created;
      } else {
        sigMap.set(sigKey, {
          category,
          signature,
          count: 1,
          users: new Set([run.userId]),
          models: new Map([[model, 1]]),
          lastSeenAt: created,
        });
      }
    } else if (run.status === "aborted") {
      totalAborted30d += 1;
      if (dayBucket) dayBucket.aborted += 1;
    } else {
      totalCompleted30d += 1;
      if (dayBucket) dayBucket.completed += 1;
    }
  }

  const totalRuns30d = totalFailed30d + totalAborted30d + totalCompleted30d;
  const failureRatePct =
    totalRuns30d > 0 ? (totalFailed30d / totalRuns30d) * 100 : 0;

  const categories: ErrorCategoryRow[] = Array.from(categoryMap.entries())
    .map(([category, count]) => ({
      category,
      count,
      sharePct: totalFailed30d > 0 ? (count / totalFailed30d) * 100 : 0,
    }))
    .sort((a, b) => b.count - a.count);

  const dailyTrend14d: DailyErrorPoint[] = Array.from(
    dailyErrMap.entries(),
  ).map(([date, v]) => ({
    date,
    label: formatDayLabel(date),
    failed: v.failed,
    aborted: v.aborted,
    completed: v.completed,
  }));

  const topSignatures: ErrorSignatureRow[] = Array.from(sigMap.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 12)
    .map((entry) => {
      let topModel = "unknown";
      let maxModelCount = 0;
      for (const [m, c] of entry.models.entries()) {
        if (c > maxModelCount) {
          topModel = m;
          maxModelCount = c;
        }
      }
      return {
        category: entry.category,
        signature: entry.signature,
        count: entry.count,
        affectedUsers: entry.users.size,
        topModel,
        lastSeenAt: entry.lastSeenAt.toISOString(),
      };
    });

  // --- Process Tools & Step Depth ---
  const topTools: ToolUsageRow[] = toolCallRows.map((r) => {
    const calls = Number(r.calls) || 0;
    const errors = Number(r.errors) || 0;
    return {
      toolName: String(r.tool_name),
      calls,
      errors,
      errorRatePct: calls > 0 ? (errors / calls) * 100 : 0,
    };
  });

  const totalToolCallsSampled = topTools.reduce((s, t) => s + t.calls, 0);
  const totalToolErrorsSampled = topTools.reduce((s, t) => s + t.errors, 0);
  const toolErrorRatePct =
    totalToolCallsSampled > 0
      ? (totalToolErrorsSampled / totalToolCallsSampled) * 100
      : 0;

  const depthCounts = {
    "1 step": 0,
    "2–5 steps": 0,
    "6–15 steps": 0,
    "16–30 steps": 0,
    "31+ steps": 0,
  };
  let totalStepsAcrossRuns = 0;
  let maxStepsObserved = 0;
  for (const row of stepAggRows) {
    const steps = Number(row.steps) || 0;
    totalStepsAcrossRuns += steps;
    if (steps > maxStepsObserved) maxStepsObserved = steps;
    if (steps <= 1) depthCounts["1 step"] += 1;
    else if (steps <= 5) depthCounts["2–5 steps"] += 1;
    else if (steps <= 15) depthCounts["6–15 steps"] += 1;
    else if (steps <= 30) depthCounts["16–30 steps"] += 1;
    else depthCounts["31+ steps"] += 1;
  }

  const avgStepsPerRun =
    stepAggRows.length > 0 ? totalStepsAcrossRuns / stepAggRows.length : 0;

  const stepDepth: StepDepthBucket[] = Object.entries(depthCounts).map(
    ([bucket, runs]) => ({ bucket, runs }),
  );

  const finishReasons = finishReasonRows.map((r) => ({
    reason: String(r.reason),
    count: Number(r.count) || 0,
  }));

  // --- Process Funnel & Hourly Activity ---
  const [
    totalUsers,
    githubUsers,
    workspaceUsers,
    messagedUsers,
    active7dUsers,
    paidUsers,
  ] = funnelCountsRow;
  const denomUsers = Math.max(totalUsers, 1);

  const funnel: FunnelStage[] = [
    {
      stage: "Signed up",
      users: totalUsers,
      conversionPct: totalUsers > 0 ? 100 : 0,
    },
    {
      stage: "GitHub connected",
      users: githubUsers,
      conversionPct: (githubUsers / denomUsers) * 100,
    },
    {
      stage: "Created workspace",
      users: workspaceUsers,
      conversionPct: (workspaceUsers / denomUsers) * 100,
    },
    {
      stage: "Sent message",
      users: messagedUsers,
      conversionPct: (messagedUsers / denomUsers) * 100,
    },
    {
      stage: "Active (7d)",
      users: active7dUsers,
      conversionPct: (active7dUsers / denomUsers) * 100,
    },
    {
      stage: "Paid plan",
      users: paidUsers,
      conversionPct: (paidUsers / denomUsers) * 100,
    },
  ];

  const hourlyMsgMap = new Map(
    hourlyMessagesRows.map((r) => [Number(r.hour), Number(r.count) || 0]),
  );
  const hourlyRunMap = new Map(
    hourlyRunsRows.map((r) => [Number(r.hour), Number(r.count) || 0]),
  );
  const hourlyUtc30d: HourlyActivityPoint[] = Array.from(
    { length: 24 },
    (_, hour) => ({
      hour,
      label: `${String(hour).padStart(2, "0")}:00`,
      messages: hourlyMsgMap.get(hour) ?? 0,
      runs: hourlyRunMap.get(hour) ?? 0,
    }),
  );

  return {
    generatedAt: now.toISOString(),
    economics: {
      totalLiabilityCents,
      expiring7dCents,
      expiring30dCents,
      burn30dCents,
      topups30dCents,
      grants30dCents,
      refunds30dCents,
      estimatedMrrCents,
      estimatedRevenue30dUsd,
      llmCost30dUsd: roundedLlmCost30dUsd,
      netContribution30dUsd,
      grossMarginPct,
      planEconomics,
      lotsByKind,
      dailyFlow30d,
    },
    errors: {
      totalFailed30d,
      totalAborted30d,
      totalCompleted30d,
      failureRatePct,
      categories,
      dailyTrend14d,
      topSignatures,
    },
    tools: {
      totalToolCallsSampled,
      totalToolErrorsSampled,
      toolErrorRatePct,
      avgStepsPerRun,
      maxStepsObserved,
      topTools,
      stepDepth,
      finishReasons,
    },
    engagement: {
      funnel,
      hourlyUtc30d,
    },
  };
}

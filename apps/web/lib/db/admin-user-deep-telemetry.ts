import "server-only";

import { recordedPeriodEndAt } from "@/lib/admin/subscription-reporting";

import { and, desc, eq, gte, inArray } from "drizzle-orm";
import { getPlanDefinition, shouldAutoRevertToFree } from "@/lib/billing/plans";
import { getMonthlyCreditReport } from "@/lib/billing/monthly-report";
import { resolveSandboxVcpusForPlan } from "@/lib/billing/sandbox-limits";
import { db } from "./client";
import {
  accounts,
  authSessions,
  chatMessages,
  chats,
  clientTelemetryEvents,
  compactionEvents,
  composioConnectedAccounts,
  creditLots,
  creditTransactions,
  emailLogs,
  feedback,
  githubInstallations,
  mcpServers,
  sessions,
  usageEvents,
  userPlugins,
  userPreferences,
  userSecrets,
  users,
  workflowRuns,
} from "./schema";

export interface AdminUserAuthSessionRow {
  id: string;
  ipAddress: string | null;
  userAgent: string | null;
  country: string | null;
  city: string | null;
  deviceType: string | null;
  browser: string | null;
  os: string | null;
  deviceSummary: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  isActive: boolean;
}

export interface AdminUserConnectedAccountRow {
  id: string;
  providerId: string;
  accountId: string;
  scope: string | null;
  hasRefreshToken: boolean;
  accessTokenExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminUserGitHubInstallationRow {
  id: string;
  installationId: number;
  accountLogin: string;
  accountType: "User" | "Organization";
  repositorySelection: "all" | "selected";
  createdAt: string;
}

export interface AdminUserPreferencesSnapshot {
  defaultModelId: string | null;
  defaultSubagentModelId: string | null;
  defaultSandboxType: string | null;
  defaultPermissionMode: string;
  autoCommitPush: boolean;
  autoCreatePr: boolean;
  guidedFrontendWorkflowEnabled: boolean;
  publicUsageEnabled: boolean;
  alertsEnabled: boolean;
}

export interface AdminUserWorkflowRunRow {
  id: string;
  chatId: string;
  sessionId: string;
  modelId: string | null;
  status: "completed" | "aborted" | "failed";
  startedAt: string;
  finishedAt: string;
  totalDurationMs: number;
  errorMessage: string | null;
}

export interface AdminUserChatTelemetryRow {
  chatId: string;
  chatTitle: string;
  chatStatus: string;
  modelId: string | null;
  reasoningEffort: string | null;
  activeStreamId: string | null;
  createdAt: string;
  updatedAt: string;
  lastAssistantMessageAt: string | null;
  sessionId: string;
  sessionTitle: string;
  sessionStatus: "running" | "completed" | "failed" | "archived";
  lifecycleState: string | null;
  lifecycleError: string | null;
  sandboxProvider: string | null;
  sandboxId: string | null;
  activeSandboxCommand: string | null;
  repoOwner: string | null;
  repoName: string | null;
  branch: string | null;
  prNumber: number | null;
  prStatus: "open" | "merged" | "closed" | null;
  linesAdded: number;
  linesRemoved: number;
  userMessageCount: number;
  assistantMessageCount: number;
  totalMessageCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  cacheHitPercent: number;
  totalCostUsd: number;
  toolCallCount: number;
  toolBreakdown: Record<string, number>;
  subagentCount: number;
  lastUserPromptPreview: string | null;
  lastAssistantPreview: string | null;
  workflowRuns: AdminUserWorkflowRunRow[];
}

export interface AdminUserCreditTransactionRow {
  id: string;
  type: string;
  amountCents: number;
  balanceAfterCents: number;
  description: string | null;
  modelId: string | null;
  billingReference: string | null;
  createdAt: string;
}

export interface AdminUserBillingAndUsageTelemetry {
  emailVerified: boolean;
  updatedAt: string;
  planId: string;
  planName: string;
  priceUsdCents: number;
  creditBalanceCents: number;
  planGrantBalanceCents: number;
  billingAccruedMicros: number;
  billingCustomerCode: string | null;
  billingSubscriptionCode: string | null;
  billingCycleAnchor: string | null;
  recordedPeriodEndAt: string | null;
  activeBillingRunId: string | null;
  activeBillingRunClaimedAt: string | null;
  dailyMessages24h: number;
  spend5hCents: number;
  spend7dCents: number;
  spend30dCents: number;
  monthlyCreditReport: Awaited<
    ReturnType<typeof getMonthlyCreditReport>
  > | null;
  totalInputTokens: number;
  totalCachedInputTokens: number;
  totalOutputTokens: number;
  cacheHitRatePercent: number;
  totalToolCalls: number;
  mainAgentTurns: number;
  subagentTurns: number;
  webTurns: number;
  desktopTurns: number;
  compactionCount: number;
  compactionTokensSaved: number;
  sandboxVcpus: number;
  activeSessionsCount: number;
  totalSessionsCount: number;
  totalChatsCount: number;
  totalMessagesCount: number;
  totalUserMessagesCount: number;
  totalAssistantMessagesCount: number;
  totalWorkflowRuns: number;
  completedRuns: number;
  abortedRuns: number;
  failedRuns: number;
}

export interface AdminUserCreditLotRow {
  id: string;
  kind: string;
  originalCents: number;
  remainingCents: number;
  expired: boolean;
  expiresAt: string;
  createdAt: string;
}

export interface AdminUserCodeImpact {
  totalLinesAdded: number;
  totalLinesRemoved: number;
  totalPrsOpened: number;
  totalPrsMerged: number;
  distinctRepos: string[];
  activeDays30d: number;
  avgRunDurationMs: number;
  p95RunDurationMs: number;
  uniqueIpsCount: number;
  uniqueCountries: string[];
}

export interface AdminUserMcpServerRow {
  id: string;
  name: string;
  transport: string;
  enabled: boolean;
  lastToolCount: number | null;
  lastConnectionError: string | null;
}

export interface AdminUserPluginRow {
  id: string;
  slug: string;
  name: string;
  category: string;
  source: string;
  enabled: boolean;
  triggerCount: number;
  lastTriggeredAt: string | null;
}

export interface AdminUserSecretMetaRow {
  id: string;
  name: string;
  injectInSandbox: boolean;
  usageCount: number;
  lastUsedAt: string | null;
}

export interface AdminUserFeedbackRow {
  id: string;
  category: string;
  sentiment: string | null;
  title: string | null;
  message: string;
  status: string;
  createdAt: string;
}

export interface AdminUserClientEventRow {
  id: string;
  eventType: string;
  path: string;
  viewport: string | null;
  country: string | null;
  browser: string | null;
  os: string | null;
  errorMessage: string | null;
  createdAt: string;
}

export interface AdminUserEmailRow {
  id: string;
  template: string;
  subject: string;
  status: string;
  errorMessage: string | null;
  createdAt: string;
}

export interface AdminUserConnectedAppRow {
  id: string;
  toolkitSlug: string;
  status: string;
  accountType: string;
  createdAt: string;
}

export interface AdminUserActivityHeatmapDay {
  date: string;
  events: number;
  tokens: number;
  spendUsd: number;
}

export interface AdminUserActivityHeatmap {
  days: AdminUserActivityHeatmapDay[];
  activeDays91d: number;
  currentStreakDays: number;
  longestStreakDays: number;
  peakHourUtc: number | null;
}

export interface AdminUserWebVitalsSummary {
  samples: number;
  avgTtfbMs: number | null;
  avgFcpMs: number | null;
  avgLcpMs: number | null;
  avgCls: number | null;
  avgInpMs: number | null;
  avgDwellSec: number | null;
}

export interface AdminUserCompactionRow {
  id: string;
  modelId: string | null;
  preCompactTokens: number;
  postCompactTokens: number;
  savingsPct: number;
  compactedToolCalls: number;
  createdAt: string;
}

export interface AdminUserDeepTelemetry {
  billingAndUsage: AdminUserBillingAndUsageTelemetry;
  creditLots: AdminUserCreditLotRow[];
  authSessions: AdminUserAuthSessionRow[];
  connectedAccounts: AdminUserConnectedAccountRow[];
  githubInstallations: AdminUserGitHubInstallationRow[];
  preferences: AdminUserPreferencesSnapshot | null;
  chats: AdminUserChatTelemetryRow[];
  creditLedger: AdminUserCreditTransactionRow[];
  topTools: Array<{ toolName: string; calls: number }>;
  codeImpact: AdminUserCodeImpact;
  mcpServers: AdminUserMcpServerRow[];
  plugins: AdminUserPluginRow[];
  secretsSummary: AdminUserSecretMetaRow[];
  feedbackItems: AdminUserFeedbackRow[];
  recentClientEvents: AdminUserClientEventRow[];
  recentEmails: AdminUserEmailRow[];
  connectedApps: AdminUserConnectedAppRow[];
  activityHeatmap: AdminUserActivityHeatmap;
  userWebVitals: AdminUserWebVitalsSummary;
  compactionHistory: AdminUserCompactionRow[];
}

export interface AdminChatTranscriptMessageRow {
  id: string;
  role: "user" | "assistant";
  createdAt: string;
  textPreview: string;
  reasoningPreview: string | null;
  toolCalls: Array<{
    toolCallId: string;
    toolName: string;
    state: string;
    inputPreview: string;
    outputPreview: string;
  }>;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  modelId: string | null;
}

export function summarizeUserAgent(ua: string | null | undefined): string {
  if (!ua) return "Unknown device";
  const browser = ua.includes("Edg/")
    ? "Edge"
    : ua.includes("OPR/") || ua.includes("Opera")
      ? "Opera"
      : ua.includes("Chrome/") && !ua.includes("Chromium")
        ? "Chrome"
        : ua.includes("Firefox/")
          ? "Firefox"
          : ua.includes("Safari/") && !ua.includes("Chrome/")
            ? "Safari"
            : ua.includes("Electron")
              ? "Desktop App"
              : "Browser";

  const os =
    ua.includes("iPhone") || ua.includes("iPad")
      ? "iOS"
      : ua.includes("Android")
        ? "Android"
        : ua.includes("Mac OS X") || ua.includes("Macintosh")
          ? "macOS"
          : ua.includes("Windows")
            ? "Windows"
            : ua.includes("Linux")
              ? "Linux"
              : "OS";

  return `${browser} · ${os}`;
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function extractMessagePartsList(
  partsCol: unknown,
): Array<Record<string, unknown>> {
  if (Array.isArray(partsCol)) {
    return partsCol.filter((item): item is Record<string, unknown> =>
      Boolean(item && typeof item === "object"),
    );
  }
  if (partsCol && typeof partsCol === "object") {
    const record = partsCol as Record<string, unknown>;
    if (Array.isArray(record.parts)) {
      return record.parts.filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === "object"),
      );
    }
  }
  return [];
}

function extractMessageMetadata(
  partsCol: unknown,
  metadataCol: unknown,
): Record<string, unknown> | null {
  if (metadataCol && typeof metadataCol === "object") {
    return metadataCol as Record<string, unknown>;
  }
  if (partsCol && typeof partsCol === "object" && !Array.isArray(partsCol)) {
    const nested = (partsCol as Record<string, unknown>).metadata;
    if (nested && typeof nested === "object") {
      return nested as Record<string, unknown>;
    }
  }
  return null;
}

function parseMessageStats(
  partsCol: unknown,
  metadataCol: unknown,
): {
  text: string;
  reasoning: string;
  toolNames: string[];
  subagentCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
  modelId: string | null;
} {
  const parts = extractMessagePartsList(partsCol);
  const textChunks: string[] = [];
  const reasoningChunks: string[] = [];
  const toolNames: string[] = [];
  let subagentCount = 0;

  for (const part of parts) {
    const type = typeof part.type === "string" ? part.type : "";
    if (type === "text" && typeof part.text === "string" && part.text.trim()) {
      textChunks.push(part.text.trim());
    } else if (
      type === "reasoning" &&
      typeof part.text === "string" &&
      part.text.trim()
    ) {
      reasoningChunks.push(part.text.trim());
    } else if (type.startsWith("tool-") || type === "dynamic-tool") {
      const explicitName =
        typeof part.toolName === "string"
          ? part.toolName
          : type.startsWith("tool-")
            ? type.slice(5)
            : "tool";
      toolNames.push(explicitName);
      if (explicitName === "task") {
        subagentCount += 1;
      }
    }
  }

  const meta = extractMessageMetadata(partsCol, metadataCol);
  const usage =
    (meta?.totalMessageUsage as Record<string, unknown> | undefined) ??
    (meta?.lastStepUsage as Record<string, unknown> | undefined);
  const inputTokens =
    typeof usage?.inputTokens === "number" && Number.isFinite(usage.inputTokens)
      ? usage.inputTokens
      : 0;
  const details = usage?.inputTokenDetails as
    | Record<string, unknown>
    | undefined;
  const cachedInputTokens =
    typeof details?.cacheReadTokens === "number" &&
    Number.isFinite(details.cacheReadTokens)
      ? details.cacheReadTokens
      : typeof usage?.cachedInputTokens === "number" &&
          Number.isFinite(usage.cachedInputTokens)
        ? usage.cachedInputTokens
        : 0;
  const outputTokens =
    typeof usage?.outputTokens === "number" &&
    Number.isFinite(usage.outputTokens)
      ? usage.outputTokens
      : 0;
  const costUsd =
    typeof meta?.totalMessageCost === "number" &&
    Number.isFinite(meta.totalMessageCost)
      ? meta.totalMessageCost
      : 0;
  const modelId = typeof meta?.model === "string" ? meta.model : null;

  return {
    text: textChunks.join("\n\n"),
    reasoning: reasoningChunks.join("\n\n"),
    toolNames,
    subagentCount,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    costUsd,
    modelId,
  };
}

export async function getAdminUserDeepTelemetry(
  userId: string,
): Promise<AdminUserDeepTelemetry | null> {
  const [userRow] = await db
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!userRow) return null;

  const now = Date.now();
  const cutoff5hMs = now - 5 * 60 * 60 * 1000;
  const cutoff7dMs = now - 7 * 24 * 60 * 60 * 1000;
  const cutoff24hMs = now - 24 * 60 * 60 * 1000;
  const cutoff30d = new Date(now - 30 * 24 * 60 * 60 * 1000);

  const [
    authSessionRows,
    accountRows,
    installationRows,
    prefRows,
    userSessions,
    usageRows,
    compactionRows,
    ledgerRows,
    runRows,
  ] = await Promise.all([
    db
      .select()
      .from(authSessions)
      .where(eq(authSessions.userId, userId))
      .orderBy(desc(authSessions.updatedAt))
      .limit(25)
      .catch(() => []),
    db
      .select()
      .from(accounts)
      .where(eq(accounts.userId, userId))
      .orderBy(desc(accounts.updatedAt))
      .catch(() => []),
    db
      .select()
      .from(githubInstallations)
      .where(eq(githubInstallations.userId, userId))
      .orderBy(desc(githubInstallations.updatedAt))
      .catch(() => []),
    db
      .select()
      .from(userPreferences)
      .where(eq(userPreferences.userId, userId))
      .limit(1)
      .catch(() => []),
    db
      .select()
      .from(sessions)
      .where(eq(sessions.userId, userId))
      .orderBy(desc(sessions.updatedAt))
      .limit(100)
      .catch(() => []),
    db
      .select()
      .from(usageEvents)
      .where(eq(usageEvents.userId, userId))
      .catch(() => []),
    db
      .select()
      .from(compactionEvents)
      .where(eq(compactionEvents.userId, userId))
      .catch(() => []),
    db
      .select()
      .from(creditTransactions)
      .where(eq(creditTransactions.userId, userId))
      .orderBy(desc(creditTransactions.createdAt))
      .limit(100)
      .catch(() => []),
    db
      .select()
      .from(workflowRuns)
      .where(eq(workflowRuns.userId, userId))
      .orderBy(desc(workflowRuns.startedAt))
      .limit(150)
      .catch(() => []),
  ]);

  const sessionIds = userSessions.map((s) => s.id);
  const userChatRows =
    sessionIds.length > 0
      ? await db
          .select()
          .from(chats)
          .where(inArray(chats.sessionId, sessionIds))
          .orderBy(desc(chats.updatedAt))
          .limit(80)
          .catch(() => [])
      : [];

  const chatIds = userChatRows.map((c) => c.id);
  const messageRows =
    chatIds.length > 0
      ? await db
          .select({
            id: chatMessages.id,
            chatId: chatMessages.chatId,
            role: chatMessages.role,
            parts: chatMessages.parts,
            metadata: chatMessages.metadata,
            createdAt: chatMessages.createdAt,
          })
          .from(chatMessages)
          .where(inArray(chatMessages.chatId, chatIds))
          .orderBy(chatMessages.createdAt)
          .catch(() => [])
      : [];

  // Compute 5h / 7d / 30d credit debits
  const recentDebits = await db
    .select({
      amountCents: creditTransactions.amountCents,
      createdAt: creditTransactions.createdAt,
    })
    .from(creditTransactions)
    .where(
      and(
        eq(creditTransactions.userId, userId),
        eq(creditTransactions.type, "usage_debit"),
        gte(creditTransactions.createdAt, cutoff30d),
      ),
    )
    .catch(() => []);

  let spend5hCents = 0;
  let spend7dCents = 0;
  let spend30dCents = 0;
  for (const debit of recentDebits) {
    const cents = Math.abs(Number(debit.amountCents) || 0);
    const ts = new Date(debit.createdAt).getTime();
    spend30dCents += cents;
    if (ts >= cutoff7dMs) spend7dCents += cents;
    if (ts >= cutoff5hMs) spend5hCents += cents;
  }

  let totalInputTokens = 0;
  let totalCachedInputTokens = 0;
  let totalOutputTokens = 0;
  let totalToolCalls = 0;
  let mainAgentTurns = 0;
  let subagentTurns = 0;
  let webTurns = 0;
  let desktopTurns = 0;

  for (const u of usageRows) {
    totalInputTokens += u.inputTokens;
    totalCachedInputTokens += u.cachedInputTokens;
    totalOutputTokens += u.outputTokens;
    totalToolCalls += u.toolCallCount;
    if (u.agentType === "subagent") subagentTurns += 1;
    else mainAgentTurns += 1;
    if (u.source === "desktop") desktopTurns += 1;
    else webTurns += 1;
  }

  const cacheHitRatePercent =
    totalInputTokens > 0
      ? Math.min(
          100,
          Math.round((totalCachedInputTokens / totalInputTokens) * 1000) / 10,
        )
      : 0;

  let compactionTokensSaved = 0;
  for (const c of compactionRows) {
    compactionTokensSaved += Math.max(
      0,
      c.preCompactTokens - c.postCompactTokens,
    );
  }

  // Group messages and runs by chatId
  const messagesByChat = new Map<string, typeof messageRows>();
  let dailyMessages24h = 0;
  let totalUserMessagesCount = 0;
  let totalAssistantMessagesCount = 0;

  for (const m of messageRows) {
    const list = messagesByChat.get(m.chatId) ?? [];
    list.push(m);
    messagesByChat.set(m.chatId, list);
    if (m.role === "user") {
      totalUserMessagesCount += 1;
      if (new Date(m.createdAt).getTime() >= cutoff24hMs) {
        dailyMessages24h += 1;
      }
    } else {
      totalAssistantMessagesCount += 1;
    }
  }

  const runsByChat = new Map<string, AdminUserWorkflowRunRow[]>();
  let completedRuns = 0;
  let abortedRuns = 0;
  let failedRuns = 0;

  for (const r of runRows) {
    if (r.status === "completed") completedRuns += 1;
    else if (r.status === "aborted") abortedRuns += 1;
    else if (r.status === "failed") failedRuns += 1;

    const list = runsByChat.get(r.chatId) ?? [];
    list.push({
      id: r.id,
      chatId: r.chatId,
      sessionId: r.sessionId,
      modelId: r.modelId,
      status: r.status,
      startedAt: toIsoOrNull(r.startedAt) ?? new Date().toISOString(),
      finishedAt: toIsoOrNull(r.finishedAt) ?? new Date().toISOString(),
      totalDurationMs: r.totalDurationMs,
      errorMessage: r.errorMessage,
    });
    runsByChat.set(r.chatId, list);
  }

  const sessionMap = new Map(userSessions.map((s) => [s.id, s]));

  const chatsTelemetry: AdminUserChatTelemetryRow[] = userChatRows.map((c) => {
    const s = sessionMap.get(c.sessionId);
    const chatMsgs = messagesByChat.get(c.id) ?? [];
    let userMsgCount = 0;
    let assistantMsgCount = 0;
    let chatInputTokens = 0;
    let chatCachedTokens = 0;
    let chatOutputTokens = 0;
    let chatCostUsd = 0;
    let chatToolCalls = 0;
    let chatSubagents = 0;
    const toolBreakdown: Record<string, number> = {};
    let lastUserPromptPreview: string | null = null;
    let lastAssistantPreview: string | null = null;

    for (const msg of chatMsgs) {
      const parsed = parseMessageStats(msg.parts, msg.metadata);
      if (msg.role === "user") {
        userMsgCount += 1;
        if (parsed.text) {
          lastUserPromptPreview = parsed.text.slice(0, 220);
        }
      } else {
        assistantMsgCount += 1;
        if (parsed.text) {
          lastAssistantPreview = parsed.text.slice(0, 220);
        }
        chatInputTokens += parsed.inputTokens;
        chatCachedTokens += parsed.cachedInputTokens;
        chatOutputTokens += parsed.outputTokens;
        chatCostUsd += parsed.costUsd;
        chatToolCalls += parsed.toolNames.length;
        chatSubagents += parsed.subagentCount;
        for (const tn of parsed.toolNames) {
          toolBreakdown[tn] = (toolBreakdown[tn] ?? 0) + 1;
        }
      }
    }

    const chatCacheHitPercent =
      chatInputTokens > 0
        ? Math.min(
            100,
            Math.round((chatCachedTokens / chatInputTokens) * 1000) / 10,
          )
        : 0;

    const sbState = s?.sandboxState as
      | { type?: string; sandboxId?: string }
      | null
      | undefined;

    return {
      chatId: c.id,
      chatTitle: c.title,
      chatStatus: c.status,
      modelId: c.modelId,
      reasoningEffort: c.reasoningEffort,
      activeStreamId: c.activeStreamId,
      createdAt: toIsoOrNull(c.createdAt) ?? new Date().toISOString(),
      updatedAt: toIsoOrNull(c.updatedAt) ?? new Date().toISOString(),
      lastAssistantMessageAt: toIsoOrNull(c.lastAssistantMessageAt),
      sessionId: c.sessionId,
      sessionTitle: s?.title ?? "Untitled session",
      sessionStatus: s?.status ?? "completed",
      lifecycleState: s?.lifecycleState ?? null,
      lifecycleError: s?.lifecycleError ?? null,
      sandboxProvider: sbState?.type ?? null,
      sandboxId: sbState?.sandboxId ?? null,
      activeSandboxCommand: s?.activeSandboxCommand?.command ?? null,
      repoOwner: s?.repoOwner ?? null,
      repoName: s?.repoName ?? null,
      branch: s?.branch ?? null,
      prNumber: s?.prNumber ?? null,
      prStatus: s?.prStatus ?? null,
      linesAdded: s?.linesAdded ?? 0,
      linesRemoved: s?.linesRemoved ?? 0,
      userMessageCount: userMsgCount,
      assistantMessageCount: assistantMsgCount,
      totalMessageCount: chatMsgs.length,
      inputTokens: chatInputTokens,
      cachedInputTokens: chatCachedTokens,
      outputTokens: chatOutputTokens,
      cacheHitPercent: chatCacheHitPercent,
      totalCostUsd: chatCostUsd,
      toolCallCount: chatToolCalls,
      toolBreakdown,
      subagentCount: chatSubagents,
      lastUserPromptPreview,
      lastAssistantPreview,
      workflowRuns: runsByChat.get(c.id) ?? [],
    };
  });

  const passExpired = shouldAutoRevertToFree(
    userRow.plan,
    userRow.billingCycleAnchor,
    now,
  );
  const planDef = getPlanDefinition(
    passExpired && !userRow.isAdmin ? "free" : userRow.plan,
  );
  const anchorIso = toIsoOrNull(userRow.billingCycleAnchor);
  const sandboxVcpus = resolveSandboxVcpusForPlan({
    planId: planDef.id,
    isAdmin: userRow.isAdmin,
    providerType: "boxd",
  });
  const activeSessionsCount = userSessions.filter(
    (s) => s.status === "running",
  ).length;

  const pref = prefRows[0] ?? null;

  const [
    rawCreditLots,
    monthlyCreditReport,
    userMcpRows,
    userPluginRows,
    userSecretRows,
    userFeedbackRows,
    userClientEventRows,
    userEmailRows,
    userConnectedAppRows,
  ] = await Promise.all([
    db
      .select({
        id: creditLots.id,
        kind: creditLots.kind,
        originalCents: creditLots.originalCents,
        remainingCents: creditLots.remainingCents,
        expiresAt: creditLots.expiresAt,
        createdAt: creditLots.createdAt,
      })
      .from(creditLots)
      .where(eq(creditLots.userId, userId))
      .orderBy(creditLots.expiresAt)
      .catch(() => []),
    getMonthlyCreditReport(userId, new Date(now)).catch(() => null),
    db
      .select({
        id: mcpServers.id,
        name: mcpServers.name,
        transport: mcpServers.transport,
        enabled: mcpServers.enabled,
        lastToolCount: mcpServers.lastToolCount,
        lastConnectionError: mcpServers.lastConnectionError,
      })
      .from(mcpServers)
      .where(eq(mcpServers.userId, userId))
      .orderBy(desc(mcpServers.updatedAt))
      .limit(40)
      .catch(() => []),
    db
      .select({
        id: userPlugins.id,
        slug: userPlugins.slug,
        name: userPlugins.name,
        category: userPlugins.category,
        source: userPlugins.source,
        enabled: userPlugins.enabled,
        triggerCount: userPlugins.triggerCount,
        lastTriggeredAt: userPlugins.lastTriggeredAt,
      })
      .from(userPlugins)
      .where(eq(userPlugins.userId, userId))
      .orderBy(desc(userPlugins.triggerCount))
      .limit(40)
      .catch(() => []),
    db
      .select({
        id: userSecrets.id,
        name: userSecrets.name,
        injectInSandbox: userSecrets.injectInSandbox,
        usageCount: userSecrets.usageCount,
        lastUsedAt: userSecrets.lastUsedAt,
      })
      .from(userSecrets)
      .where(eq(userSecrets.userId, userId))
      .orderBy(desc(userSecrets.usageCount))
      .limit(40)
      .catch(() => []),
    db
      .select({
        id: feedback.id,
        category: feedback.category,
        sentiment: feedback.sentiment,
        title: feedback.title,
        message: feedback.message,
        status: feedback.status,
        createdAt: feedback.createdAt,
      })
      .from(feedback)
      .where(eq(feedback.userId, userId))
      .orderBy(desc(feedback.createdAt))
      .limit(25)
      .catch(() => []),
    db
      .select({
        id: clientTelemetryEvents.id,
        eventType: clientTelemetryEvents.eventType,
        path: clientTelemetryEvents.path,
        viewport: clientTelemetryEvents.viewport,
        country: clientTelemetryEvents.country,
        browser: clientTelemetryEvents.browser,
        os: clientTelemetryEvents.os,
        errorMessage: clientTelemetryEvents.errorMessage,
        ttfbMs: clientTelemetryEvents.ttfbMs,
        fcpMs: clientTelemetryEvents.fcpMs,
        lcpMs: clientTelemetryEvents.lcpMs,
        cls: clientTelemetryEvents.cls,
        inpMs: clientTelemetryEvents.inpMs,
        timeOnPageMs: clientTelemetryEvents.timeOnPageMs,
        createdAt: clientTelemetryEvents.createdAt,
      })
      .from(clientTelemetryEvents)
      .where(eq(clientTelemetryEvents.userId, userId))
      .orderBy(desc(clientTelemetryEvents.createdAt))
      .limit(50)
      .catch(
        (): Array<{
          id: string;
          eventType: string;
          path: string;
          viewport: string | null;
          country: string | null;
          browser: string | null;
          os: string | null;
          errorMessage: string | null;
          ttfbMs: number | null;
          fcpMs: number | null;
          lcpMs: number | null;
          cls: number | null;
          inpMs: number | null;
          timeOnPageMs: number | null;
          createdAt: Date;
        }> => [],
      ),
    db
      .select({
        id: emailLogs.id,
        template: emailLogs.template,
        subject: emailLogs.subject,
        status: emailLogs.status,
        errorMessage: emailLogs.errorMessage,
        createdAt: emailLogs.createdAt,
      })
      .from(emailLogs)
      .where(eq(emailLogs.userId, userId))
      .orderBy(desc(emailLogs.createdAt))
      .limit(20)
      .catch(
        (): Array<{
          id: string;
          template: string;
          subject: string;
          status: string;
          errorMessage: string | null;
          createdAt: Date;
        }> => [],
      ),
    db
      .select({
        id: composioConnectedAccounts.id,
        toolkitSlug: composioConnectedAccounts.toolkitSlug,
        status: composioConnectedAccounts.status,
        accountType: composioConnectedAccounts.accountType,
        createdAt: composioConnectedAccounts.createdAt,
      })
      .from(composioConnectedAccounts)
      .where(eq(composioConnectedAccounts.userId, userId))
      .orderBy(desc(composioConnectedAccounts.createdAt))
      .limit(30)
      .catch(
        (): Array<{
          id: string;
          toolkitSlug: string;
          status: string;
          accountType: string;
          createdAt: Date;
        }> => [],
      ),
  ]);

  // Aggregate per-user top tools across all chats
  const userToolCounts = new Map<string, number>();
  for (const chat of chatsTelemetry) {
    for (const [toolName, count] of Object.entries(chat.toolBreakdown)) {
      userToolCounts.set(toolName, (userToolCounts.get(toolName) ?? 0) + count);
    }
  }
  const topTools = Array.from(userToolCounts.entries())
    .map(([toolName, calls]) => ({ toolName, calls }))
    .sort((a, b) => b.calls - a.calls)
    .slice(0, 12);

  // Aggregate code impact & engagement metrics
  let totalLinesAdded = 0;
  let totalLinesRemoved = 0;
  let totalPrsOpened = 0;
  let totalPrsMerged = 0;
  const repoSet = new Set<string>();
  for (const s of userSessions) {
    totalLinesAdded += s.linesAdded ?? 0;
    totalLinesRemoved += s.linesRemoved ?? 0;
    if (s.prNumber) totalPrsOpened += 1;
    if (s.prStatus === "merged") totalPrsMerged += 1;
    if (s.repoOwner && s.repoName) {
      repoSet.add(`${s.repoOwner}/${s.repoName}`);
    }
  }

  // Build 91-day (13-week) activity heatmap + streak & peak UTC hour
  const heatmapByDay = new Map<
    string,
    { events: number; tokens: number; spendUsd: number }
  >();
  const hourCounts = Array.from({ length: 24 }, () => 0);
  const nowUtc = new Date();
  nowUtc.setUTCHours(0, 0, 0, 0);
  const start91d = new Date(nowUtc.getTime() - 90 * 24 * 60 * 60 * 1000);

  for (const row of usageRows) {
    const dt = new Date(row.createdAt);
    if (Number.isNaN(dt.getTime())) continue;
    const hr = dt.getUTCHours();
    if (hr >= 0 && hr < 24) {
      hourCounts[hr] = (hourCounts[hr] ?? 0) + 1;
    }
    if (dt < start91d) continue;
    const dayKey = dt.toISOString().slice(0, 10);
    const cur = heatmapByDay.get(dayKey) ?? {
      events: 0,
      tokens: 0,
      spendUsd: 0,
    };
    cur.events += 1;
    cur.tokens += (row.inputTokens ?? 0) + (row.outputTokens ?? 0);
    cur.spendUsd += row.costUsd ?? 0;
    heatmapByDay.set(dayKey, cur);
  }

  const heatmapDays: AdminUserActivityHeatmapDay[] = [];
  let activeDays91d = 0;
  let longestStreakDays = 0;
  let runningStreak = 0;
  for (let i = 0; i < 91; i += 1) {
    const d = new Date(start91d.getTime() + i * 24 * 60 * 60 * 1000);
    const key = d.toISOString().slice(0, 10);
    const v = heatmapByDay.get(key);
    const events = v?.events ?? 0;
    if (events > 0) {
      activeDays91d += 1;
      runningStreak += 1;
      if (runningStreak > longestStreakDays) {
        longestStreakDays = runningStreak;
      }
    } else {
      runningStreak = 0;
    }
    heatmapDays.push({
      date: key,
      events,
      tokens: v?.tokens ?? 0,
      spendUsd: Math.round((v?.spendUsd ?? 0) * 1000) / 1000,
    });
  }

  // Current streak counts backwards from today (allowing today to be 0 if yesterday was active)
  let currentStreakDays = 0;
  for (let i = heatmapDays.length - 1; i >= 0; i -= 1) {
    const day = heatmapDays[i];
    if (!day) break;
    if (day.events > 0) {
      currentStreakDays += 1;
    } else if (i === heatmapDays.length - 1) {
      continue;
    } else {
      break;
    }
  }

  let peakHourUtc: number | null = null;
  let peakHourCount = 0;
  for (let h = 0; h < 24; h += 1) {
    const count = hourCounts[h] ?? 0;
    if (count > peakHourCount) {
      peakHourCount = count;
      peakHourUtc = h;
    }
  }

  const activityHeatmap: AdminUserActivityHeatmap = {
    days: heatmapDays,
    activeDays91d,
    currentStreakDays,
    longestStreakDays,
    peakHourUtc,
  };

  // Per-user Web Vitals summary from recent client_telemetry_events
  const vitalRows = userClientEventRows.filter(
    (ev) => ev.eventType === "web_vitals",
  );
  const avgNum = (vals: number[]): number | null =>
    vals.length > 0 ? vals.reduce((s, v) => s + v, 0) / vals.length : null;

  const ttfbVals = vitalRows
    .map((r) => r.ttfbMs)
    .filter((v): v is number => typeof v === "number" && v > 0);
  const fcpVals = vitalRows
    .map((r) => r.fcpMs)
    .filter((v): v is number => typeof v === "number" && v > 0);
  const lcpVals = vitalRows
    .map((r) => r.lcpMs)
    .filter((v): v is number => typeof v === "number" && v > 0);
  const clsVals = vitalRows
    .map((r) => r.cls)
    .filter((v): v is number => typeof v === "number" && v >= 0);
  const inpVals = vitalRows
    .map((r) => r.inpMs)
    .filter((v): v is number => typeof v === "number" && v > 0);
  const dwellVals = vitalRows
    .map((r) => r.timeOnPageMs)
    .filter((v): v is number => typeof v === "number" && v > 500);

  const avgTtfb = avgNum(ttfbVals);
  const avgFcp = avgNum(fcpVals);
  const avgLcp = avgNum(lcpVals);
  const avgClsRaw = avgNum(clsVals);
  const avgInp = avgNum(inpVals);
  const avgDwellMs = avgNum(dwellVals);

  const userWebVitals: AdminUserWebVitalsSummary = {
    samples: vitalRows.length,
    avgTtfbMs: avgTtfb !== null ? Math.round(avgTtfb) : null,
    avgFcpMs: avgFcp !== null ? Math.round(avgFcp) : null,
    avgLcpMs: avgLcp !== null ? Math.round(avgLcp) : null,
    avgCls: avgClsRaw !== null ? Math.round(avgClsRaw * 1000) / 1000 : null,
    avgInpMs: avgInp !== null ? Math.round(avgInp) : null,
    avgDwellSec: avgDwellMs !== null ? Math.round(avgDwellMs / 1000) : null,
  };

  const compactionHistory: AdminUserCompactionRow[] = [...compactionRows]
    .sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    )
    .slice(0, 15)
    .map((c) => {
      const pre = Number(c.preCompactTokens) || 0;
      const post = Number(c.postCompactTokens) || 0;
      const savingsPct =
        pre > 0 ? Math.max(0, Math.round(((pre - post) / pre) * 1000) / 10) : 0;
      return {
        id: c.id,
        modelId: c.modelId ?? null,
        preCompactTokens: pre,
        postCompactTokens: post,
        savingsPct,
        compactedToolCalls: Number(c.compactedToolCalls) || 0,
        createdAt: toIsoOrNull(c.createdAt) ?? new Date().toISOString(),
      };
    });

  const activeDaySet = new Set<string>();
  for (const ev of usageRows) {
    const dt = new Date(ev.createdAt);
    if (dt >= cutoff30d) {
      activeDaySet.add(dt.toISOString().slice(0, 10));
    }
  }

  const durations = runRows
    .map((r) => r.totalDurationMs)
    .filter((d) => Number.isFinite(d) && d > 0)
    .sort((a, b) => a - b);
  const avgRunDurationMs =
    durations.length > 0
      ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
      : 0;
  const p95RunDurationMs =
    durations.length > 0
      ? (durations[
          Math.min(durations.length - 1, Math.floor(durations.length * 0.95))
        ] ?? 0)
      : 0;

  const ipSet = new Set<string>();
  const countrySet = new Set<string>();
  if (userRow.lastIpAddress) ipSet.add(userRow.lastIpAddress);
  if (userRow.signupIp) ipSet.add(userRow.signupIp);
  if (userRow.lastCountry) countrySet.add(userRow.lastCountry);
  if (userRow.signupCountry) countrySet.add(userRow.signupCountry);
  for (const s of authSessionRows) {
    if (s.ipAddress) ipSet.add(s.ipAddress);
    if (s.country) countrySet.add(s.country);
  }

  return {
    creditLots: rawCreditLots.map((lot) => ({
      id: lot.id,
      kind: lot.kind,
      originalCents: lot.originalCents,
      remainingCents: lot.remainingCents,
      expired:
        lot.expiresAt.getTime() <= now ||
        (lot.kind === "plan" && passExpired && !userRow.isAdmin),
      expiresAt: toIsoOrNull(lot.expiresAt) ?? new Date().toISOString(),
      createdAt: toIsoOrNull(lot.createdAt) ?? new Date().toISOString(),
    })),
    billingAndUsage: {
      emailVerified: userRow.emailVerified,
      updatedAt: toIsoOrNull(userRow.updatedAt) ?? new Date().toISOString(),
      planId: planDef.id,
      planName: planDef.name,
      priceUsdCents: planDef.priceUsdCents,
      creditBalanceCents: userRow.creditBalanceCents,
      planGrantBalanceCents:
        passExpired && !userRow.isAdmin ? 0 : userRow.planGrantBalanceCents,
      billingAccruedMicros: userRow.billingAccruedMicros,
      billingCustomerCode: userRow.billingCustomerCode ?? null,
      billingSubscriptionCode: userRow.billingSubscriptionCode ?? null,
      billingCycleAnchor: anchorIso,
      recordedPeriodEndAt: recordedPeriodEndAt(userRow.currentPeriodEnd),
      activeBillingRunId: userRow.activeBillingRunId ?? null,
      activeBillingRunClaimedAt: toIsoOrNull(userRow.activeBillingRunClaimedAt),
      dailyMessages24h,
      spend5hCents,
      spend7dCents,
      spend30dCents,
      monthlyCreditReport,
      totalInputTokens,
      totalCachedInputTokens,
      totalOutputTokens,
      cacheHitRatePercent,
      totalToolCalls,
      mainAgentTurns,
      subagentTurns,
      webTurns,
      desktopTurns,
      compactionCount: compactionRows.length,
      compactionTokensSaved,
      sandboxVcpus,
      activeSessionsCount,
      totalSessionsCount: userSessions.length,
      totalChatsCount: userChatRows.length,
      totalMessagesCount: messageRows.length,
      totalUserMessagesCount,
      totalAssistantMessagesCount,
      totalWorkflowRuns: runRows.length,
      completedRuns,
      abortedRuns,
      failedRuns,
    },
    authSessions: authSessionRows.map((s) => {
      const expiresIso = toIsoOrNull(s.expiresAt) ?? new Date(0).toISOString();
      return {
        id: s.id,
        ipAddress: s.ipAddress ?? null,
        userAgent: s.userAgent ?? null,
        country: s.country ?? null,
        city: s.city ?? null,
        deviceType: s.deviceType ?? null,
        browser: s.browser ?? null,
        os: s.os ?? null,
        deviceSummary: summarizeUserAgent(s.userAgent),
        createdAt: toIsoOrNull(s.createdAt) ?? new Date().toISOString(),
        updatedAt: toIsoOrNull(s.updatedAt) ?? new Date().toISOString(),
        expiresAt: expiresIso,
        isActive: new Date(expiresIso).getTime() > now,
      };
    }),
    connectedAccounts: accountRows.map((a) => ({
      id: a.id,
      providerId: a.providerId,
      accountId: a.accountId,
      scope: a.scope ?? null,
      hasRefreshToken: Boolean(a.refreshToken),
      accessTokenExpiresAt: toIsoOrNull(a.accessTokenExpiresAt),
      createdAt: toIsoOrNull(a.createdAt) ?? new Date().toISOString(),
      updatedAt: toIsoOrNull(a.updatedAt) ?? new Date().toISOString(),
    })),
    githubInstallations: installationRows.map((inst) => ({
      id: inst.id,
      installationId: inst.installationId,
      accountLogin: inst.accountLogin,
      accountType: inst.accountType,
      repositorySelection: inst.repositorySelection,
      createdAt: toIsoOrNull(inst.createdAt) ?? new Date().toISOString(),
    })),
    preferences: pref
      ? {
          defaultModelId: pref.defaultModelId ?? null,
          defaultSubagentModelId: pref.defaultSubagentModelId ?? null,
          defaultSandboxType: pref.defaultSandboxType ?? "boxd",
          defaultPermissionMode: pref.defaultPermissionMode,
          autoCommitPush: pref.autoCommitPush,
          autoCreatePr: pref.autoCreatePr,
          guidedFrontendWorkflowEnabled: pref.guidedFrontendWorkflowEnabled,
          publicUsageEnabled: pref.publicUsageEnabled,
          alertsEnabled: pref.alertsEnabled,
        }
      : null,
    chats: chatsTelemetry,
    creditLedger: ledgerRows.map((tx) => ({
      id: tx.id,
      type: tx.type,
      amountCents: tx.amountCents,
      balanceAfterCents: tx.balanceAfterCents,
      description: tx.description ?? null,
      modelId: tx.modelId ?? null,
      billingReference: tx.billingReference ?? null,
      createdAt: toIsoOrNull(tx.createdAt) ?? new Date().toISOString(),
    })),
    topTools,
    codeImpact: {
      totalLinesAdded,
      totalLinesRemoved,
      totalPrsOpened,
      totalPrsMerged,
      distinctRepos: Array.from(repoSet).slice(0, 20),
      activeDays30d: activeDaySet.size,
      avgRunDurationMs,
      p95RunDurationMs,
      uniqueIpsCount: ipSet.size,
      uniqueCountries: Array.from(countrySet),
    },
    mcpServers: userMcpRows.map((m) => ({
      id: m.id,
      name: m.name,
      transport: m.transport,
      enabled: m.enabled,
      lastToolCount: m.lastToolCount ?? null,
      lastConnectionError: m.lastConnectionError ?? null,
    })),
    plugins: userPluginRows.map((p) => ({
      id: p.id,
      slug: p.slug,
      name: p.name,
      category: p.category,
      source: p.source,
      enabled: p.enabled,
      triggerCount: p.triggerCount,
      lastTriggeredAt: toIsoOrNull(p.lastTriggeredAt),
    })),
    secretsSummary: userSecretRows.map((sec) => ({
      id: sec.id,
      name: sec.name,
      injectInSandbox: sec.injectInSandbox,
      usageCount: sec.usageCount,
      lastUsedAt: toIsoOrNull(sec.lastUsedAt),
    })),
    feedbackItems: userFeedbackRows.map((fb) => ({
      id: fb.id,
      category: fb.category,
      sentiment: fb.sentiment ?? null,
      title: fb.title ?? null,
      message: fb.message,
      status: fb.status,
      createdAt: toIsoOrNull(fb.createdAt) ?? new Date().toISOString(),
    })),
    recentClientEvents: userClientEventRows.map((ev) => ({
      id: ev.id,
      eventType: ev.eventType,
      path: ev.path,
      viewport: ev.viewport ?? null,
      country: ev.country ?? null,
      browser: ev.browser ?? null,
      os: ev.os ?? null,
      errorMessage: ev.errorMessage ?? null,
      createdAt: toIsoOrNull(ev.createdAt) ?? new Date().toISOString(),
    })),
    recentEmails: userEmailRows.map((em) => ({
      id: em.id,
      template: em.template,
      subject: em.subject,
      status: em.status,
      errorMessage: em.errorMessage ?? null,
      createdAt: toIsoOrNull(em.createdAt) ?? new Date().toISOString(),
    })),
    connectedApps: userConnectedAppRows.map((app) => ({
      id: app.id,
      toolkitSlug: app.toolkitSlug,
      status: app.status,
      accountType: app.accountType,
      createdAt: toIsoOrNull(app.createdAt) ?? new Date().toISOString(),
    })),
    activityHeatmap,
    userWebVitals,
    compactionHistory,
  };
}

export async function getAdminChatTranscriptMessages(
  chatId: string,
): Promise<AdminChatTranscriptMessageRow[]> {
  const rows = await db
    .select()
    .from(chatMessages)
    .where(eq(chatMessages.chatId, chatId))
    .orderBy(chatMessages.createdAt)
    .catch(() => []);

  return rows.map((row) => {
    const stats = parseMessageStats(row.parts, row.metadata);
    const parts = extractMessagePartsList(row.parts);
    const toolCalls: AdminChatTranscriptMessageRow["toolCalls"] = [];

    for (const part of parts) {
      const type = typeof part.type === "string" ? part.type : "";
      if (type.startsWith("tool-") || type === "dynamic-tool") {
        const toolName =
          typeof part.toolName === "string"
            ? part.toolName
            : type.startsWith("tool-")
              ? type.slice(5)
              : "tool";
        const toolCallId =
          typeof part.toolCallId === "string" ? part.toolCallId : row.id;
        const state =
          typeof part.state === "string" ? part.state : "output-available";
        const rawInput = part.input ?? part.args;
        const rawOutput = part.output ?? part.result;
        const inputPreview =
          rawInput !== undefined
            ? typeof rawInput === "string"
              ? rawInput.slice(0, 300)
              : JSON.stringify(rawInput).slice(0, 300)
            : "";
        const outputPreview =
          rawOutput !== undefined
            ? typeof rawOutput === "string"
              ? rawOutput.slice(0, 300)
              : JSON.stringify(rawOutput).slice(0, 300)
            : "";

        toolCalls.push({
          toolCallId,
          toolName,
          state,
          inputPreview,
          outputPreview,
        });
      }
    }

    return {
      id: row.id,
      role: row.role,
      createdAt: toIsoOrNull(row.createdAt) ?? new Date().toISOString(),
      textPreview: stats.text,
      reasoningPreview: stats.reasoning || null,
      toolCalls,
      inputTokens: stats.inputTokens,
      cachedInputTokens: stats.cachedInputTokens,
      outputTokens: stats.outputTokens,
      costUsd: stats.costUsd > 0 ? stats.costUsd : null,
      modelId: stats.modelId,
    };
  });
}

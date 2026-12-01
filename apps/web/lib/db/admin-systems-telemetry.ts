import "server-only";

import { desc, gte, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import {
  billingWebhookEvents,
  chatDiagnosticEvents,
  composioConnectedAccounts,
  composioOAuthAttempts,
  emailLogs,
  projects,
  shares,
} from "@/lib/db/schema";

export interface DailySystemsPoint {
  date: string;
  label: string;
  emailsSent: number;
  emailsFailed: number;
  webhooks: number;
  diagnostics: number;
}

export interface CountItem {
  name: string;
  count: number;
}

export interface RecentEmailLogRow {
  id: string;
  userId: string | null;
  toEmail: string;
  template: string;
  subject: string;
  status: string;
  errorMessage: string | null;
  createdAt: string;
}

export interface RecentWebhookRow {
  id: string;
  eventType: string;
  eventKey: string;
  processedAt: string;
}

export interface RecentDiagnosticRow {
  id: string;
  chatId: string;
  userId: string;
  eventType: string;
  workflowRunId: string | null;
  createdAt: string;
}

export interface AdminSystemsTelemetry {
  generatedAt: string;
  emails: {
    sent30d: number;
    failed30d: number;
    skipped30d: number;
    deliveryRatePct: number;
    byTemplate: CountItem[];
    recent: RecentEmailLogRow[];
  };
  webhooks: {
    total30d: number;
    byEventType: CountItem[];
    recent: RecentWebhookRow[];
  };
  diagnostics: {
    total30d: number;
    byEventType: CountItem[];
    recent: RecentDiagnosticRow[];
  };
  integrations: {
    activeConnectedAccounts: number;
    totalConnectedAccounts: number;
    oauthCompleted30d: number;
    oauthFailedOrExpired30d: number;
    oauthConversionPct: number;
    byToolkit: CountItem[];
  };
  artifacts: {
    totalProjects: number;
    totalPublicShares: number;
  };
  daily14d: DailySystemsPoint[];
}

export async function getAdminSystemsTelemetry(): Promise<AdminSystemsTelemetry> {
  const now = new Date();
  const cutoff30d = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const cutoff14d = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

  const [
    emailStatusRows,
    emailTemplateRows,
    emailDailyRows,
    recentEmails,
    webhookTypeRows,
    webhookDailyRows,
    recentWebhooks,
    diagTypeRows,
    diagDailyRows,
    recentDiags,
    composioAccountRows,
    composioOauthRows,
    projectCountRow,
    shareCountRow,
  ] = await Promise.all([
    db
      .select({
        status: emailLogs.status,
        count: sql<number>`count(*)::int`,
      })
      .from(emailLogs)
      .where(gte(emailLogs.createdAt, cutoff30d))
      .groupBy(emailLogs.status)
      .catch((): Array<{ status: string; count: number }> => []),

    db
      .select({
        template: emailLogs.template,
        count: sql<number>`count(*)::int`,
      })
      .from(emailLogs)
      .where(gte(emailLogs.createdAt, cutoff30d))
      .groupBy(emailLogs.template)
      .orderBy(desc(sql`count(*)`))
      .limit(12)
      .catch((): Array<{ template: string; count: number }> => []),

    db
      .select({
        day: sql<string>`to_char(date_trunc('day', ${emailLogs.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
        status: emailLogs.status,
        count: sql<number>`count(*)::int`,
      })
      .from(emailLogs)
      .where(gte(emailLogs.createdAt, cutoff14d))
      .groupBy(
        sql`to_char(date_trunc('day', ${emailLogs.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
        emailLogs.status,
      )
      .catch((): Array<{ day: string; status: string; count: number }> => []),

    db
      .select({
        id: emailLogs.id,
        userId: emailLogs.userId,
        toEmail: emailLogs.toEmail,
        template: emailLogs.template,
        subject: emailLogs.subject,
        status: emailLogs.status,
        errorMessage: emailLogs.errorMessage,
        createdAt: emailLogs.createdAt,
      })
      .from(emailLogs)
      .orderBy(desc(emailLogs.createdAt))
      .limit(20)
      .catch(
        (): Array<{
          id: string;
          userId: string | null;
          toEmail: string;
          template: string;
          subject: string;
          status: string;
          errorMessage: string | null;
          createdAt: Date;
        }> => [],
      ),

    db
      .select({
        eventType: billingWebhookEvents.eventType,
        count: sql<number>`count(*)::int`,
      })
      .from(billingWebhookEvents)
      .where(gte(billingWebhookEvents.processedAt, cutoff30d))
      .groupBy(billingWebhookEvents.eventType)
      .orderBy(desc(sql`count(*)`))
      .limit(12)
      .catch((): Array<{ eventType: string; count: number }> => []),

    db
      .select({
        day: sql<string>`to_char(date_trunc('day', ${billingWebhookEvents.processedAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
        count: sql<number>`count(*)::int`,
      })
      .from(billingWebhookEvents)
      .where(gte(billingWebhookEvents.processedAt, cutoff14d))
      .groupBy(
        sql`to_char(date_trunc('day', ${billingWebhookEvents.processedAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
      )
      .catch((): Array<{ day: string; count: number }> => []),

    db
      .select({
        id: billingWebhookEvents.id,
        eventType: billingWebhookEvents.eventType,
        eventKey: billingWebhookEvents.eventKey,
        processedAt: billingWebhookEvents.processedAt,
      })
      .from(billingWebhookEvents)
      .orderBy(desc(billingWebhookEvents.processedAt))
      .limit(20)
      .catch(
        (): Array<{
          id: string;
          eventType: string;
          eventKey: string;
          processedAt: Date;
        }> => [],
      ),

    db
      .select({
        eventType: chatDiagnosticEvents.eventType,
        count: sql<number>`count(*)::int`,
      })
      .from(chatDiagnosticEvents)
      .where(gte(chatDiagnosticEvents.createdAt, cutoff30d))
      .groupBy(chatDiagnosticEvents.eventType)
      .orderBy(desc(sql`count(*)`))
      .limit(12)
      .catch((): Array<{ eventType: string; count: number }> => []),

    db
      .select({
        day: sql<string>`to_char(date_trunc('day', ${chatDiagnosticEvents.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
        count: sql<number>`count(*)::int`,
      })
      .from(chatDiagnosticEvents)
      .where(gte(chatDiagnosticEvents.createdAt, cutoff14d))
      .groupBy(
        sql`to_char(date_trunc('day', ${chatDiagnosticEvents.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
      )
      .catch((): Array<{ day: string; count: number }> => []),

    db
      .select({
        id: chatDiagnosticEvents.id,
        chatId: chatDiagnosticEvents.chatId,
        userId: chatDiagnosticEvents.userId,
        eventType: chatDiagnosticEvents.eventType,
        workflowRunId: chatDiagnosticEvents.workflowRunId,
        createdAt: chatDiagnosticEvents.createdAt,
      })
      .from(chatDiagnosticEvents)
      .orderBy(desc(chatDiagnosticEvents.createdAt))
      .limit(20)
      .catch(
        (): Array<{
          id: string;
          chatId: string;
          userId: string;
          eventType: string;
          workflowRunId: string | null;
          createdAt: Date;
        }> => [],
      ),

    db
      .select({
        toolkitSlug: composioConnectedAccounts.toolkitSlug,
        status: composioConnectedAccounts.status,
        count: sql<number>`count(*)::int`,
      })
      .from(composioConnectedAccounts)
      .groupBy(
        composioConnectedAccounts.toolkitSlug,
        composioConnectedAccounts.status,
      )
      .catch(
        (): Array<{ toolkitSlug: string; status: string; count: number }> => [],
      ),

    db
      .select({
        status: composioOAuthAttempts.status,
        count: sql<number>`count(*)::int`,
      })
      .from(composioOAuthAttempts)
      .where(gte(composioOAuthAttempts.createdAt, cutoff30d))
      .groupBy(composioOAuthAttempts.status)
      .catch((): Array<{ status: string; count: number }> => []),

    db
      .select({ count: sql<number>`count(*)::int` })
      .from(projects)
      .catch(() => [{ count: 0 }]),

    db
      .select({ count: sql<number>`count(*)::int` })
      .from(shares)
      .catch(() => [{ count: 0 }]),
  ]);

  let sent30d = 0;
  let failed30d = 0;
  let skipped30d = 0;
  for (const r of emailStatusRows) {
    const c = Number(r.count) || 0;
    if (r.status === "sent") sent30d += c;
    else if (r.status === "failed") failed30d += c;
    else skipped30d += c;
  }
  const emailAttempts = sent30d + failed30d;
  const deliveryRatePct =
    emailAttempts > 0 ? (sent30d / emailAttempts) * 100 : 100;

  let totalWebhooks30d = 0;
  const webhooksByType: CountItem[] = webhookTypeRows.map((r) => {
    const c = Number(r.count) || 0;
    totalWebhooks30d += c;
    return { name: r.eventType, count: c };
  });

  let totalDiagnostics30d = 0;
  const diagsByType: CountItem[] = diagTypeRows.map((r) => {
    const c = Number(r.count) || 0;
    totalDiagnostics30d += c;
    return { name: r.eventType, count: c };
  });

  let activeConnectedAccounts = 0;
  let totalConnectedAccounts = 0;
  const toolkitMap = new Map<string, number>();
  for (const row of composioAccountRows) {
    const c = Number(row.count) || 0;
    totalConnectedAccounts += c;
    if (row.status === "ACTIVE") activeConnectedAccounts += c;
    toolkitMap.set(row.toolkitSlug, (toolkitMap.get(row.toolkitSlug) ?? 0) + c);
  }
  const byToolkit: CountItem[] = Array.from(toolkitMap.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  let oauthCompleted30d = 0;
  let oauthFailedOrExpired30d = 0;
  let oauthTotal30d = 0;
  for (const r of composioOauthRows) {
    const c = Number(r.count) || 0;
    oauthTotal30d += c;
    if (r.status === "COMPLETED") oauthCompleted30d += c;
    else if (r.status === "FAILED" || r.status === "EXPIRED") {
      oauthFailedOrExpired30d += c;
    }
  }
  const oauthConversionPct =
    oauthTotal30d > 0 ? (oauthCompleted30d / oauthTotal30d) * 100 : 0;

  // Build 14d timeline
  const dailyMap = new Map<
    string,
    {
      emailsSent: number;
      emailsFailed: number;
      webhooks: number;
      diagnostics: number;
    }
  >();
  for (let i = 13; i >= 0; i -= 1) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
    dailyMap.set(d.toISOString().slice(0, 10), {
      emailsSent: 0,
      emailsFailed: 0,
      webhooks: 0,
      diagnostics: 0,
    });
  }

  for (const r of emailDailyRows) {
    const b = dailyMap.get(r.day);
    if (!b) continue;
    if (r.status === "sent") b.emailsSent += Number(r.count) || 0;
    else if (r.status === "failed") b.emailsFailed += Number(r.count) || 0;
  }
  for (const r of webhookDailyRows) {
    const b = dailyMap.get(r.day);
    if (b) b.webhooks += Number(r.count) || 0;
  }
  for (const r of diagDailyRows) {
    const b = dailyMap.get(r.day);
    if (b) b.diagnostics += Number(r.count) || 0;
  }

  const daily14d: DailySystemsPoint[] = Array.from(dailyMap.entries()).map(
    ([date, v]) => ({
      date,
      label: date.slice(5),
      ...v,
    }),
  );

  return {
    generatedAt: now.toISOString(),
    emails: {
      sent30d,
      failed30d,
      skipped30d,
      deliveryRatePct,
      byTemplate: emailTemplateRows.map((r) => ({
        name: r.template,
        count: Number(r.count) || 0,
      })),
      recent: recentEmails.map((r) => ({
        id: r.id,
        userId: r.userId,
        toEmail: r.toEmail,
        template: r.template,
        subject: r.subject,
        status: r.status,
        errorMessage: r.errorMessage,
        createdAt: new Date(r.createdAt).toISOString(),
      })),
    },
    webhooks: {
      total30d: totalWebhooks30d,
      byEventType: webhooksByType,
      recent: recentWebhooks.map((r) => ({
        id: r.id,
        eventType: r.eventType,
        eventKey: r.eventKey,
        processedAt: new Date(r.processedAt).toISOString(),
      })),
    },
    diagnostics: {
      total30d: totalDiagnostics30d,
      byEventType: diagsByType,
      recent: recentDiags.map((r) => ({
        id: r.id,
        chatId: r.chatId,
        userId: r.userId,
        eventType: r.eventType,
        workflowRunId: r.workflowRunId,
        createdAt: new Date(r.createdAt).toISOString(),
      })),
    },
    integrations: {
      activeConnectedAccounts,
      totalConnectedAccounts,
      oauthCompleted30d,
      oauthFailedOrExpired30d,
      oauthConversionPct,
      byToolkit,
    },
    artifacts: {
      totalProjects: Number(projectCountRow[0]?.count) || 0,
      totalPublicShares: Number(shareCountRow[0]?.count) || 0,
    },
    daily14d,
  };
}

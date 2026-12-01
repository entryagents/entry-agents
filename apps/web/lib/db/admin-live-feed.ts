import "server-only";

import { desc, eq, ne } from "drizzle-orm";
import { db } from "@/lib/db/client";
import {
  clientTelemetryEvents,
  creditTransactions,
  emailLogs,
  feedback,
  users,
  workflowRuns,
} from "@/lib/db/schema";

export type LiveFeedCategory =
  | "signup"
  | "billing"
  | "run"
  | "email"
  | "feedback"
  | "client_error";

export interface AdminLiveFeedEvent {
  id: string;
  category: LiveFeedCategory;
  severity: "info" | "success" | "warning" | "error";
  title: string;
  detail: string;
  userId: string | null;
  userLabel: string | null;
  createdAt: string;
}

export interface AdminLiveFeedPayload {
  generatedAt: string;
  events: AdminLiveFeedEvent[];
  countsByCategory: Record<LiveFeedCategory, number>;
}

function formatUsdCents(cents: number): string {
  const neg = cents < 0;
  const abs = Math.abs(cents) / 100;
  return `${neg ? "-" : "+"}$${abs.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export async function getAdminLiveFeed(): Promise<AdminLiveFeedPayload> {
  const [
    recentSignups,
    recentBilling,
    recentRuns,
    recentEmails,
    recentFeedback,
    recentJsErrors,
  ] = await Promise.all([
    db
      .select({
        id: users.id,
        username: users.username,
        email: users.email,
        plan: users.plan,
        country: users.signupCountry,
        createdAt: users.createdAt,
      })
      .from(users)
      .orderBy(desc(users.createdAt))
      .limit(20)
      .catch(() => []),

    db
      .select({
        id: creditTransactions.id,
        userId: creditTransactions.userId,
        username: users.username,
        type: creditTransactions.type,
        amountCents: creditTransactions.amountCents,
        description: creditTransactions.description,
        createdAt: creditTransactions.createdAt,
      })
      .from(creditTransactions)
      .innerJoin(users, eq(creditTransactions.userId, users.id))
      .where(ne(creditTransactions.type, "usage_debit"))
      .orderBy(desc(creditTransactions.createdAt))
      .limit(25)
      .catch(() => []),

    db
      .select({
        id: workflowRuns.id,
        userId: workflowRuns.userId,
        username: users.username,
        modelId: workflowRuns.modelId,
        status: workflowRuns.status,
        totalDurationMs: workflowRuns.totalDurationMs,
        errorMessage: workflowRuns.errorMessage,
        createdAt: workflowRuns.createdAt,
      })
      .from(workflowRuns)
      .innerJoin(users, eq(workflowRuns.userId, users.id))
      .orderBy(desc(workflowRuns.createdAt))
      .limit(25)
      .catch(() => []),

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
      .catch(() => []),

    db
      .select({
        id: feedback.id,
        userId: feedback.userId,
        category: feedback.category,
        sentiment: feedback.sentiment,
        title: feedback.title,
        message: feedback.message,
        createdAt: feedback.createdAt,
      })
      .from(feedback)
      .orderBy(desc(feedback.createdAt))
      .limit(15)
      .catch(() => []),

    db
      .select({
        id: clientTelemetryEvents.id,
        userId: clientTelemetryEvents.userId,
        path: clientTelemetryEvents.path,
        errorMessage: clientTelemetryEvents.errorMessage,
        browser: clientTelemetryEvents.browser,
        os: clientTelemetryEvents.os,
        createdAt: clientTelemetryEvents.createdAt,
      })
      .from(clientTelemetryEvents)
      .where(eq(clientTelemetryEvents.eventType, "client_error"))
      .orderBy(desc(clientTelemetryEvents.createdAt))
      .limit(20)
      .catch(() => []),
  ]);

  const events: AdminLiveFeedEvent[] = [];

  for (const u of recentSignups) {
    events.push({
      id: `signup:${u.id}`,
      category: "signup",
      severity: "success",
      title: `New signup: ${u.username}`,
      detail: [u.email, u.plan, u.country].filter(Boolean).join(" · "),
      userId: u.id,
      userLabel: u.username,
      createdAt: new Date(u.createdAt).toISOString(),
    });
  }

  for (const b of recentBilling) {
    events.push({
      id: `billing:${b.id}`,
      category: "billing",
      severity: b.amountCents > 0 ? "success" : "info",
      title: `${b.type.replaceAll("_", " ")} (${formatUsdCents(b.amountCents)})`,
      detail: b.description ?? b.type,
      userId: b.userId,
      userLabel: b.username,
      createdAt: new Date(b.createdAt).toISOString(),
    });
  }

  for (const r of recentRuns) {
    const durSec =
      r.totalDurationMs > 0 ? `${(r.totalDurationMs / 1000).toFixed(1)}s` : "—";
    events.push({
      id: `run:${r.id}`,
      category: "run",
      severity:
        r.status === "failed"
          ? "error"
          : r.status === "aborted"
            ? "warning"
            : "info",
      title: `Run ${r.status}: ${r.modelId ?? "default"}`,
      detail:
        r.status === "failed" && r.errorMessage
          ? r.errorMessage.slice(0, 120)
          : `Duration ${durSec}`,
      userId: r.userId,
      userLabel: r.username,
      createdAt: new Date(r.createdAt).toISOString(),
    });
  }

  for (const e of recentEmails) {
    events.push({
      id: `email:${e.id}`,
      category: "email",
      severity: e.status === "failed" ? "error" : "info",
      title: `Email ${e.status}: ${e.template}`,
      detail: e.errorMessage
        ? `${e.toEmail} — ${e.errorMessage.slice(0, 90)}`
        : `${e.toEmail} · ${e.subject}`,
      userId: e.userId,
      userLabel: e.toEmail,
      createdAt: new Date(e.createdAt).toISOString(),
    });
  }

  for (const f of recentFeedback) {
    events.push({
      id: `feedback:${f.id}`,
      category: "feedback",
      severity: f.category === "bug" ? "warning" : "info",
      title: `Feedback (${f.category}): ${f.title || "Untitled"}`,
      detail: f.message.slice(0, 120),
      userId: f.userId,
      userLabel: f.sentiment ?? f.category,
      createdAt: new Date(f.createdAt).toISOString(),
    });
  }

  for (const err of recentJsErrors) {
    events.push({
      id: `err:${err.id}`,
      category: "client_error",
      severity: "error",
      title: `Browser JS error on ${err.path}`,
      detail: `${err.errorMessage ?? "Unknown error"}${err.browser ? ` (${err.browser} · ${err.os ?? ""})` : ""}`,
      userId: err.userId,
      userLabel: err.browser ?? "Browser",
      createdAt: new Date(err.createdAt).toISOString(),
    });
  }

  events.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );

  const sliced = events.slice(0, 80);
  const countsByCategory: Record<LiveFeedCategory, number> = {
    signup: 0,
    billing: 0,
    run: 0,
    email: 0,
    feedback: 0,
    client_error: 0,
  };
  for (const ev of sliced) {
    countsByCategory[ev.category] += 1;
  }

  return {
    generatedAt: new Date().toISOString(),
    events: sliced,
    countsByCategory,
  };
}

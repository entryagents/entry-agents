import {
  finalizeAutomationRunRecord,
  finalizePrReviewRunRecord,
  getAutomationById,
  getAutomationRunById,
  getPrReviewRunById,
  getRepoReviewConfig,
} from "@/lib/db/automations";
import type { PrReviewFinding } from "@/lib/db/schema";
import {
  sendAutomationCompletedEmail,
  sendAutomationFailedEmail,
  sendPrReviewCompletedEmail,
} from "@/lib/email/client";
import { verifyRepoAccess } from "@/lib/github/access";
import {
  mintInstallationToken,
  revokeInstallationToken,
} from "@/lib/github/app";
import { getUserGitHubToken } from "@/lib/github/token";

const APP_URL = (
  process.env.NEXT_PUBLIC_APP_URL ||
  process.env.APP_URL ||
  "https://entry-agents.dev"
).replace(/\/+$/, "");

export function extractPrReviewPayload(assistantText: string): {
  verdict: "approve" | "comment" | "request_changes";
  summary: string;
  findings: PrReviewFinding[];
  isStructuredReview: boolean;
} {
  const jsonBlockMatch = assistantText.match(
    /```(?:json)?\s*([\s\S]*?"verdict"[\s\S]*?)```/i,
  );
  if (jsonBlockMatch?.[1]) {
    try {
      const parsed = JSON.parse(jsonBlockMatch[1]) as {
        verdict?: string;
        summary?: string;
        findings?: Array<Record<string, unknown>>;
      };
      const rawVerdict = String(parsed.verdict ?? "comment").toLowerCase();
      const verdict: "approve" | "comment" | "request_changes" =
        rawVerdict === "approve"
          ? "approve"
          : rawVerdict === "request_changes"
            ? "request_changes"
            : "comment";
      const allowedSev = new Set(["critical", "high", "medium", "low", "nit"]);
      const findings: PrReviewFinding[] = Array.isArray(parsed.findings)
        ? parsed.findings
            .slice(0, 30)
            .filter(
              (f) => f && typeof f === "object" && typeof f.title === "string",
            )
            .map((f) => {
              const sev = String(f.severity ?? "medium").toLowerCase();
              return {
                severity: (allowedSev.has(sev)
                  ? sev
                  : "medium") as PrReviewFinding["severity"],
                title: String(f.title).slice(0, 180),
                ...(typeof f.file === "string"
                  ? { file: f.file.slice(0, 260) }
                  : {}),
                ...(typeof f.line === "number" && Number.isInteger(f.line)
                  ? { line: f.line }
                  : {}),
                description: String(f.description ?? "").slice(0, 1000),
                ...(typeof f.suggestion === "string"
                  ? { suggestion: f.suggestion.slice(0, 800) }
                  : {}),
              };
            })
        : [];
      const summary =
        typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim()
          : assistantText.replace(jsonBlockMatch[0], "").trim().slice(0, 1200);
      return { verdict, summary, findings, isStructuredReview: true };
    } catch {
      // Fall through to plain reply
    }
  }

  return {
    verdict: "comment",
    summary: assistantText.trim().slice(0, 3500),
    findings: [],
    isStructuredReview: false,
  };
}

async function resolveGithubBotOrUserToken(params: {
  userId: string;
  repoOwner: string;
  repoName: string;
}): Promise<{ token: string; isInstallationToken: boolean } | null> {
  // Prefer Entry GitHub App installation token so comments appear from the Entry Bot!
  const access = await verifyRepoAccess({
    userId: params.userId,
    owner: params.repoOwner,
    repo: params.repoName,
    requiredUserPermission: "read",
  }).catch(() => ({ ok: false as const }));

  if (access.ok) {
    const scoped = await mintInstallationToken({
      installationId: access.installationId,
      repositoryIds: [access.repositoryId],
      permissions: {
        pull_requests: "write",
        issues: "write",
        contents: "read",
      },
    }).catch(() => null);
    if (scoped?.token) {
      return { token: scoped.token, isInstallationToken: true };
    }
  }

  const userToken = await getUserGitHubToken(params.userId).catch(() => null);
  if (userToken) {
    return { token: userToken, isInstallationToken: false };
  }
  return null;
}

async function postGithubReviewOrComment(params: {
  userId: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  headSha: string;
  chatId: string;
  prReviewRunId: string;
  isMentionCustomTask: boolean;
  verdict: "approve" | "comment" | "request_changes";
  summary: string;
  findings: PrReviewFinding[];
  rawAssistantText: string;
}): Promise<{ reviewId?: string; commentUrl?: string }> {
  const tokenInfo = await resolveGithubBotOrUserToken({
    userId: params.userId,
    repoOwner: params.repoOwner,
    repoName: params.repoName,
  });
  if (!tokenInfo) return {};

  const owner = encodeURIComponent(params.repoOwner);
  const repo = encodeURIComponent(params.repoName);
  const headers = {
    Authorization: `Bearer ${tokenInfo.token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
    "User-Agent": "EntryBot/1.0",
  };

  const chatUrl = `${APP_URL}/chats/${encodeURIComponent(params.chatId)}`;
  const fixUrl = `${chatUrl}?fixPrReviewRunId=${encodeURIComponent(params.prReviewRunId)}`;

  try {
    // For custom "@entry <anything>" mentions on PRs or Issues, post a clean issue comment reply
    if (params.isMentionCustomTask || params.headSha === "issue") {
      const cleanBody = params.rawAssistantText.trim().slice(0, 60_000);
      const commentBody = [
        cleanBody || params.summary || "Completed request.",
        "",
        "---",
        `[Open in Entry →](${chatUrl})`,
      ].join("\n");

      const res = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/issues/${params.prNumber}/comments`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ body: commentBody }),
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (res.ok) {
        const data = (await res.json()) as { id?: number; html_url?: string };
        return {
          reviewId: data.id ? String(data.id) : undefined,
          commentUrl: data.html_url,
        };
      }
      return {};
    }

    // Structured Pull Request Review
    const verdictBadge =
      params.verdict === "approve"
        ? "Approved"
        : params.verdict === "request_changes"
          ? "Changes Requested"
          : "Comment";

    const lines: string[] = [
      `### Entry Automated Review — **${verdictBadge}**`,
      "",
      params.summary || "Review completed.",
    ];

    if (params.findings.length > 0) {
      lines.push("", "#### Findings");
      params.findings.forEach((f, idx) => {
        const loc = f.file ? ` \`${f.file}${f.line ? `:${f.line}` : ""}\`` : "";
        const singleFixUrl = `${fixUrl}&findingIndex=${idx}`;
        lines.push(
          `${idx + 1}. **[${f.severity.toUpperCase()}] ${f.title}**${loc} — [Fix this in Entry →](${singleFixUrl})`,
        );
        if (f.description) lines.push(`   ${f.description}`);
        if (f.suggestion) lines.push(`   *Suggestion:* ${f.suggestion}`);
      });
    }

    lines.push(
      "",
      "---",
      params.findings.length > 0
        ? `[**Fix all in Entry →**](${fixUrl}) · [View full review chat](${chatUrl})`
        : `[Open review chat in Entry →](${chatUrl})`,
    );

    const ghEvent =
      params.verdict === "approve"
        ? "APPROVE"
        : params.verdict === "request_changes"
          ? "REQUEST_CHANGES"
          : "COMMENT";

    // Attempt PR review API first; fallback to issue comment (e.g. cannot APPROVE own PR)
    const reviewRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/pulls/${params.prNumber}/reviews`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          commit_id:
            params.headSha && params.headSha.length >= 7
              ? params.headSha
              : undefined,
          body: lines.join("\n"),
          event: ghEvent,
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );

    if (reviewRes.ok) {
      const data = (await reviewRes.json()) as {
        id?: number;
        html_url?: string;
      };
      return {
        reviewId: data.id ? String(data.id) : undefined,
        commentUrl: data.html_url,
      };
    }

    const fallbackRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/issues/${params.prNumber}/comments`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ body: lines.join("\n") }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (fallbackRes.ok) {
      const data = (await fallbackRes.json()) as {
        id?: number;
        html_url?: string;
      };
      return {
        reviewId: data.id ? String(data.id) : undefined,
        commentUrl: data.html_url,
      };
    }
    return {};
  } catch (err) {
    console.warn(
      "[automations/finalize] Failed posting GitHub review/comment:",
      err,
    );
    return {};
  } finally {
    if (tokenInfo.isInstallationToken) {
      await revokeInstallationToken(tokenInfo.token).catch(() => {});
    }
  }
}

export async function finalizeAutomationOrPrReviewRun(params: {
  automationRunId?: string;
  automationId?: string;
  prReviewRunId?: string;
  isMentionCustomTask?: boolean;
  chatId: string;
  userId: string;
  workflowStatus: "completed" | "failed" | "aborted";
  assistantText: string;
  errorMessage?: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
}): Promise<void> {
  // 1. Finalize Automation Run
  if (params.automationRunId && params.automationId) {
    const existingRun = await getAutomationRunById(params.automationRunId);
    if (
      existingRun &&
      (existingRun.status === "queued" || existingRun.status === "running")
    ) {
      const status =
        params.workflowStatus === "aborted"
          ? "cancelled"
          : params.workflowStatus === "failed"
            ? "failed"
            : "succeeded";

      const summary = params.assistantText.trim().slice(0, 1200) || null;
      const result = await finalizeAutomationRunRecord({
        runId: params.automationRunId,
        automationId: params.automationId,
        status,
        summary,
        errorMessage: params.errorMessage ?? null,
        costUsd: params.costUsd,
        inputTokens: params.inputTokens,
        outputTokens: params.outputTokens,
        durationMs: params.durationMs,
      });

      const automation = await getAutomationById(params.automationId);
      if (automation && automation.notifyEmailOn !== "never") {
        if (status === "succeeded" && automation.notifyEmailOn === "always") {
          await sendAutomationCompletedEmail({
            userId: params.userId,
            automationRunId: params.automationRunId,
            automationName: automation.name,
            chatId: params.chatId,
            summary: summary || "Completed cleanly.",
            durationMs: params.durationMs,
            costUsd: params.costUsd,
          }).catch(() => {});
        } else if (status === "failed") {
          await sendAutomationFailedEmail({
            userId: params.userId,
            automationRunId: params.automationRunId,
            automationName: automation.name,
            chatId: params.chatId,
            errorSummary: params.errorMessage || "Automation run failed.",
            autoPaused: result.autoPaused,
          }).catch(() => {});
        }
      }
    }
  }

  // 2. Finalize PR Review / @entry Bot Run
  if (params.prReviewRunId) {
    const existingReview = await getPrReviewRunById(params.prReviewRunId);
    if (
      existingReview &&
      (existingReview.status === "queued" ||
        existingReview.status === "running")
    ) {
      if (params.workflowStatus === "aborted") {
        await finalizePrReviewRunRecord({
          runId: params.prReviewRunId,
          status: "cancelled",
          costUsd: params.costUsd,
          durationMs: params.durationMs,
        });
        return;
      }

      if (params.workflowStatus === "failed") {
        await finalizePrReviewRunRecord({
          runId: params.prReviewRunId,
          status: "failed",
          errorMessage: params.errorMessage ?? "PR review run failed.",
          costUsd: params.costUsd,
          durationMs: params.durationMs,
        });
        return;
      }

      const extracted = extractPrReviewPayload(params.assistantText);
      const isCustom =
        Boolean(params.isMentionCustomTask) || !extracted.isStructuredReview;

      const posted = await postGithubReviewOrComment({
        userId: params.userId,
        repoOwner: existingReview.repoOwner,
        repoName: existingReview.repoName,
        prNumber: existingReview.prNumber,
        headSha: existingReview.headSha,
        chatId: params.chatId,
        prReviewRunId: existingReview.id,
        isMentionCustomTask: isCustom,
        verdict: extracted.verdict,
        summary: extracted.summary,
        findings: extracted.findings,
        rawAssistantText: params.assistantText,
      });

      await finalizePrReviewRunRecord({
        runId: existingReview.id,
        status: "completed",
        verdict: extracted.verdict,
        summary: extracted.summary,
        findings: extracted.findings,
        githubReviewId: posted.reviewId ?? null,
        githubCommentUrl: posted.commentUrl ?? null,
        costUsd: params.costUsd,
        durationMs: params.durationMs,
      });

      const cfg = await getRepoReviewConfig(
        params.userId,
        existingReview.repoOwner,
        existingReview.repoName,
      ).catch(() => undefined);

      if (cfg?.notifyEmail !== false) {
        await sendPrReviewCompletedEmail({
          userId: params.userId,
          prReviewRunId: existingReview.id,
          repoFullName: `${existingReview.repoOwner}/${existingReview.repoName}`,
          prNumber: existingReview.prNumber,
          prTitle: existingReview.prTitle,
          verdict: extracted.verdict,
          findingsCount: extracted.findings.length,
          summary: extracted.summary,
          chatId: params.chatId,
        }).catch(() => {});
      }
    }
  }
}

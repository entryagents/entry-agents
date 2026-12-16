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
  getAppJwt,
  isGitHubAppConfigured,
  mintInstallationToken,
  mintReadOnlyInstallationToken,
  revokeInstallationToken,
} from "@/lib/github/app";

const APP_URL = (
  process.env.NEXT_PUBLIC_APP_URL ||
  process.env.APP_URL ||
  "https://entry-agents.dev"
).replace(/\/+$/, "");

export function extractPrReviewPayload(assistantText: string): {
  verdict: "approve" | "comment" | "request_changes";
  summary: string;
  findings: PrReviewFinding[];
  confidence: number | null;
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
        confidence?: unknown;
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
      const rawConfidence =
        typeof parsed.confidence === "number" ? parsed.confidence : Number.NaN;
      const confidence =
        Number.isFinite(rawConfidence) &&
        rawConfidence >= 0 &&
        rawConfidence <= 5
          ? Math.round(rawConfidence)
          : null;
      return {
        verdict,
        summary,
        findings,
        confidence,
        isStructuredReview: true,
      };
    } catch {
      // Fall through to plain reply
    }
  }

  return {
    verdict: "comment",
    summary: assistantText.trim().slice(0, 3500),
    findings: [],
    confidence: null,
    isStructuredReview: false,
  };
}

/**
 * Resolve a GitHub App *installation* token for posting bot reviews/comments.
 *
 * STRICT bot-only policy: automated PR reviews and @entry-agents bot replies
 * must ALWAYS be authored by the Entry GitHub App bot
 * (`entry-agents[bot]`). We deliberately never fall back to the connected
 * user's personal/OAuth token — posting as the user misattributes bot output,
 * can approve the user's own PRs incorrectly, and bypasses the app's
 * permission scoping. If no installation token can be minted we return null
 * and the caller posts nothing (fail closed).
 */
async function resolveGithubBotToken(params: {
  userId: string;
  repoOwner: string;
  repoName: string;
}): Promise<{ token: string } | null> {
  if (!isGitHubAppConfigured()) {
    console.warn(
      "[automations/finalize] GitHub App not configured; refusing to post bot review as user",
    );
    return null;
  }

  // verifyRepoAccess resolves the installation + repository for this repo.
  // It needs the owning user's GitHub connection only to LOCATE the
  // installation — the token we mint and post with is always the app's.
  const access = await verifyRepoAccess({
    userId: params.userId,
    owner: params.repoOwner,
    repo: params.repoName,
    requiredUserPermission: "read",
  }).catch(() => ({ ok: false as const }));

  let installationId: number | null = access.ok ? access.installationId : null;
  let repositoryId: number | null = access.ok ? access.repositoryId : null;

  // The DB lookup misses when the app is installed on an account that has no
  // Entry user row (e.g. `entryagents`, with `thirdbase1` as collaborator) —
  // the installation exists on GitHub even though no github_installations row
  // does. Ask GitHub directly which installation covers this repo and resolve
  // the repository id through a metadata-only installation token.
  if (installationId === null) {
    const discovered = await discoverRepoInstallation({
      repoOwner: params.repoOwner,
      repoName: params.repoName,
    }).catch(() => null);
    installationId = discovered?.installationId ?? null;
    repositoryId = discovered?.repositoryId ?? null;
  }

  if (installationId === null || repositoryId === null) {
    console.warn(
      "[automations/finalize] No GitHub App installation found for repo; skipping bot post",
      { repoOwner: params.repoOwner, repoName: params.repoName },
    );
    return null;
  }

  const scoped = await mintInstallationToken({
    installationId,
    repositoryIds: [repositoryId],
    permissions: {
      pull_requests: "write",
      issues: "write",
      contents: "read",
    },
  }).catch(() => null);

  if (scoped?.token) {
    return { token: scoped.token };
  }
  console.warn(
    "[automations/finalize] Failed to mint installation token; skipping bot post",
  );
  return null;
}

/**
 * Ask GitHub which App installation covers `owner/repo`, then resolve the repo
 * id through a metadata-only installation token. Works with no DB rows — the
 * GitHub App API is the source of truth for installations.
 */
async function discoverRepoInstallation(params: {
  repoOwner: string;
  repoName: string;
}): Promise<{ installationId: number; repositoryId: number } | null> {
  const appJwt = await getAppJwt().catch(() => null);
  if (!appJwt) return null;

  const owner = encodeURIComponent(params.repoOwner);
  const repo = encodeURIComponent(params.repoName);
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/installation`,
    {
      headers: {
        Authorization: `Bearer ${appJwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!res.ok) return null;
  const installation = (await res.json()) as { id?: number };
  if (typeof installation.id !== "number") return null;

  const readToken = await mintReadOnlyInstallationToken(installation.id).catch(
    () => null,
  );
  if (!readToken) return null;
  try {
    const repoRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}`,
      {
        headers: {
          Authorization: `Bearer ${readToken}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!repoRes.ok) return null;
    const repoData = (await repoRes.json()) as { id?: number };
    if (typeof repoData.id !== "number") return null;
    return {
      installationId: installation.id,
      repositoryId: repoData.id,
    };
  } finally {
    await revokeInstallationToken(readToken).catch(() => {});
  }
}

/**
 * Existing inline-review-comment keys already posted by our bot on this PR.
 * One thread per finding across re-reviews (Greptile/CodeRabbit/Devin
 * lifecycle: don't re-post the same comment on every push).
 * Key = path + line + "[SEVERITY title]".
 */
async function fetchExistingBotInlineKeys(params: {
  token: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  botLogin: string;
}): Promise<Set<string>> {
  const owner = encodeURIComponent(params.repoOwner);
  const repo = encodeURIComponent(params.repoName);
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/pulls/${params.prNumber}/comments?per_page=100`,
    {
      headers: {
        Authorization: `Bearer ${params.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(15_000),
    },
  ).catch(() => null);
  if (!res?.ok) return new Set();
  const rows = (await res.json().catch(() => [])) as Array<{
    user?: { login?: string };
    path?: string;
    line?: number | null;
    body?: string;
  }>;
  if (!Array.isArray(rows)) return new Set();
  const keys = new Set<string>();
  for (const row of rows) {
    if (row.user?.login !== params.botLogin) continue;
    const titleMatch = (row.body ?? "").match(/^\*\*\[[A-Z+]+\]\s*(.+?)\*\*/m);
    if (titleMatch?.[1] && row.path && typeof row.line === "number") {
      keys.add(`${row.path}:${row.line}:${titleMatch[1].trim()}`);
    }
  }
  return keys;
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
  confidence?: number | null;
  rawAssistantText: string;
}): Promise<{ reviewId?: string; commentUrl?: string }> {
  const tokenInfo = await resolveGithubBotToken({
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
    // For custom "@entry-agents <anything>" mentions on PRs or Issues, post a clean issue comment reply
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

    // Findings anchored to file+line get their full detail in an INLINE review
    // comment, not the review body. The body stays a high-level summary plus a
    // compact index (title + location) — no repeated description/suggestion.
    // Unanchored findings (no file/line) keep their detail in the body.
    const anchoredIdx = new Set<number>();
    for (const [idx, f] of params.findings.entries()) {
      if (Boolean(f.file) && typeof f.line === "number") anchoredIdx.add(idx);
    }

    const botLogin = `${(
      process.env.NEXT_PUBLIC_GITHUB_APP_SLUG || "entry-agents"
    )
      .trim()
      .toLowerCase()}[bot]`;
    const existingBotKeys = await fetchExistingBotInlineKeys({
      token: tokenInfo.token,
      repoOwner: params.repoOwner,
      repoName: params.repoName,
      prNumber: params.prNumber,
      botLogin,
    });

    const inlineComments = params.findings
      .map((f, idx) => ({ f, idx }))
      .filter(({ f }) => Boolean(f.file) && typeof f.line === "number")
      .filter(({ f }) => !existingBotKeys.has(`${f.file}:${f.line}:${f.title}`))
      .map(({ f, idx }) => ({
        path: f.file as string,
        line: f.line as number,
        side: "RIGHT" as const,
        body: [
          `**[${f.severity.toUpperCase()}] ${f.title}**`,
          "",
          ...(f.description ? [f.description] : []),
          ...(f.suggestion ? ["", `*Suggestion:* ${f.suggestion}`] : []),
          "",
          `[Fix this in Entry →](${`${fixUrl}&findingIndex=${idx}`})`,
        ].join("\n"),
      }));

    const lines: string[] = [
      `### Entry Automated Review — **${verdictBadge}**${typeof params.confidence === "number" ? ` · Confidence ${params.confidence}/5` : ""}`,
      "",
      params.summary || "Review completed.",
    ];

    if (params.findings.length > 0) {
      lines.push("", "#### Findings");
      params.findings.forEach((f, idx) => {
        const loc = f.file ? ` \`${f.file}${f.line ? `:${f.line}` : ""}\`` : "";
        const severity = `**[${f.severity.toUpperCase()}]**`;
        if (anchoredIdx.has(idx)) {
          lines.push(`${idx + 1}. ${severity} ${f.title}${loc}`);
        } else {
          lines.push(
            `${idx + 1}. ${severity} **${f.title}**${loc} — [Fix this in Entry →](${`${fixUrl}&findingIndex=${idx}`})`,
          );
          if (f.description) lines.push(`   ${f.description}`);
          if (f.suggestion) lines.push(`   *Suggestion:* ${f.suggestion}`);
        }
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

    const postReview = (comments: typeof inlineComments) =>
      fetch(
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
            ...(comments.length > 0 ? { comments } : {}),
          }),
          signal: AbortSignal.timeout(15_000),
        },
      );

    // Attempt PR review API first; fallback to issue comment (e.g. cannot APPROVE own PR)
    let reviewRes = await postReview(inlineComments);
    if (!reviewRes.ok && inlineComments.length > 0) {
      // A finding line may fall outside the diff — retry summary-only.
      reviewRes = await postReview([]);
    }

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
    // tokenInfo always holds a GitHub App installation token (bot-only
    // policy in resolveGithubBotToken) — always revoke after use.
    await revokeInstallationToken(tokenInfo.token).catch(() => {});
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

  // 2. Finalize PR Review / @entry-agents Bot Run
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
        confidence: extracted.confidence,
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

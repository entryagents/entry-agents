import type { PrReviewFinding } from "@/lib/db/schema";

export interface LinkedPrReview {
  runId: string;
  chatId: string;
  status: string;
  headSha: string;
  createdAt: string;
}

export interface ReviewHistoryRun {
  id: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  prTitle: string | null;
  prUrl: string | null;
  headSha: string;
  headBranch: string | null;
  baseBranch: string | null;
  triggerType: string;
  status: string;
  chatId: string | null;
  sessionId: string | null;
  chatTitle: string | null;
  chatStatus: string | null;
  sessionStatus: string | null;
  summary: string | null;
  findings: PrReviewFinding[] | null;
  errorMessage: string | null;
  fixTriggeredAt: string | null;
  verdict: "approve" | "comment" | "request_changes" | null;
  githubCommentUrl: string | null;
  githubReviewId: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  costUsd: string | number;
  durationMs: number | null;
}

export interface ReviewHistoryPage {
  runs: ReviewHistoryRun[];
  nextCursor: string | null;
}

export interface ReviewHistoryCursor {
  createdAt: string;
  id: string;
}

export function encodeReviewHistoryCursor(row: ReviewHistoryCursor): string {
  return encodeURIComponent(
    JSON.stringify({ createdAt: row.createdAt, id: row.id }),
  );
}

export function decodeReviewHistoryCursor(
  value: string | null,
): ReviewHistoryCursor | null {
  if (!value || value.length > 500) return null;
  try {
    const cursor = JSON.parse(
      decodeURIComponent(value),
    ) as Partial<ReviewHistoryCursor>;
    if (
      typeof cursor.id !== "string" ||
      cursor.id.length < 1 ||
      cursor.id.length > 160 ||
      typeof cursor.createdAt !== "string" ||
      Number.isNaN(Date.parse(cursor.createdAt))
    )
      return null;
    return {
      id: cursor.id,
      createdAt: new Date(cursor.createdAt).toISOString(),
    };
  } catch {
    return null;
  }
}

export function parseReviewPrNumber(
  raw: string | null | undefined,
): number | null {
  if (!raw || !/^[1-9]\d{0,8}$/.test(raw)) return null;
  const number = Number(raw);
  return Number.isSafeInteger(number) ? number : null;
}

export function buildReviewHistoryHref(
  owner: string,
  repo: string,
  prNumber?: number | null,
): string {
  const query = new URLSearchParams({ tab: "reviews" });
  if (prNumber) query.set("pr", String(prNumber));
  return `/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}?${query.toString()}`;
}

export function buildReviewChatHref(chatId: string): string {
  return `/chats/${encodeURIComponent(chatId)}`;
}

/** Existing history remains visible when GitHub's live list is unavailable.
 * A verified stale or closed PR cannot prepare a fix; an unknown remote state
 * can open the read-only verification dialog, which fails closed server-side. */
export function reviewRevisionState(
  run: { headSha: string },
  currentPr?: { headSha: string; state: string } | null,
): "current" | "stale" | "closed" | "unknown" {
  if (!currentPr) return "unknown";
  if (currentPr.state !== "open" && currentPr.state !== "draft")
    return "closed";
  if (currentPr.headSha !== run.headSha) return "stale";
  return "current";
}

/** Stable merge for loading older history while current runs are refreshed. */
export function mergeReviewHistory(
  existing: ReviewHistoryRun[],
  incoming: ReviewHistoryRun[],
): ReviewHistoryRun[] {
  const byId = new Map(existing.map((run) => [run.id, run]));
  for (const run of incoming) byId.set(run.id, run);
  return [...byId.values()].sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
  );
}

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

function validateReviewContinuationPage(
  page: ReviewHistoryPage,
  boundary: ReviewHistoryCursor | null,
  seen: Set<string>,
): ReviewHistoryCursor | null {
  // The server emits Date.toISOString() and exactly encodeReviewHistoryCursor
  // for the last visible row. Validate even the final fetched page: a malformed
  // unique cursor must not become the next continuation after we reach target.
  // PostgreSQL orders tied IDs in its database collation. Do not invent a
  // browser collation for equal milliseconds: verify timestamp monotonicity,
  // unique IDs, and the exact server cursor at each boundary instead.
  let previous = boundary;
  for (const run of page.runs) {
    const decoded = decodeReviewHistoryCursor(encodeReviewHistoryCursor(run));
    if (
      !decoded ||
      decoded.createdAt !== run.createdAt ||
      seen.has(run.id) ||
      (previous && run.createdAt > previous.createdAt)
    ) {
      throw new Error("Review history cursor did not advance.");
    }
    seen.add(run.id);
    previous = decoded;
  }
  if (page.nextCursor === null) return null;
  const decoded = decodeReviewHistoryCursor(page.nextCursor);
  const last = page.runs.at(-1);
  if (
    !decoded ||
    !last ||
    page.nextCursor !== encodeReviewHistoryCursor(last)
  ) {
    throw new Error("Review history cursor did not advance.");
  }
  return decoded;
}

/** Verify a manual Load older request starts from a row in the coherent window. */
export function requireReviewContinuationBoundary(
  cursor: string,
  loaded: readonly ReviewHistoryRun[],
  initialHead?: ReviewHistoryPage,
): ReviewHistoryCursor {
  if (initialHead) validateReviewContinuationPage(initialHead, null, new Set());
  const boundary = decodeReviewHistoryCursor(cursor);
  if (
    !boundary ||
    cursor !== encodeReviewHistoryCursor(boundary) ||
    !loaded.some(
      (run) => run.id === boundary.id && run.createdAt === boundary.createdAt,
    )
  ) {
    throw new Error("Review history cursor did not advance.");
  }
  return boundary;
}

export function validateLoadedReviewContinuation(
  page: ReviewHistoryPage,
  boundary: ReviewHistoryCursor,
  loaded: readonly ReviewHistoryRun[],
): void {
  validateReviewContinuationPage(
    page,
    boundary,
    new Set(loaded.map((run) => run.id)),
  );
}

/** Revalidate the loaded tail from the new authoritative head cursor. Never
 * carry an unverified old seam row into a new page window: it may have been
 * deleted rather than displaced. One extra page covers ordinary head growth;
 * larger growth still leaves a contiguous window with a usable next cursor.
 */
export async function refreshReviewHistoryTail(
  head: ReviewHistoryPage,
  oldTail: ReviewHistoryPage,
  fetchPage: (cursor: string) => Promise<ReviewHistoryPage>,
): Promise<ReviewHistoryPage> {
  const oldestLoaded = oldTail.runs.at(-1);
  const targetCursor = decodeReviewHistoryCursor(oldTail.nextCursor);
  const target = targetCursor ?? oldestLoaded;
  const targetId = targetCursor?.id;
  const seen = new Set<string>();
  let boundary = validateReviewContinuationPage(head, null, seen);
  let cursor = head.nextCursor;
  const runs: ReviewHistoryRun[] = [];
  if (
    !target ||
    !cursor ||
    (targetId && seen.has(targetId)) ||
    (boundary && target.createdAt > boundary.createdAt)
  ) {
    return { runs, nextCursor: cursor };
  }
  const pageLimit = Math.ceil(oldTail.runs.length / 30) + 1;
  const consumed = new Set<string>();
  for (let pageNumber = 0; cursor && pageNumber < pageLimit; pageNumber++) {
    if (consumed.has(cursor))
      throw new Error("Review history cursor did not advance.");
    consumed.add(cursor);
    const page = await fetchPage(cursor);
    boundary = validateReviewContinuationPage(page, boundary, seen);
    // Keep the server order, including its collation for equal timestamps.
    runs.push(...page.runs);
    cursor = page.nextCursor;
    const last = page.runs.at(-1);
    if (
      target &&
      last &&
      (last.createdAt < target.createdAt || (targetId && seen.has(targetId)))
    )
      break;
  }
  // A server page can extend past the user-loaded oldest boundary. Keep only
  // the requested range, even if that exact oldest record was deleted. The
  // next explicit Load older starts at the last retained row, not at the
  // unrequested end of the fetched page. Otherwise each discovered review
  // would expand the visible tail by up to an entire additional page.
  const exactIndex = targetId
    ? runs.findIndex((run) => run.id === targetId)
    : -1;
  const retained =
    exactIndex >= 0
      ? runs.slice(0, exactIndex + 1)
      : runs.filter((run) => run.createdAt >= target.createdAt);
  const hasRemainder = retained.length < runs.length || cursor !== null;
  const oldest = retained.at(-1);
  return {
    runs: retained,
    nextCursor: hasRemainder
      ? oldest
        ? encodeReviewHistoryCursor(oldest)
        : head.nextCursor
      : null,
  };
}

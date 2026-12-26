import { requireAuthenticatedUser } from "@/app/api/chat/_lib/chat-context";
import { listPrReviewHistoryForRepo } from "@/lib/db/automations";
import {
  decodeReviewHistoryCursor,
  parseReviewPrNumber,
} from "@/lib/github/review-history";

export const dynamic = "force-dynamic";
const repoSlugPattern = /^[a-zA-Z0-9_.-]{1,100}$/;

export async function GET(req: Request) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;

  const url = new URL(req.url);
  const owner = url.searchParams.get("owner")?.trim();
  const repo = url.searchParams.get("repo")?.trim();
  if (
    !owner ||
    !repo ||
    !repoSlugPattern.test(owner) ||
    !repoSlugPattern.test(repo)
  ) {
    return Response.json(
      { error: "Valid owner and repo are required" },
      { status: 400 },
    );
  }

  const rawPr = url.searchParams.get("pr");
  const prNumber = parseReviewPrNumber(rawPr);
  const rawCursor = url.searchParams.get("cursor");
  const cursor = decodeReviewHistoryCursor(rawCursor);
  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit === null ? 30 : Number(rawLimit);
  if (
    (rawPr !== null && prNumber === null) ||
    (rawCursor !== null && !cursor) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 50
  ) {
    return Response.json(
      { error: "Invalid review history filter or page" },
      { status: 400 },
    );
  }
  const history = await listPrReviewHistoryForRepo({
    userId: auth.userId,
    repoOwner: owner,
    repoName: repo,
    prNumber,
    cursor,
    limit,
  });
  return Response.json(history, {
    headers: { "Cache-Control": "private, no-store" },
  });
}

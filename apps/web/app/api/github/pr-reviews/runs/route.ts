import { requireAuthenticatedUser } from "@/app/api/chat/_lib/chat-context";
import { listPrReviewRunsForRepo } from "@/lib/db/automations";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;

  const url = new URL(req.url);
  const owner = url.searchParams.get("owner")?.trim();
  const repo = url.searchParams.get("repo")?.trim();
  if (!owner || !repo) {
    return Response.json(
      { error: "owner and repo are required" },
      { status: 400 },
    );
  }

  const runs = await listPrReviewRunsForRepo({
    userId: auth.userId,
    repoOwner: owner,
    repoName: repo,
    limit: 40,
  });

  return Response.json({ runs });
}

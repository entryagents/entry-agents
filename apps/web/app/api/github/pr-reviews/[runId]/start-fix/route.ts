import { requireAuthenticatedUser } from "@/app/api/chat/_lib/chat-context";
import {
  parseReviewFixQuery,
  confirmedReviewFixSchema,
} from "@/lib/review/fix-draft";
import { verifyReviewFixDraft } from "@/lib/review/verify-fix-draft";
import { z } from "zod";

export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ runId: string }> };

export async function GET(req: Request, context: RouteContext) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;
  const { runId } = await context.params;
  const selection = parseReviewFixQuery(new URL(req.url).searchParams, runId);
  if (!selection)
    return Response.json(
      { error: "Invalid review fix selection." },
      { status: 400 },
    );
  const result = await verifyReviewFixDraft(auth.userId, selection);
  return result.ok
    ? Response.json(
        { draft: result.draft, userId: auth.userId },
        { headers: { "Cache-Control": "private, no-store" } },
      )
    : Response.json({ error: result.error }, { status: result.status });
}

// Old clients auto-POSTed when landing on a link. Require explicit scoped
// confirmation and return a draft only. Neither method starts a workflow
// or changes the original review session's permissions.
export async function POST(req: Request, context: RouteContext) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;
  const { runId } = await context.params;
  const parsed = confirmedReviewFixSchema
    .extend({ confirm: z.literal(true) })
    .strict()
    .safeParse(await req.json().catch(() => null));
  if (!parsed.success || parsed.data.runId !== runId) {
    return Response.json(
      {
        error:
          "Explicit confirmation of the review, chat and revision is required.",
      },
      { status: 400 },
    );
  }
  const { confirm: _confirm, ...selection } = parsed.data;
  const result = await verifyReviewFixDraft(auth.userId, selection);
  return result.ok
    ? Response.json(
        { draft: result.draft, userId: auth.userId },
        { headers: { "Cache-Control": "private, no-store" } },
      )
    : Response.json({ error: result.error }, { status: result.status });
}

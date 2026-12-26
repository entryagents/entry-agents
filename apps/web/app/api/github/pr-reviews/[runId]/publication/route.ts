import { requireAuthenticatedUser } from "@/app/api/chat/_lib/chat-context";
import { getPrReviewRunById } from "@/lib/db/automations";
import { reviewPublicationFromRun } from "@/lib/chat/managed-chat-presentation";

export const dynamic = "force-dynamic";

export async function GET(
  req: Request,
  context: { params: Promise<{ runId: string }> },
) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;
  const { runId } = await context.params;
  const query = new URL(req.url).searchParams;
  const chatId = query.get("chatId");
  const sessionId = query.get("sessionId");
  const run = await getPrReviewRunById(runId);
  if (
    !run ||
    run.userId !== auth.userId ||
    !chatId ||
    !sessionId ||
    run.chatId !== chatId ||
    run.sessionId !== sessionId
  )
    return Response.json(
      { error: "Review publication not found" },
      { status: 404 },
    );
  return Response.json(reviewPublicationFromRun(run), {
    headers: { "Cache-Control": "private, no-store" },
  });
}

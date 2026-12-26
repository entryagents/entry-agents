import { requireAuthenticatedUser } from "@/app/api/chat/_lib/chat-context";
import { stopChatBackedAutomationOrReview } from "@/lib/automations/runner";
import {
  finalizePrReviewRunRecord,
  getPrReviewRunById,
} from "@/lib/db/automations";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ runId: string }> };

export async function POST(_req: Request, context: RouteContext) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;

  const { runId } = await context.params;
  const run = await getPrReviewRunById(runId);
  if (!run || run.userId !== auth.userId) {
    return Response.json({ error: "PR review run not found" }, { status: 404 });
  }

  if (run.chatId) {
    await stopChatBackedAutomationOrReview({
      userId: auth.userId,
      chatId: run.chatId,
    });
  } else {
    await finalizePrReviewRunRecord({
      runId: run.id,
      onlyIfActive: true,
      status: "cancelled",
    });
  }

  return Response.json({ stopped: true });
}

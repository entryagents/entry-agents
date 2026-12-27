import { requireAuthenticatedUser } from "@/app/api/chat/_lib/chat-context";
import { stopChatBackedAutomationOrReview } from "@/lib/automations/runner";
import {
  finalizeAutomationRunRecord,
  getAutomationRunById,
} from "@/lib/db/automations";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ automationId: string; runId: string }>;
};

export async function POST(_req: Request, context: RouteContext) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;

  const { automationId, runId } = await context.params;
  const run = await getAutomationRunById(runId);
  if (!run || run.automationId !== automationId || run.userId !== auth.userId) {
    return Response.json({ error: "Run not found" }, { status: 404 });
  }

  if (run.chatId) {
    const result = await stopChatBackedAutomationOrReview({
      userId: auth.userId,
      chatId: run.chatId,
    });
    if (!result.stopped)
      return Response.json(
        { stopped: false, error: result.reason },
        { status: 409 },
      );
  } else {
    await finalizeAutomationRunRecord({
      runId: run.id,
      automationId: run.automationId,
      status: "cancelled",
    });
  }

  return Response.json({ stopped: true });
}

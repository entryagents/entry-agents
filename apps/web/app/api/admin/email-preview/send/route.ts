import { z } from "zod";
import { isUserAdmin } from "@/lib/db/users";
import { sendTransactionalEmail } from "@/lib/email/client";
import {
  renderBackgroundTaskCompletedEmail,
  renderChatFailedEmail,
  renderCreditsDepletedEmail,
  renderCreditTopupReceiptEmail,
  renderLowCreditBalanceEmail,
  renderNewLocationLoginEmail,
  renderPullRequestOpenedEmail,
  renderSubscriptionCancelledEmail,
  renderSubscriptionConfirmedEmail,
  renderWelcomeEmail,
} from "@/lib/email/templates";
import { getServerSession } from "@/lib/session/get-server-session";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  to: z.string().email().optional(),
  template: z.enum([
    "welcome",
    "chat-failed",
    "background-task-completed",
    "low-credit-balance",
    "credits-depleted",
    "new-location-login",
    "pull-request-opened",
    "subscription-confirmed",
    "subscription-cancelled",
    "credit-topup-receipt",
  ]),
});

export async function POST(req: Request) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const admin = await isUserAdmin(session.user.id);
  if (!admin) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: "Invalid request" }, { status: 400 });
  }

  const targetEmail = parsed.data.to ?? session.user.email;
  if (!targetEmail) {
    return Response.json(
      { error: "No recipient email available" },
      { status: 400 },
    );
  }

  const name = session.user.name ?? "Builder";
  const tpl = parsed.data.template;

  const rendered = (() => {
    switch (tpl) {
      case "welcome":
        return renderWelcomeEmail({ name });
      case "chat-failed":
        return renderChatFailedEmail({
          name,
          chatId: "preview-chat-id",
          chatTitle: "Refactor authentication middleware and add tests",
          errorSummary:
            "Sandbox command exited with code 137 (OOMKilled) while running pnpm build.",
          stepsCompleted: 14,
          durationLabel: "6m 42s",
        });
      case "background-task-completed":
        return renderBackgroundTaskCompletedEmail({
          name,
          chatId: "preview-chat-id",
          chatTitle: "Implement real-time billing ledger CSV export",
          durationLabel: "8m 15s",
          stepsCount: 22,
          costUsd: "$0.1420",
        });
      case "low-credit-balance":
        return renderLowCreditBalanceEmail({
          name,
          remainingUsd: "$1.84",
          planName: "Builder",
        });
      case "credits-depleted":
        return renderCreditsDepletedEmail({
          name,
          planName: "Plus",
        });
      case "new-location-login":
        return renderNewLocationLoginEmail({
          name,
          location: "Lagos, NG",
          ipAddress: "102.89.44.12",
          deviceLabel: "Chrome on macOS",
          loginTime: new Date().toUTCString(),
        });
      case "pull-request-opened":
        return renderPullRequestOpenedEmail({
          name,
          repoFullName: "entryagents/entry-agents",
          prTitle: "fix(agent): cap read image budget and strip DB base64",
          prNumber: 425,
          prUrl: "https://github.com/entryagents/entry-agents/pull/425",
          branchName: "feat/agent-cap-images",
        });
      case "subscription-confirmed":
        return renderSubscriptionConfirmedEmail({
          name,
          planName: "Builder",
          creditGrantUsd: "$100.00",
        });
      case "subscription-cancelled":
        return renderSubscriptionCancelledEmail({
          name,
        });
      case "credit-topup-receipt":
        return renderCreditTopupReceiptEmail({
          name,
          amountUsd: "$25.00",
        });
    }
  })();

  const result = await sendTransactionalEmail({
    to: targetEmail,
    userId: session.user.id,
    template: `preview:${tpl}`,
    idempotencyKey: `preview:${tpl}:${Date.now()}`,
    ...rendered,
  });

  return Response.json({ ok: result.status === "sent", result });
}

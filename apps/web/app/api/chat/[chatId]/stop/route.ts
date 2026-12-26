import { getRun } from "workflow/api";
import {
  requireAuthenticatedUser,
  requireOwnedChatById,
} from "@/app/api/chat/_lib/chat-context";
import type { WebAgentUIMessage } from "@/app/types";
import {
  compareAndSetChatActiveStreamId,
  getSessionById,
  setChatRunStatus,
  updateChatAssistantActivity,
  upsertChatMessageScoped,
} from "@/lib/db/sessions";
import { canOperateOnSandbox } from "@/lib/sandbox/utils";
import { sanitizeMessageForDatabase } from "@/lib/chat/sanitize-db-message";
import { markLinkedRunCancelledForChat } from "@/lib/automations/runner";
import { isDefinitelyGoneRunError } from "@/lib/workflow-run-recovery";

type RouteContext = {
  params: Promise<{ chatId: string }>;
};

export async function POST(request: Request, context: RouteContext) {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) {
    return authResult.response;
  }

  const { chatId } = await context.params;

  const chatContext = await requireOwnedChatById({
    userId: authResult.userId,
    chatId,
  });
  if (!chatContext.ok) {
    return chatContext.response;
  }

  const { chat } = chatContext;
  const body: unknown = await request.json().catch(() => null);
  if (body && typeof body === "object" && "expectedWorkflowRunId" in body) {
    const expected = (body as { expectedWorkflowRunId?: unknown })
      .expectedWorkflowRunId;
    if (expected !== null && typeof expected !== "string") {
      return Response.json(
        { error: "Invalid expected workflow run" },
        { status: 400 },
      );
    }
    if (expected !== (chat.activeStreamId ?? null)) {
      return Response.json(
        { error: "Chat run changed; refresh before stopping" },
        { status: 409 },
      );
    }
  }

  if (!chat.activeStreamId) {
    // A passive or delayed stop must never turn an already completed/idle
    // transcript into cancelled. Only queued/running startup is cancellable.
    if (
      chat.status &&
      !["queued", "running", "sleeping", "resuming"].includes(chat.status)
    ) {
      return Response.json({ success: true });
    }
    // Guarded on an empty slot: if a newer run claims the stream pointer
    // between the chat read above and this write, it keeps its status.
    const cancelled = await setChatRunStatus(chatId, "cancelled", {
      onlyIfActiveStreamId: null,
      onlyIfActiveStatus: true,
    }).catch(() => false);
    if (!cancelled)
      return Response.json(
        { error: "Chat run changed; refresh before stopping" },
        { status: 409 },
      );
    await markLinkedRunCancelledForChat(chatId, authResult.userId).catch(
      () => {},
    );
    return Response.json({ success: true });
  }

  const activeStreamId = chat.activeStreamId;

  // Persist the latest client-side assistant message snapshot before
  // cancelling so mid-step output is not lost on abrupt stop.
  try {
    if (isStopRequestWithMessage(body)) {
      await persistAssistantSnapshot(
        chatId,
        activeStreamId,
        body.assistantMessage,
      );
    }
  } catch {
    // Best-effort — don't block cancellation if persistence fails.
  }

  // 1. Durably mark the chat as cancelled in the database FIRST.
  // This serves as an immediate cooperative stop signal picked up
  // by startStopMonitor and step loops within ~1000ms. Guarded on the run
  // that owned the stream pointer when the chat row was read: if a newer
  // run has taken over the slot since, this must not cancel it.
  const cancelled = await setChatRunStatus(chatId, "cancelled", {
    onlyIfActiveStreamId: activeStreamId,
  }).catch((err) => {
    console.error(
      `[workflow] Failed to setChatRunStatus to cancelled for chat ${chatId}:`,
      err,
    );
    return null;
  });
  if (cancelled === null)
    return Response.json(
      { error: "Failed to mark chat cancelled" },
      { status: 500 },
    );
  if (!cancelled)
    return Response.json(
      { error: "Chat run changed; refresh before stopping" },
      { status: 409 },
    );

  await markLinkedRunCancelledForChat(chatId, authResult.userId).catch(
    () => {},
  );

  // 2. If a sandbox bash command is currently running for this session,
  // terminate the remote process immediately so it doesn't outlive the stop.
  try {
    const session = await getSessionById(chat.sessionId);
    const activeCommand = session?.activeSandboxCommand;
    if (
      session &&
      activeCommand?.cmdId &&
      activeCommand.workflowRunId === activeStreamId &&
      canOperateOnSandbox(session.sandboxState)
    ) {
      const { connectSandbox } = await import("@entry-agents/sandbox");
      const sandbox = await connectSandbox(session.sandboxState);
      if (sandbox.killCommand) {
        await sandbox.killCommand(activeCommand.cmdId).catch(() => {});
      }
    }
  } catch (error) {
    console.warn(
      `[workflow] Failed to kill active sandbox command on stop for chat ${chatId}:`,
      error,
    );
  }

  // 3. Cancel the workflow run first, and only CAS-clear activeStreamId once
  // cancellation succeeds or the run is definitively gone. Leaving activeStreamId
  // intact on transient errors preserves ownership for retry and reconciliation.
  let cancelError: unknown = null;
  try {
    const run = getRun(activeStreamId);
    await run.cancel({ cancelReason: "User stopped chat run" });
    await compareAndSetChatActiveStreamId(chatId, activeStreamId, null).catch(
      (err: unknown) => {
        console.error(
          `[workflow] Failed to clear activeStreamId for chat ${chatId}:`,
          err,
        );
      },
    );
  } catch (error) {
    if (isDefinitelyGoneRunError(error)) {
      await compareAndSetChatActiveStreamId(chatId, activeStreamId, null).catch(
        (err: unknown) => {
          console.error(
            `[workflow] Failed to clear activeStreamId for gone run on chat ${chatId}:`,
            err,
          );
        },
      );
    } else {
      cancelError = error;
      console.warn(
        `[workflow] run.cancel() failed for chat ${chatId} (DB already marked cancelled):`,
        error,
      );
    }
  } finally {
    // 4. Release user billing turn lease immediately
    try {
      const { releaseUserBillingTurn } =
        await import("@/lib/billing/credit-ledger");
      await releaseUserBillingTurn(authResult.userId, activeStreamId).catch(
        () => {},
      );
    } catch {
      // Non-fatal
    }
  }

  if (cancelError) {
    return Response.json(
      { error: "Failed to cancel workflow run" },
      { status: 500 },
    );
  }

  return Response.json({ success: true });
}

async function persistAssistantSnapshot(
  chatId: string,
  workflowRunId: string,
  message: WebAgentUIMessage,
): Promise<void> {
  const sanitized = sanitizeMessageForDatabase(message);
  const result = await upsertChatMessageScoped(
    {
      id: message.id,
      chatId,
      role: "assistant",
      parts: sanitized,
    },
    { workflowRunId, preserveCheckpointProgress: true },
  );
  if (result.status === "inserted" || result.status === "updated") {
    await updateChatAssistantActivity(chatId, new Date(), workflowRunId);
  }
}

function isStopRequestWithMessage(
  value: unknown,
): value is { assistantMessage: WebAgentUIMessage } {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  if (!("assistantMessage" in value) || !value.assistantMessage) {
    return false;
  }
  const msg = value.assistantMessage;
  return (
    typeof msg === "object" &&
    msg !== null &&
    "id" in msg &&
    typeof msg.id === "string" &&
    "role" in msg &&
    msg.role === "assistant" &&
    "parts" in msg &&
    Array.isArray(msg.parts)
  );
}

import { botDeniedResponse } from "@/lib/bot-protection/ingress-denial";
import {
  createUIMessageStreamResponse,
  generateId,
  type InferUIMessageChunk,
} from "ai";
import { getUserManagedFeatureAccess } from "@/lib/billing/managed-feature-access-server";
import {
  managedFeatureForSessionKind,
  managedFeatureDeniedResponse,
} from "@/lib/billing/managed-feature-access";
import { checkBotProtection } from "@/lib/botid";
import { startChatIngress } from "@/lib/release-admission/start";
import type { WebAgentUIMessage } from "@/app/types";
import {
  claimChatActiveStreamIdWithStatus,
  compareAndSetChatActiveStreamId,
  acknowledgeDirectUserIngress,
  getChatById,
  getChatMessageByIdForChat,
  isFirstChatMessage,
  setChatRunStatus,
  touchChat,
  updateChat,
} from "@/lib/db/sessions";
import { createCancelableReadableStream } from "@/lib/chat/create-cancelable-readable-stream";
import { withSseHeartbeat } from "@/lib/chat/sse-heartbeat";
import {
  isDefinitelyGoneRunError,
  verifyRunState,
} from "@/lib/workflow-run-recovery";
import { resolveFollowUpConstraints } from "@/lib/chat/follow-up-constraints";
import { prepareUserIngressBody } from "@/lib/chat/user-ingress-body";
import { stripBrowserSyntheticTerminalReceipt } from "@/lib/chat/synthetic-terminal-text";
import {
  requireAuthenticatedUser,
  requireOwnedSessionChat,
} from "./_lib/chat-context";
import { parseChatRequestBody, requireChatIdentifiers } from "./_lib/request";
import { runAgentWorkflow } from "@/app/workflows/chat";
import { persistAssistantMessagesWithToolResults } from "./_lib/persist-tool-results";

type WebAgentUIMessageChunk = InferUIMessageChunk<WebAgentUIMessage>;

export const maxDuration = 300;

export async function POST(req: Request) {
  // 1. Run independent ingress checks in parallel (auth, bot check, JSON parse)
  //    and reuse the session already loaded by requireAuthenticatedUser instead
  //    of calling getServerSession() a second time serially.
  // Authenticate first: unauthenticated requests must not burn CPU on full
  // body parsing or bot verification. Only authenticated requests run the bot
  // check and body parse in parallel.
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) {
    return authResult.response;
  }
  const userId = authResult.userId;
  const [botVerification, parsedBody, session] = await Promise.all([
    checkBotProtection("chat"),
    parseChatRequestBody(req),
    Promise.resolve(authResult.session),
  ]);

  const ingressDenial = botDeniedResponse(botVerification);
  if (ingressDenial) return ingressDenial;

  if (!parsedBody.ok) {
    return parsedBody.response;
  }

  const messages = parsedBody.body.messages.map(
    stripBrowserSyntheticTerminalReceipt,
  );

  // 2. Require sessionId and chatId to ensure sandbox ownership verification
  const chatIdentifiers = requireChatIdentifiers(parsedBody.body);
  if (!chatIdentifiers.ok) {
    return chatIdentifiers.response;
  }
  const { sessionId, chatId } = chatIdentifiers;

  // 3. Verify session + chat ownership
  const chatContext = await requireOwnedSessionChat({
    userId,
    sessionId,
    chatId,
    forbiddenMessage: "Unauthorized",
  });
  if (!chatContext.ok) {
    return chatContext.response;
  }

  const { sessionRecord, chat } = chatContext;

  if (sessionRecord.status === "archived") {
    return Response.json({ error: "Session is archived" }, { status: 400 });
  }

  // Guard: if a workflow is already running for this chat, reconnect to it
  // instead of starting a duplicate. This prevents auto-submit from spawning
  // parallel workflows when the client sees completed tool calls mid-loop.
  if (chat.activeStreamId) {
    const existingStreamResolution = await reconcileExistingActiveStream(
      chatId,
      chat.activeStreamId,
      chat.status,
    );

    if (existingStreamResolution.action === "resume") {
      return withSseHeartbeat(
        createUIMessageStreamResponse({
          stream: existingStreamResolution.stream,
          headers: { "x-workflow-run-id": existingStreamResolution.runId },
        }),
      );
    }

    if (existingStreamResolution.action === "conflict") {
      return Response.json(
        { error: "Another workflow is already running for this chat" },
        { status: 409 },
      );
    }
  }

  // Idempotency for a lost response: if this exact user turn already ran to
  // completion, a retry (the POST response was lost, or the user
  // double-submitted) must not start a second workflow for it -- the
  // response is already persisted. Gated on the chat's terminal run status
  // so a turn that died mid-stream stays regenerable.
  if (await isAlreadyCompletedTurn(chat, messages, chatId)) {
    return Response.json(
      {
        error:
          "This turn already completed. Reload the chat to see its response.",
      },
      { status: 409 },
    );
  }

  const feature = managedFeatureForSessionKind(sessionRecord.kind);
  if (feature) {
    const access = await getUserManagedFeatureAccess(userId, feature);
    if (!access.allowed) return managedFeatureDeniedResponse(access);
  }

  // Enforce maximum 5 attachments per message
  const lastUserMessage = [...messages]
    .toReversed()
    .find((m) => m.role === "user");
  if (lastUserMessage) {
    const attachmentParts =
      lastUserMessage.parts?.filter(
        (p) => p.type === "file" || p.type === "data-snippet",
      ) ?? [];
    if (attachmentParts.length > 5) {
      return Response.json(
        { error: "Maximum 5 attachments allowed per message" },
        { status: 400 },
      );
    }
  }

  const followUpConstraints = await resolveFollowUpConstraints(
    sessionRecord,
    chatId,
  );

  // For a direct user turn the authoritative body and queued status commit
  // atomically. Conflicts and uncertain writes must not start inference or
  // fall through to legacy persistence. Assistant/tool-result continuations
  // retain their existing status and fallback path.
  const userAcknowledgement = await persistLatestUserMessage(
    { chatId, sessionId, userId },
    messages,
  );
  if (userAcknowledgement === "conflict") {
    return Response.json(
      {
        error:
          "This message could not be matched to the saved turn. Reload the chat and try again.",
      },
      { status: 409 },
    );
  }
  if (userAcknowledgement === "unverified") {
    return Response.json(
      { error: "The saved message could not be confirmed. Please retry." },
      { status: 503 },
    );
  }
  if (userAcknowledgement === "not-user") {
    await setChatRunStatus(chatId, "queued", {
      onlyIfActiveStreamId: null,
    }).catch(() => {});
  }
  const userPersisted = userAcknowledgement !== "incomplete-side-effects";
  const assistantPersisted = userPersisted
    ? await persistAssistantMessagesWithToolResults(chatId, messages)
    : false;
  const inputMessagesPersisted = Boolean(userPersisted && assistantPersisted);

  const rawRoleModels = parsedBody.body.teamRoleModels;
  const sanitizedTeamRoleModels: Record<string, string> | undefined =
    rawRoleModels && typeof rawRoleModels === "object"
      ? (() => {
          const allowedRoles = new Set([
            "architect",
            "explorer",
            "executor",
            "design",
            "reviewer",
          ]);
          const out: Record<string, string> = {};
          for (const [role, modelId] of Object.entries(rawRoleModels)) {
            if (
              allowedRoles.has(role) &&
              typeof modelId === "string" &&
              modelId.trim().length > 0
            ) {
              out[role] = modelId.trim();
            }
          }
          return Object.keys(out).length > 0 ? out : undefined;
        })()
      : undefined;

  // Start the durable workflow
  let run: Awaited<ReturnType<typeof startChatIngress>>;
  try {
    run = await startChatIngress(
      runAgentWorkflow,
      [
        {
          messages,
          chatId,
          sessionId,
          userId,
          requestUrl: req.url,
          authSession: session ?? null,
          assistantId: generateId(),
          // Skip redundant workflow persistInputMessages step ONLY when both
          // ingress DB writes actually succeeded; on transient failure the
          // durable workflow step retries persistence automatically.
          inputMessagesPersisted,
          ...followUpConstraints,
          ...(sanitizedTeamRoleModels
            ? { teamRoleModels: sanitizedTeamRoleModels }
            : {}),
        },
      ],
      {
        attributes: {
          chatId,
          sessionId,
          userId,
          segmentOffset: "0",
        },
      },
    );
  } catch (error) {
    await setChatRunStatus(chatId, "failed", {
      onlyIfActiveStreamId: null,
    }).catch(() => {});
    throw error;
  }

  // Idempotently claim the activeStreamId slot and fetch the current status in
  // one atomic SQL round-trip (saves an extra getChatById hop).
  const claimResult = await claimChatActiveStreamIdWithStatus(
    chatId,
    run.runId,
  );
  const claimed = claimResult.claimed;
  const claimedChatStatus: string | null = claimResult.status;

  if (!claimed) {
    // Another request or workflow run owns the slot — cancel our duplicate.
    try {
      const { getRun } = await import("workflow/api");
      await getRun(run.runId)
        .cancel()
        .catch(() => {});
    } catch {
      // Best-effort cleanup.
    }
    return Response.json(
      { error: "Another workflow is already running for this chat" },
      { status: 409 },
    );
  }

  // If the user clicked Stop while start() was still in-flight (when
  // activeStreamId was still null), cancel and release the slot immediately.
  if (claimedChatStatus === "cancelled") {
    await cancelAndReleaseOwnedStream(chatId, run.runId);
    return Response.json({ error: "Chat run was stopped" }, { status: 409 });
  }

  const stream = createCancelableReadableStream(
    run.getReadable<WebAgentUIMessageChunk>(),
  );

  return withSseHeartbeat(
    createUIMessageStreamResponse({
      stream,
      headers: {
        "x-workflow-run-id": run.runId,
        ...(userPersisted &&
        messages.at(-1)?.role === "user" &&
        /^[a-zA-Z0-9._:-]{1,128}$/.test(messages.at(-1)!.id)
          ? { "x-entry-input-message-id": messages.at(-1)!.id }
          : {}),
      },
    }),
  );
}

/**
 * The cancelled DB status is only a cooperative stop signal, not proof
 * that the SDK run stopped. Match the explicit stop route: keep ownership
 * unless cancellation succeeds or the SDK proves the run is terminal/gone. Never
 * permit a successor when the guarded pointer update fails.
 */
async function cancelAndReleaseOwnedStream(
  chatId: string,
  runId: string,
): Promise<boolean> {
  try {
    const { getRun } = await import("workflow/api");
    await getRun(runId).cancel({ cancelReason: "User stopped chat run" });
  } catch (error) {
    // The cancellation event may have committed before a later SDK wake
    // or acknowledgement failed. A fresh terminal check can release it;
    // a still-running or indeterminate result must preserve ownership.
    if (
      !isDefinitelyGoneRunError(error) &&
      (await verifyRunState(runId)) !== "gone"
    ) {
      return false;
    }
  }
  return compareAndSetChatActiveStreamId(chatId, runId, null).catch(
    () => false,
  );
}

type ExistingActiveStreamResolution =
  | {
      action: "resume";
      runId: string;
      stream: ReadableStream<WebAgentUIMessageChunk>;
    }
  | {
      action: "ready";
    }
  | {
      action: "conflict";
    };

async function reconcileExistingActiveStream(
  chatId: string,
  activeStreamId: string,
  chatStatus?: string | null,
): Promise<ExistingActiveStreamResolution> {
  const { getRun } = await import("workflow/api");
  let currentStreamId: string | null = activeStreamId;
  let currentStatus: string | null | undefined = chatStatus;

  while (currentStreamId) {
    if (currentStatus === "cancelled") {
      return (await cancelAndReleaseOwnedStream(chatId, currentStreamId))
        ? { action: "ready" }
        : { action: "conflict" };
    }

    const outcome = await verifyRunState(currentStreamId);

    if (outcome === "alive") {
      return {
        action: "resume",
        runId: currentStreamId,
        stream: createCancelableReadableStream(
          getRun(currentStreamId).getReadable<WebAgentUIMessageChunk>(),
        ),
      };
    }

    if (outcome === "unknown") {
      // Age is not proof of death; background workflows can spend long
      // periods in provider calls, durable sleeps, or transient outages.
      console.warn(
        "Workflow state indeterminate; preserving stream ownership",
        currentStreamId,
      );
      return { action: "conflict" };
    }

    // Only a definitive terminal/not-found outcome can clear ownership.
    const cleared = await compareAndSetChatActiveStreamId(
      chatId,
      currentStreamId,
      null,
    );
    if (cleared) {
      return { action: "ready" };
    }

    const latestChat = await getChatById(chatId);
    currentStreamId = latestChat?.activeStreamId ?? null;
    currentStatus = latestChat?.status;
  }

  return { action: "ready" };
}

/**
 * True when the last user message in this request already has a persisted
 * assistant reply AND the chat's run reached a terminal "completed" state.
 *
 * The status gate matters: a run that crashed mid-stream leaves
 * `lastAssistantMessageAt` set too, and that turn must stay regenerable.
 */
async function isAlreadyCompletedTurn(
  chat: { status?: string | null; lastAssistantMessageAt?: Date | null },
  messages: WebAgentUIMessage[],
  chatId: string,
): Promise<boolean> {
  if (chat.status !== "completed") {
    return false;
  }

  const lastUserMessage = messages.at(-1);
  if (lastUserMessage?.role !== "user") {
    return false;
  }

  const userMessageRow = await getChatMessageByIdForChat(
    lastUserMessage.id,
    chatId,
  );
  if (!userMessageRow) {
    return false;
  }

  const lastAssistantAt = chat.lastAssistantMessageAt;
  return Boolean(lastAssistantAt && lastAssistantAt > userMessageRow.createdAt);
}

type UserIngressAcknowledgement =
  | "confirmed"
  | "not-user"
  | "conflict"
  | "unverified"
  | "incomplete-side-effects";

async function persistLatestUserMessage(
  scope: { chatId: string; sessionId: string; userId: string },
  messages: WebAgentUIMessage[],
): Promise<UserIngressAcknowledgement> {
  const latestMessage = messages[messages.length - 1];
  if (!latestMessage || latestMessage.role !== "user") return "not-user";

  let body: ReturnType<typeof prepareUserIngressBody>;
  try {
    body = prepareUserIngressBody(latestMessage);
  } catch {
    return "conflict";
  }
  let acknowledged: Awaited<ReturnType<typeof acknowledgeDirectUserIngress>>;
  try {
    acknowledged = await acknowledgeDirectUserIngress({ ...scope, body });
  } catch {
    console.error("Failed to confirm saved user message");
    return "unverified";
  }
  if (acknowledged === "conflict") return "conflict";
  if (acknowledged === "equivalent") return "confirmed";
  if (acknowledged !== "inserted") return "unverified";

  const { chatId } = scope;
  try {
    const [, shouldSetTitle] = await Promise.all([
      touchChat(chatId),
      isFirstChatMessage(chatId, body.id),
    ]);
    if (!shouldSetTitle) return "confirmed";

    const textContent = latestMessage.parts
      .filter(
        (part): part is { type: "text"; text: string } => part.type === "text",
      )
      .map((part) => part.text)
      .join(" ")
      .trim();
    if (textContent.length === 0) return "confirmed";

    const { sanitizePromptToTitle } = await import("@/lib/random-city");
    const title = sanitizePromptToTitle(textContent);
    await updateChat(chatId, { title });
    return "confirmed";
  } catch (error) {
    console.error("Failed to persist user message activity:", error);
    // Only side effects AFTER authoritative body acknowledgement can fall
    // back to durable persistence; a conflicting/unknown body never can.
    return "incomplete-side-effects";
  }
}

import { botDeniedResponse } from "@/lib/bot-protection/ingress-denial";
import { after } from "next/server";
import { checkSelfhostBotProtection } from "@/lib/botid";
import type { WebAgentUIMessage } from "@/app/types";
import { isIsolatedRunSession } from "@/lib/chat/follow-up-constraints";
import { sanitizeMessageForDatabase } from "@/lib/chat/sanitize-db-message";
import { sanitizePromptToTitle } from "@/lib/random-city";
import { reasoningEffortSchema } from "@/lib/model-reasoning";
import { nanoid } from "nanoid";
import {
  requireAuthenticatedUser,
  requireOwnedSession,
} from "@/app/api/sessions/_lib/session-context";
import {
  createChat,
  createChatWithInitialMessage,
  getChatById,
  getChatSummariesBySessionId,
} from "@/lib/db/sessions";
import { getUserPreferences } from "@/lib/db/user-preferences";
import {
  sanitizeSelectedModelIdForSession,
  sanitizeUserPreferencesForSession,
} from "@/lib/model-access";
import { getServerSession } from "@/lib/session/get-server-session";

type RouteContext = {
  params: Promise<{ sessionId: string }>;
};

export async function GET(req: Request, context: RouteContext) {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) {
    return authResult.response;
  }

  const session = await getServerSession();
  const { sessionId } = await context.params;

  const sessionContext = await requireOwnedSession({
    userId: authResult.userId,
    sessionId,
  });
  if (!sessionContext.ok) {
    return sessionContext.response;
  }

  const [chats, rawPreferences] = await Promise.all([
    getChatSummariesBySessionId(sessionId, authResult.userId),
    getUserPreferences(authResult.userId),
  ]);
  const preferences = sanitizeUserPreferencesForSession(
    rawPreferences,
    session,
    req.url,
  );
  const defaultModelId =
    preferences.defaultModelId ??
    (await (
      await import("@/lib/models-with-context")
    ).resolveLatestGatewayModelId());
  return Response.json({ chats, defaultModelId });
}

export async function POST(req: Request, context: RouteContext) {
  const [authResult, { sessionId }] = await Promise.all([
    requireAuthenticatedUser(),
    context.params,
  ]);
  if (!authResult.ok) {
    return authResult.response;
  }

  const [session, sessionContext, parsedBody, rawPreferences] =
    await Promise.all([
      getServerSession(),
      requireOwnedSession({
        userId: authResult.userId,
        sessionId,
      }),
      req.json().catch(() => null),
      getUserPreferences(authResult.userId),
    ]);
  if (!sessionContext.ok) {
    return sessionContext.response;
  }

  if (isIsolatedRunSession(sessionContext.sessionRecord)) {
    return Response.json(
      {
        error:
          "Start a separate chat rather than adding a child to an isolated run.",
      },
      { status: 409 },
    );
  }

  let requestedChatId: string | null = null;
  if (
    typeof parsedBody === "object" &&
    parsedBody !== null &&
    "id" in parsedBody &&
    parsedBody.id !== undefined
  ) {
    if (typeof parsedBody.id !== "string" || parsedBody.id.length === 0) {
      return Response.json({ error: "Invalid chat id" }, { status: 400 });
    }
    requestedChatId = parsedBody.id;
  }

  const body =
    parsedBody && typeof parsedBody === "object"
      ? (parsedBody as Record<string, unknown>)
      : {};
  let initialMessage: WebAgentUIMessage | null = null;
  if (body.initialMessage !== undefined) {
    const initial = body.initialMessage as Partial<WebAgentUIMessage> | null;
    if (
      !initial ||
      initial.role !== "user" ||
      typeof initial.id !== "string" ||
      !initial.id ||
      !Array.isArray(initial.parts) ||
      initial.parts.length === 0 ||
      initial.parts.some(
        (p) => !p || typeof p !== "object" || typeof p.type !== "string",
      ) ||
      initial.parts.filter(
        (p) => p.type === "file" || p.type === "data-snippet",
      ).length > 5
    ) {
      return Response.json(
        { error: "Invalid initial user message" },
        { status: 400 },
      );
    }
    initialMessage = { id: initial.id, role: "user", parts: initial.parts };
    if (sessionContext.sessionRecord.status === "archived") {
      return Response.json({ error: "Session is archived" }, { status: 400 });
    }
  }

  // This endpoint can durably save a prompt and start a workflow directly,
  // bypassing /api/chat. In self-host builds require its own server-side ingress admission
  // after auth, ownership and initial-message validation and before writes.
  const ingressDenial = botDeniedResponse(
    await checkSelfhostBotProtection("child_chat_create"),
  );
  if (ingressDenial) return ingressDenial;

  if (requestedChatId && !initialMessage) {
    const existing = await getChatById(requestedChatId);
    if (existing) {
      if (existing.sessionId !== sessionId) {
        return Response.json({ error: "Chat ID conflict" }, { status: 409 });
      }
      return Response.json({ chat: existing });
    }
  }

  const preferences = sanitizeUserPreferencesForSession(
    rawPreferences,
    session,
    req.url,
  );
  const modelId =
    (typeof body.modelId === "string" && body.modelId.trim()
      ? sanitizeSelectedModelIdForSession(body.modelId.trim(), session, req.url)
      : preferences.defaultModelId) ??
    (await (
      await import("@/lib/models-with-context")
    ).resolveLatestGatewayModelId());
  const reasoning =
    body.reasoningEffort == null
      ? null
      : reasoningEffortSchema.safeParse(body.reasoningEffort);
  if (reasoning && !reasoning.success)
    return Response.json({ error: "Invalid reasoningEffort" }, { status: 400 });
  const chatData = {
    id: requestedChatId ?? nanoid(),
    sessionId,
    title:
      typeof body.title === "string" && body.title.trim()
        ? sanitizePromptToTitle(body.title)
        : "New chat",
    modelId,
    ...(reasoning?.success ? { reasoningEffort: reasoning.data } : {}),
  };
  if (!initialMessage) {
    const chat = await createChat(chatData);
    return Response.json({ chat });
  }

  const messageToRun = initialMessage;
  let result: Awaited<ReturnType<typeof createChatWithInitialMessage>>;
  try {
    result = await createChatWithInitialMessage(
      { ...chatData, status: "queued", runStatusUpdatedAt: new Date() },
      {
        id: messageToRun.id,
        role: "user",
        parts: sanitizeMessageForDatabase(messageToRun),
      },
    );
  } catch (error) {
    console.error("Failed to create child chat with initial message", error);
    return Response.json(
      { error: "Could not save child chat and prompt" },
      { status: 409 },
    );
  }
  if (result.created) {
    // Scheduling happens only after the first prompt is durably committed.
    // If startup fails, the prompt remains available for an explicit retry.
    const launch = async () => {
      const { setChatRunStatus, claimChatActiveStreamId } =
        await import("@/lib/db/sessions");
      try {
        const [
          { generateId },
          { startSessionChildChat },
          { getRun },
          { runAgentWorkflow },
        ] = await Promise.all([
          import("ai"),
          import("@/lib/release-admission/start"),
          import("workflow/api"),
          import("@/app/workflows/chat"),
        ]);
        const run = await startSessionChildChat(
          runAgentWorkflow,
          [
            {
              messages: [messageToRun],
              chatId: result.chat.id,
              sessionId,
              userId: authResult.userId,
              requestUrl: req.url,
              authSession: session ?? null,
              assistantId: generateId(),
              inputMessagesPersisted: true,
            },
          ],
          {
            attributes: {
              chatId: result.chat.id,
              sessionId,
              userId: authResult.userId,
            },
          },
        );
        if (!(await claimChatActiveStreamId(result.chat.id, run.runId))) {
          await getRun(run.runId)
            .cancel()
            .catch(() => {});
        }
      } catch (error) {
        console.error("Failed to start child chat workflow", error);
        await setChatRunStatus(result.chat.id, "failed", {
          onlyIfActiveStreamId: null,
        }).catch(() => {});
      }
    };
    try {
      after(launch);
    } catch {
      await launch();
    }
  }
  return Response.json({ chat: result.chat, initialMessagePersisted: true });
}

import { nanoid } from "nanoid";
import {
  requireAuthenticatedUser,
  requireOwnedSession,
} from "@/app/api/sessions/_lib/session-context";
import {
  createChat,
  getChatById,
  getChatSummariesBySessionId,
} from "@/lib/db/sessions";
import { getUserPreferences } from "@/lib/db/user-preferences";
import { sanitizeUserPreferencesForSession } from "@/lib/model-access";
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

  if (requestedChatId) {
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
  const chat = await createChat({
    id: requestedChatId ?? nanoid(),
    sessionId,
    title: "New chat",
    modelId:
      preferences.defaultModelId ??
      (await (
        await import("@/lib/models-with-context")
      ).resolveLatestGatewayModelId()),
  });

  return Response.json({ chat });
}

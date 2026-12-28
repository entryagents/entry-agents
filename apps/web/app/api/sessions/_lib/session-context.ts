import * as sessionsDb from "@/lib/db/sessions";
import { getServerSession } from "@/lib/session/get-server-session";
import { isUserAdmin } from "@/lib/db/users";

export type SessionRecord = sessionsDb.SessionWithoutCachedDiff;
type FullSessionRecord = sessionsDb.SessionRecord;
export type ChatRecord = NonNullable<
  Awaited<ReturnType<typeof sessionsDb.getChatById>>
>;

type AuthenticatedUserResult =
  | {
      ok: true;
      userId: string;
    }
  | {
      ok: false;
      response: Response;
    };

type OwnedSessionResult<T = SessionRecord> =
  | {
      ok: true;
      sessionRecord: T;
    }
  | {
      ok: false;
      response: Response;
    };

type OwnedSessionChatResult =
  | {
      ok: true;
      sessionRecord: SessionRecord;
      chat: ChatRecord;
    }
  | {
      ok: false;
      response: Response;
    };

interface RequireOwnedSessionParams {
  includeCachedDiff?: boolean;
  userId: string;
  sessionId: string;
  forbiddenMessage?: string;
}

interface RequireOwnedSessionChatParams {
  userId: string;
  sessionId: string;
  chatId: string;
  forbiddenMessage?: string;
}

interface RequireOwnedSessionWithSandboxGuardParams extends Omit<
  RequireOwnedSessionParams,
  "includeCachedDiff"
> {
  sandboxGuard: (sandboxState: SessionRecord["sandboxState"]) => boolean;
  sandboxErrorMessage?: string;
  sandboxErrorStatus?: number;
}

function toErrorResponse(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

export async function requireAuthenticatedUser(): Promise<AuthenticatedUserResult> {
  const session = await getServerSession();
  if (!session?.user) {
    return {
      ok: false,
      response: toErrorResponse("Not authenticated", 401),
    };
  }

  return {
    ok: true,
    userId: session.user.id,
  };
}

export function requireOwnedSession(
  params: RequireOwnedSessionParams & { includeCachedDiff: true },
): Promise<OwnedSessionResult<FullSessionRecord>>;
export function requireOwnedSession(
  params: RequireOwnedSessionParams,
): Promise<OwnedSessionResult>;
export async function requireOwnedSession(
  params: RequireOwnedSessionParams,
): Promise<OwnedSessionResult> {
  const { userId, sessionId, forbiddenMessage = "Forbidden" } = params;

  const sessionRecord = await sessionsDb.getSessionById(sessionId, {
    omitCachedDiff: true,
  });
  if (!sessionRecord) {
    return {
      ok: false,
      response: toErrorResponse("Session not found", 404),
    };
  }

  const isOwner = sessionRecord.userId === userId;
  const isAdmin = isOwner
    ? false
    : await isUserAdmin(userId).catch(() => false);

  if (!isOwner && !isAdmin) {
    return {
      ok: false,
      response: toErrorResponse(forbiddenMessage, 403),
    };
  }

  // The heavyweight explicit diff read is authorized first. Recheck the
  // returned row's owner; the session could disappear or change meanwhile.
  if (params.includeCachedDiff) {
    const fullSession = await sessionsDb.getSessionById(sessionId);
    if (!fullSession) {
      return { ok: false, response: toErrorResponse("Session not found", 404) };
    }
    if (fullSession.userId !== userId && !isAdmin) {
      return { ok: false, response: toErrorResponse(forbiddenMessage, 403) };
    }
    return { ok: true, sessionRecord: fullSession };
  }
  return {
    ok: true,
    sessionRecord,
  };
}

export async function requireOwnedSessionWithSandboxGuard(
  params: RequireOwnedSessionWithSandboxGuardParams,
): Promise<OwnedSessionResult> {
  const {
    userId,
    sessionId,
    forbiddenMessage,
    sandboxGuard,
    sandboxErrorMessage = "Sandbox not initialized",
    sandboxErrorStatus = 400,
  } = params;

  const ownedSessionResult = await requireOwnedSession({
    userId,
    sessionId,
    forbiddenMessage,
  });
  if (!ownedSessionResult.ok) {
    return ownedSessionResult;
  }

  if (ownedSessionResult.sessionRecord.lifecycleState === "hibernating")
    return {
      ok: false,
      response: Response.json(
        { error: "Workspace backup in progress; retry shortly" },
        { status: 409 },
      ),
    };
  if (!sandboxGuard(ownedSessionResult.sessionRecord.sandboxState)) {
    return {
      ok: false,
      response: toErrorResponse(sandboxErrorMessage, sandboxErrorStatus),
    };
  }

  return ownedSessionResult;
}

export async function requireOwnedSessionChat(
  params: RequireOwnedSessionChatParams,
): Promise<OwnedSessionChatResult> {
  const { userId, sessionId, chatId, forbiddenMessage = "Forbidden" } = params;

  const [sessionRecord, chat] = await Promise.all([
    sessionsDb.getSessionById(sessionId, { omitCachedDiff: true }),
    sessionsDb.getChatById(chatId),
  ]);

  if (!sessionRecord) {
    return {
      ok: false,
      response: toErrorResponse("Session not found", 404),
    };
  }

  const isOwner = sessionRecord.userId === userId;
  const isAdmin = isOwner
    ? false
    : await isUserAdmin(userId).catch(() => false);

  if (!isOwner && !isAdmin) {
    return {
      ok: false,
      response: toErrorResponse(forbiddenMessage, 403),
    };
  }

  if (!chat || chat.sessionId !== sessionId) {
    return {
      ok: false,
      response: toErrorResponse("Chat not found", 404),
    };
  }

  return {
    ok: true,
    sessionRecord,
    chat,
  };
}

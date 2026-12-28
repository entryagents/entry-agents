import { beforeEach, describe, expect, mock, test } from "bun:test";
import * as realSessionGetServerSession from "@/lib/session/get-server-session";
import * as realDbSessions from "@/lib/db/sessions";
import * as realUsers from "@/lib/db/users";

type AuthSession = { user: { id: string } } | null;

type SessionRecord = {
  id: string;
  userId: string;
  sandboxState: { type: "vercel" } | null;
  cachedDiff?: { diff: string };
};

type ChatRecord = {
  id: string;
  sessionId: string;
  activeStreamId: string | null;
};

let authSession: AuthSession = { user: { id: "user-1" } };
let sessionRecord: SessionRecord | null = {
  id: "session-1",
  userId: "user-1",
  sandboxState: { type: "vercel" },
};
let chatRecord: ChatRecord | null = {
  id: "chat-1",
  sessionId: "session-1",
  activeStreamId: null,
};

mock.module("@/lib/session/get-server-session", () => ({
  ...realSessionGetServerSession,
  getServerSession: async () => authSession,
}));

let isAdmin = false;
let ownerAfterAuthorization: string | undefined;
const sessionReads: Array<boolean> = [];
mock.module("@/lib/db/users", () => ({
  ...realUsers,
  isUserAdmin: async () => isAdmin,
}));
mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  getSessionById: async (_id: string, opts?: { omitCachedDiff?: boolean }) => {
    const omit = opts?.omitCachedDiff === true;
    sessionReads.push(omit);
    if (!sessionRecord) return null;
    if (!omit)
      return {
        ...sessionRecord,
        userId: ownerAfterAuthorization ?? sessionRecord.userId,
      };
    const { cachedDiff: _cachedDiff, ...lean } = sessionRecord;
    return lean;
  },
  getChatById: async () => chatRecord,
}));

const sessionContextModulePromise = import("./session-context");

async function getErrorMessage(
  response: Response,
): Promise<string | undefined> {
  const body = (await response.json()) as { error?: string };
  return body.error;
}

describe("session context guards", () => {
  beforeEach(() => {
    authSession = { user: { id: "user-1" } };
    isAdmin = false;
    ownerAfterAuthorization = undefined;
    sessionReads.length = 0;
    sessionRecord = {
      id: "session-1",
      userId: "user-1",
      sandboxState: { type: "vercel" },
    };
    chatRecord = {
      id: "chat-1",
      sessionId: "session-1",
      activeStreamId: null,
    };
  });

  test("requireAuthenticatedUser returns 401 when unauthenticated", async () => {
    authSession = null;
    const { requireAuthenticatedUser } = await sessionContextModulePromise;

    const result = await requireAuthenticatedUser();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(401);
      expect(await getErrorMessage(result.response)).toBe("Not authenticated");
    }
  });

  test("requireAuthenticatedUser returns user id when authenticated", async () => {
    const { requireAuthenticatedUser } = await sessionContextModulePromise;

    const result = await requireAuthenticatedUser();

    expect(result).toEqual({ ok: true, userId: "user-1" });
  });

  test("requireOwnedSession returns 404 when session is missing", async () => {
    sessionRecord = null;
    const { requireOwnedSession } = await sessionContextModulePromise;

    const result = await requireOwnedSession({
      userId: "user-1",
      sessionId: "session-1",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(404);
      expect(await getErrorMessage(result.response)).toBe("Session not found");
    }
  });

  test("requireOwnedSession returns 403 when user does not own session", async () => {
    sessionRecord = {
      id: "session-1",
      userId: "other-user",
      sandboxState: { type: "vercel" },
    };
    const { requireOwnedSession } = await sessionContextModulePromise;

    const result = await requireOwnedSession({
      userId: "user-1",
      sessionId: "session-1",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(403);
      expect(await getErrorMessage(result.response)).toBe("Forbidden");
    }
  });

  test("requireOwnedSession allows custom forbidden message", async () => {
    sessionRecord = {
      id: "session-1",
      userId: "other-user",
      sandboxState: { type: "vercel" },
    };
    const { requireOwnedSession } = await sessionContextModulePromise;

    const result = await requireOwnedSession({
      userId: "user-1",
      sessionId: "session-1",
      forbiddenMessage: "Unauthorized",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(403);
      expect(await getErrorMessage(result.response)).toBe("Unauthorized");
    }
  });

  test("requireOwnedSession returns session when owned", async () => {
    const { requireOwnedSession } = await sessionContextModulePromise;

    const result = await requireOwnedSession({
      userId: "user-1",
      sessionId: "session-1",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.sessionRecord.id).toBe("session-1");
    }
  });

  test("ordinary ownership never includes cached diff", async () => {
    sessionRecord!.cachedDiff = { diff: "must remain in DB" };
    const { requireOwnedSession } = await sessionContextModulePromise;
    const result = await requireOwnedSession({
      userId: "user-1",
      sessionId: "session-1",
    });
    expect(result.ok).toBe(true);
    if (result.ok)
      expect(result.sessionRecord).not.toHaveProperty("cachedDiff");
    expect(sessionReads).toEqual([true]);
    expect(sessionRecord?.cachedDiff?.diff).toBe("must remain in DB");
  });

  test("explicit cached diff is fetched only for owner or verified admin", async () => {
    sessionRecord!.cachedDiff = { diff: "full" };
    const { requireOwnedSession } = await sessionContextModulePromise;
    const request = {
      userId: "user-1",
      sessionId: "session-1",
      includeCachedDiff: true,
    } as const;
    const owner = await requireOwnedSession(request);
    expect(owner.ok && owner.sessionRecord.cachedDiff).toEqual({
      diff: "full",
    });
    expect(sessionReads).toEqual([true, false]);
    sessionRecord!.userId = "other-user";
    sessionReads.length = 0;
    const denied = await requireOwnedSession(request);
    expect(!denied.ok && denied.response.status).toBe(403);
    expect(sessionReads).toEqual([true]);
    isAdmin = true;
    sessionReads.length = 0;
    const admin = await requireOwnedSession(request);
    expect(admin.ok && admin.sessionRecord.cachedDiff).toEqual({
      diff: "full",
    });
    expect(sessionReads).toEqual([true, false]);
  });

  test("explicit diff cannot cross ownership change between authorization and read", async () => {
    ownerAfterAuthorization = "other-user";
    const { requireOwnedSession } = await sessionContextModulePromise;
    const result = await requireOwnedSession({
      userId: "user-1",
      sessionId: "session-1",
      includeCachedDiff: true,
    });
    expect(!result.ok && result.response.status).toBe(403);
    expect(sessionReads).toEqual([true, false]);
  });

  test("requireOwnedSessionWithSandboxGuard forwards ownership errors", async () => {
    sessionRecord = null;
    const { requireOwnedSessionWithSandboxGuard } =
      await sessionContextModulePromise;

    const result = await requireOwnedSessionWithSandboxGuard({
      userId: "user-1",
      sessionId: "session-1",
      sandboxGuard: () => true,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(404);
      expect(await getErrorMessage(result.response)).toBe("Session not found");
    }
  });

  test("requireOwnedSessionWithSandboxGuard returns sandbox error when guard fails", async () => {
    const { requireOwnedSessionWithSandboxGuard } =
      await sessionContextModulePromise;

    const result = await requireOwnedSessionWithSandboxGuard({
      userId: "user-1",
      sessionId: "session-1",
      sandboxGuard: () => false,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(400);
      expect(await getErrorMessage(result.response)).toBe(
        "Sandbox not initialized",
      );
    }
  });

  test("requireOwnedSessionChat returns 404 when chat is missing", async () => {
    chatRecord = null;
    const { requireOwnedSessionChat } = await sessionContextModulePromise;

    const result = await requireOwnedSessionChat({
      userId: "user-1",
      sessionId: "session-1",
      chatId: "chat-1",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(404);
      expect(await getErrorMessage(result.response)).toBe("Chat not found");
    }
  });

  test("requireOwnedSessionChat returns 404 when chat belongs to another session", async () => {
    chatRecord = {
      id: "chat-1",
      sessionId: "session-2",
      activeStreamId: null,
    };
    const { requireOwnedSessionChat } = await sessionContextModulePromise;

    const result = await requireOwnedSessionChat({
      userId: "user-1",
      sessionId: "session-1",
      chatId: "chat-1",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(404);
      expect(await getErrorMessage(result.response)).toBe("Chat not found");
    }
  });

  test("requireOwnedSessionChat returns 403 when user does not own session", async () => {
    sessionRecord = {
      id: "session-1",
      userId: "other-user",
      sandboxState: { type: "vercel" },
    };
    const { requireOwnedSessionChat } = await sessionContextModulePromise;

    const result = await requireOwnedSessionChat({
      userId: "user-1",
      sessionId: "session-1",
      chatId: "chat-1",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(403);
      expect(await getErrorMessage(result.response)).toBe("Forbidden");
    }
  });

  test("requireOwnedSessionChat returns session and chat when owned", async () => {
    const { requireOwnedSessionChat } = await sessionContextModulePromise;

    const result = await requireOwnedSessionChat({
      userId: "user-1",
      sessionId: "session-1",
      chatId: "chat-1",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.sessionRecord.id).toBe("session-1");
      expect(result.chat.id).toBe("chat-1");
    }
  });
});

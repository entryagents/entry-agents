import { beforeEach, describe, expect, mock, test } from "bun:test";
import { issueCdata } from "@/lib/bot-protection/turnstile";
mock.module("server-only", () => ({}));
const realLibSessionContext =
  await import("@/app/api/sessions/_lib/session-context");
const realSessionGetServerSession =
  await import("@/lib/session/get-server-session");
const realDbSessions = await import("@/lib/db/sessions");
const realDbUserPreferences = await import("@/lib/db/user-preferences");

type AuthResult =
  | {
      ok: true;
      userId: string;
    }
  | {
      ok: false;
      response: Response;
    };

type OwnedSessionResult =
  | {
      ok: true;
      sessionRecord: {
        id: string;
        kind?: "interactive" | "automation" | "pr_review";
      };
    }
  | {
      ok: false;
      response: Response;
    };

type ChatSummary = {
  id: string;
  title: string;
};

type ChatRecord = {
  id: string;
  sessionId: string;
  title: string;
  modelId: string;
};

let authResult: AuthResult = { ok: true, userId: "user-1" };
let ownedSessionResult: OwnedSessionResult = {
  ok: true,
  sessionRecord: { id: "session-1" },
};
let currentSession: {
  authProvider?: "vercel" | "github";
  user: { id: string; email?: string; username?: string; avatar?: string };
} | null = {
  user: { id: "user-1" },
};

let chatSummaries: ChatSummary[] = [{ id: "chat-1", title: "Chat 1" }];
let existingChat: ChatRecord | null = null;
let createdChat: ChatRecord = {
  id: "generated-chat-id",
  sessionId: "session-1",
  title: "New chat",
  modelId: "model-default",
};

const getSummaryCalls: Array<{ sessionId: string; userId: string }> = [];
const initialChatCalls: Array<{ chat: unknown; message: unknown }> = [];
let initialChatCreated = true;
let initialWriteFails = false;
const afterTasks: Array<() => Promise<void>> = [];
let protectedHeaders = new Headers();
let botIdCalls = 0;
let starts = 0;
let claims = 0;
const digests = new Set<string>();
const fixtureIdentity = { userId: "user-1", sessionId: "auth-session-1" };
mock.module("botid/server", () => ({
  checkBotId: async () => {
    botIdCalls++;
    return { isBot: false };
  },
}));
mock.module("next/headers", () => ({ headers: async () => protectedHeaders }));
mock.module("@/lib/bot-protection/turnstile-session", () => ({
  readTurnstileIdentity: async () => fixtureIdentity,
}));
mock.module("@/lib/bot-protection/turnstile-replay", () => ({
  claimTurnstileDigest: async (_url: string, digest: string) => {
    if (digests.has(digest)) return false;
    digests.add(digest);
    return true;
  },
}));
mock.module("workflow/api", () => ({
  start: async () => {
    starts++;
    return { runId: "fixture-run" };
  },
  getRun: () => ({ cancel: async () => undefined }),
}));
mock.module("@/app/workflows/chat", () => ({
  runAgentWorkflow: () => undefined,
}));
mock.module("next/server", () => ({
  after: (task: () => Promise<void>) => {
    afterTasks.push(task);
  },
}));
const createChatCalls: Array<{
  id: string;
  sessionId: string;
  title: string;
  modelId: string;
}> = [];

mock.module("@/app/api/sessions/_lib/session-context", () => ({
  ...realLibSessionContext,
  requireAuthenticatedUser: async () => authResult,
  requireOwnedSession: async () => ownedSessionResult,
}));

mock.module("nanoid", () => ({
  nanoid: () => "generated-chat-id",
}));

mock.module("@/lib/session/get-server-session", () => ({
  ...realSessionGetServerSession,
  getServerSession: async () => currentSession,
}));

mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  getChatSummariesBySessionId: async (sessionId: string, userId: string) => {
    getSummaryCalls.push({ sessionId, userId });
    return chatSummaries;
  },
  getChatById: async () => existingChat,
  claimChatActiveStreamId: async () => {
    claims++;
    return true;
  },
  setChatRunStatus: async () => undefined,
  createChatWithInitialMessage: async (chat: unknown, message: unknown) => {
    initialChatCalls.push({ chat, message });
    if (initialWriteFails) throw new Error("DB down");
    return { chat: createdChat, created: initialChatCreated };
  },
  createChat: async (input: {
    id: string;
    sessionId: string;
    title: string;
    modelId: string;
  }) => {
    createChatCalls.push(input);
    return createdChat;
  },
}));

mock.module("@/lib/db/user-preferences", () => ({
  ...realDbUserPreferences,
  getUserPreferences: async () => ({
    defaultModelId: "model-default",
    defaultSubagentModelId: null,
    defaultSandboxType: "vercel",
    defaultDiffMode: "unified",
    autoCommitPush: false,
    autoCreatePr: false,
    alertsEnabled: true,
    alertSoundEnabled: true,
    publicUsageEnabled: false,
    globalSkillRefs: [],
    enabledModelIds: [],
  }),
}));

const routeModulePromise = import("./route");

function createContext(sessionId = "session-1") {
  return {
    params: Promise.resolve({ sessionId }),
  };
}

function createJsonRequest(body: unknown): Request {
  return new Request("http://localhost/api/sessions/session-1/chats", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("/api/sessions/[sessionId]/chats", () => {
  beforeEach(() => {
    authResult = { ok: true, userId: "user-1" };
    ownedSessionResult = {
      ok: true,
      sessionRecord: { id: "session-1" },
    };
    currentSession = { user: { id: "user-1" } };
    chatSummaries = [{ id: "chat-1", title: "Chat 1" }];
    existingChat = null;
    createdChat = {
      id: "generated-chat-id",
      sessionId: "session-1",
      title: "New chat",
      modelId: "model-default",
    };
    getSummaryCalls.length = 0;
    createChatCalls.length = 0;
    initialChatCalls.length = 0;
    afterTasks.length = 0;
    protectedHeaders = new Headers();
    botIdCalls = 0;
    starts = 0;
    claims = 0;
    digests.clear();
    initialChatCreated = true;
    initialWriteFails = false;
  });

  test("cannot create a child in an isolated run session", async () => {
    ownedSessionResult = {
      ok: true,
      sessionRecord: { id: "session-1", kind: "automation" },
    };
    const { POST } = await routeModulePromise;
    expect(
      (await POST(createJsonRequest({ title: "Child" }), createContext()))
        .status,
    ).toBe(409);
    expect(createChatCalls).toHaveLength(0);
    expect(initialChatCalls).toHaveLength(0);
  });

  test("GET returns auth error from session guard", async () => {
    authResult = {
      ok: false,
      response: Response.json({ error: "Not authenticated" }, { status: 401 }),
    };
    const { GET } = await routeModulePromise;

    const response = await GET(
      new Request("http://localhost/api/sessions/session-1/chats"),
      createContext(),
    );

    expect(response.status).toBe(401);
    expect(getSummaryCalls).toHaveLength(0);
  });

  test("GET returns ownership error from session guard", async () => {
    ownedSessionResult = {
      ok: false,
      response: Response.json({ error: "Forbidden" }, { status: 403 }),
    };
    const { GET } = await routeModulePromise;

    const response = await GET(
      new Request("http://localhost/api/sessions/session-1/chats"),
      createContext(),
    );

    expect(response.status).toBe(403);
    expect(getSummaryCalls).toHaveLength(0);
  });

  test("GET returns chats and default model id", async () => {
    const { GET } = await routeModulePromise;

    const response = await GET(
      new Request("http://localhost/api/sessions/session-1/chats"),
      createContext(),
    );
    const body = (await response.json()) as {
      chats: ChatSummary[];
      defaultModelId: string;
    };

    expect(response.status).toBe(200);
    expect(body.chats).toEqual(chatSummaries);
    expect(body.defaultModelId).toBe("model-default");
    expect(getSummaryCalls).toEqual([
      { sessionId: "session-1", userId: "user-1" },
    ]);
  });

  test("POST returns 400 when provided chat id is invalid", async () => {
    const { POST } = await routeModulePromise;

    const response = await POST(createJsonRequest({ id: "" }), createContext());
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(400);
    expect(body.error).toBe("Invalid chat id");
    expect(createChatCalls).toHaveLength(0);
  });

  test("POST returns existing chat when requested id already exists in session", async () => {
    existingChat = {
      id: "chat-existing",
      sessionId: "session-1",
      title: "Existing",
      modelId: "model-existing",
    };
    const { POST } = await routeModulePromise;

    const response = await POST(
      createJsonRequest({ id: "chat-existing" }),
      createContext(),
    );
    const body = (await response.json()) as { chat: ChatRecord };

    expect(response.status).toBe(200);
    expect(body.chat.id).toBe("chat-existing");
    expect(createChatCalls).toHaveLength(0);
  });

  test("POST returns 409 when requested id exists in another session", async () => {
    existingChat = {
      id: "chat-existing",
      sessionId: "session-2",
      title: "Elsewhere",
      modelId: "model-existing",
    };
    const { POST } = await routeModulePromise;

    const response = await POST(
      createJsonRequest({ id: "chat-existing" }),
      createContext(),
    );
    const body = (await response.json()) as { error: string };

    expect(response.status).toBe(409);
    expect(body.error).toBe("Chat ID conflict");
    expect(createChatCalls).toHaveLength(0);
  });

  test("child first prompt is saved before acknowledgment and background launch", async () => {
    const { POST } = await routeModulePromise;
    const initialMessage = {
      id: "prompt-1",
      role: "user",
      parts: [{ type: "text", text: "First prompt" }],
    };
    const response = await POST(
      createJsonRequest({
        id: "chat-prompt-1",
        title: "First prompt",
        modelId: "selected-model",
        initialMessage,
      }),
      createContext(),
    );
    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual(
      expect.objectContaining({ initialMessagePersisted: true }),
    );
    expect(initialChatCalls).toEqual([
      {
        chat: expect.objectContaining({
          id: "chat-prompt-1",
          modelId: "selected-model",
          status: "queued",
        }),
        message: { id: "prompt-1", role: "user", parts: initialMessage },
      },
    ]);
    expect(afterTasks).toHaveLength(1);
    expect(createChatCalls).toHaveLength(0);
  });

  test("retry of already-created child doesn't schedule another run", async () => {
    const { POST } = await routeModulePromise;
    initialChatCreated = false;
    const response = await POST(
      createJsonRequest({
        id: "chat-prompt-1",
        initialMessage: {
          id: "prompt-1",
          role: "user",
          parts: [{ type: "text", text: "First prompt" }],
        },
      }),
      createContext(),
    );
    expect(response.ok).toBe(true);
    expect(afterTasks).toHaveLength(0);
  });

  test("failed atomic child write never acknowledges or schedules inference", async () => {
    const { POST } = await routeModulePromise;
    initialWriteFails = true;
    const response = await POST(
      createJsonRequest({
        id: "chat-prompt-1",
        initialMessage: {
          id: "prompt-1",
          role: "user",
          parts: [{ type: "text", text: "First prompt" }],
        },
      }),
      createContext(),
    );
    expect(response.status).toBe(409);
    expect(afterTasks).toHaveLength(0);
  });

  test("POST creates a new chat when no id conflict exists", async () => {
    const { POST } = await routeModulePromise;

    const response = await POST(
      createJsonRequest({}),
      createContext("session-abc"),
    );
    const body = (await response.json()) as { chat: ChatRecord };

    expect(response.status).toBe(200);
    expect(createChatCalls).toEqual([
      {
        id: "generated-chat-id",
        sessionId: "session-abc",
        title: "New chat",
        modelId: "model-default",
      },
    ]);
    expect(body.chat.id).toBe("generated-chat-id");
  });
  test("selfhost exact child proof gates atomic prompt write and workflow dispatch, while legacy stays unchanged", async () => {
    const { POST } = await routeModulePromise;
    const input = {
      id: "child",
      initialMessage: {
        id: "prompt",
        role: "user",
        parts: [{ type: "text", text: "hi" }],
      },
    };
    expect((await POST(createJsonRequest(input), createContext())).status).toBe(
      200,
    );
    expect(botIdCalls).toBe(0); // Vercel child route did not previously use BotID.
    initialChatCalls.length = 0;
    afterTasks.length = 0;
    const fixtureEnv = {
      ENTRY_WORKFLOW_BACKEND: "postgres",
      WORKFLOW_TARGET_WORLD: "@workflow/world-postgres",
      ENTRY_BOT_PROTECTION: "turnstile",
      NEXT_PUBLIC_ENTRY_BOT_PROTECTION: "turnstile",
      NEXT_PUBLIC_TURNSTILE_SITEKEY: "fixture-public-sitekey",
      TURNSTILE_SECRET: "fixture-private-not-real",
      TURNSTILE_CDATA_SECRET: "11".repeat(32),
      TURNSTILE_REPLAY_POSTGRES_URL:
        "postgresql://entry_turnstile_replay:fixture@127.0.0.1:12345/entry_turnstile_replay",
      BETTER_AUTH_URL: "https://entry.example.com",
    };
    const env = process.env as Record<string, string | undefined>;
    const previous = Object.fromEntries(
      Object.keys(fixtureEnv).map((key) => [key, env[key]]),
    );
    const originalFetch = globalThis.fetch;
    Object.assign(env, fixtureEnv);
    let siteverifyCalls = 0;
    let action: "chat" | "child_chat_create" = "chat";
    globalThis.fetch = (async (url: string) => {
      expect(url).toBe(
        "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      );
      siteverifyCalls++;
      return Response.json({
        success: true,
        hostname: "entry.example.com",
        action,
        challenge_ts: new Date().toISOString(),
        cdata: issueCdata(
          Buffer.from(fixtureEnv.TURNSTILE_CDATA_SECRET, "hex"),
          { ...fixtureIdentity, action, hostname: "entry.example.com" },
        ),
      });
    }) as unknown as typeof fetch;
    try {
      protectedHeaders = new Headers({ origin: "https://entry.example.com" });
      expect(
        (await POST(createJsonRequest(input), createContext())).status,
      ).toBe(403);
      expect([
        initialChatCalls.length,
        afterTasks.length,
        siteverifyCalls,
      ]).toEqual([0, 0, 0]);
      protectedHeaders.set("x-entry-turnstile-token", "fixture-token");
      authResult = { ok: false, response: Response.json({}, { status: 401 }) };
      expect(
        (await POST(createJsonRequest(input), createContext())).status,
      ).toBe(401);
      authResult = { ok: true, userId: "user-1" };
      ownedSessionResult = {
        ok: false,
        response: Response.json({}, { status: 403 }),
      };
      expect(
        (await POST(createJsonRequest(input), createContext())).status,
      ).toBe(403);
      ownedSessionResult = { ok: true, sessionRecord: { id: "session-1" } };
      expect(
        (
          await POST(
            createJsonRequest({
              ...input,
              initialMessage: { id: "bad", role: "assistant", parts: [] },
            }),
            createContext(),
          )
        ).status,
      ).toBe(400);
      expect([
        initialChatCalls.length,
        afterTasks.length,
        siteverifyCalls,
      ]).toEqual([0, 0, 0]);
      expect(
        (await POST(createJsonRequest(input), createContext())).status,
      ).toBe(403);
      expect([
        initialChatCalls.length,
        afterTasks.length,
        siteverifyCalls,
      ]).toEqual([0, 0, 1]);
      action = "child_chat_create";
      expect(
        (await POST(createJsonRequest(input), createContext())).status,
      ).toBe(200);
      expect([
        initialChatCalls.length,
        afterTasks.length,
        siteverifyCalls,
      ]).toEqual([1, 1, 2]);
      await afterTasks[0]();
      expect([starts, claims]).toEqual([1, 1]);
      expect(
        (await POST(createJsonRequest(input), createContext())).status,
      ).toBe(403);
      expect([
        initialChatCalls.length,
        afterTasks.length,
        starts,
        claims,
      ]).toEqual([1, 1, 1, 1]);
      delete env.TURNSTILE_SECRET;
      protectedHeaders.set("x-entry-turnstile-token", "fresh");
      expect(
        (await POST(createJsonRequest(input), createContext())).status,
      ).toBe(403);
    } finally {
      globalThis.fetch = originalFetch;
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete env[key];
        else env[key] = value;
      }
    }
  });
});

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
mock.module("server-only", () => ({}));
const realAiModule = await import("ai");
const realChatCreateCancelableReadableStream =
  await import("@/lib/chat/create-cancelable-readable-stream");
const realDbSessions = await import("@/lib/db/sessions");
const realDbUserPreferences = await import("@/lib/db/user-preferences");
const realLibSkillsCache = await import("@/lib/skills-cache");
const realSandboxConfig = await import("@/lib/sandbox/config");
const realSandboxUtils = await import("@/lib/sandbox/utils");
const realSessionGetServerSession =
  await import("@/lib/session/get-server-session");

interface TestSessionRecord {
  id: string;
  userId: string;
  title: string;
  cloneUrl: string;
  repoOwner: string;
  repoName: string;
  status: "running" | "archived";
  kind?: "interactive" | "automation" | "pr_review";
  readOnlyGithub?: boolean;
  prNumber?: number | null;
  autoCommitPushOverride?: boolean | null;
  autoCreatePrOverride?: boolean | null;
  sandboxState: {
    type: "vercel";
  };
}

interface TestChatRecord {
  sessionId: string;
  modelId: string | null;
  activeStreamId: string | null;
  status?: string | null;
  lastAssistantMessageAt?: Date | null;
}

let originalAutomationRun: {
  sessionId: string;
  userId: string;
  executionMode: string;
} | null = null;
mock.module("@/lib/db/automations", () => ({
  getAutomationRunByChatId: async () => originalAutomationRun,
}));
let managedPlanAllowed = true;
mock.module("@/lib/billing/managed-feature-access-server", () => ({
  getUserManagedFeatureAccess: async () =>
    managedPlanAllowed
      ? { allowed: true }
      : {
          allowed: false,
          code: "PLAN_UPGRADE_REQUIRED",
          reason: "Paid plan required",
        },
}));
let sessionRecord: TestSessionRecord | null;
let chatRecord: TestChatRecord | null;
let currentAuthSession: {
  authProvider?: "vercel" | "github";
  user: {
    id: string;
    email?: string;
  };
} | null;
let existingUserMessageCount = 0;
let existingChatMessage: { id: string } | null = null;
let existingScopedChatMessage: { id: string } | null = null;
let isSandboxActive = true;
let existingRunStatus: string = "completed";
let getRunShouldThrow = false;
let getRunErrorName = "Error";
let cancelErrorName: string | null = null;
let claimActiveStreamDefaultResult = true;
let compareAndSetDefaultResult = true;
let compareAndSetResults: boolean[] = [];
let startCalls: unknown[][] = [];
let routeEvents: string[] = [];
let preferencesState: {
  autoCommitPush: boolean;
  autoCreatePr: boolean;
} = {
  autoCommitPush: true,
  autoCreatePr: false,
};
let cachedSkillsState: unknown = null;
let discoverSkillDirsCalls: string[][] = [];

const claimChatActiveStreamIdSpy = mock(
  async (_chatId?: string, _runId?: string) => claimActiveStreamDefaultResult,
);

const compareAndSetChatActiveStreamIdSpy = mock(async () => {
  if (chatRecord?.status === "cancelled") routeEvents.push("cas-stream");
  const nextResult = compareAndSetResults.shift();
  return nextResult ?? compareAndSetDefaultResult;
});

let userIngressResult: "inserted" | "equivalent" | "conflict" = "inserted";
const acknowledgeDirectUserIngressSpy = mock(async (_data: unknown) => {
  routeEvents.push("persist-user");
  if (userIngressResult !== "conflict") {
    routeEvents.push("status:queued");
    if (chatRecord) chatRecord.status = "queued";
  }
  return userIngressResult;
});
const upsertChatMessageScopedSpy = mock(async (_data: unknown) => ({
  status: "inserted" as const,
}));
const touchChatSpy = mock(async () => {
  routeEvents.push("touch-chat");
});
const isFirstChatMessageSpy = mock(async () => true);
const updateChatSpy = mock(async () => {
  routeEvents.push("update-chat");
});

let botRequestHeaders = new Headers();
mock.module("next/headers", () => ({ headers: async () => botRequestHeaders }));
let ingressOutcome: "allowed" | "limited" | "unavailable" = "unavailable";
mock.module("@/lib/bot-protection/ingress-session", () => ({
  readIngressIdentity: async () =>
    currentAuthSession
      ? { userId: currentAuthSession.user.id, sessionId: "fixture-session" }
      : null,
}));
mock.module("@/lib/bot-protection/ingress-limit", () => ({
  admitIngress: async () => ingressOutcome,
}));
const originalFetch = globalThis.fetch;

globalThis.fetch = (async (_input: RequestInfo | URL) => {
  return new Response("{}", {
    status: 200,
    headers: {
      "Content-Type": "application/json",
    },
  });
}) as typeof fetch;

mock.module("next/server", () => ({
  after: (task: Promise<unknown>) => {
    void Promise.resolve(task);
  },
}));

mock.module("ai", () => ({
  ...realAiModule,
  createUIMessageStreamResponse: ({
    stream,
    headers,
  }: {
    stream: ReadableStream;
    headers?: Record<string, string>;
  }) => new Response(stream, { status: 200, headers }),
  generateId: () => "gen-id-1",
  isToolUIPart: (part: { type: string }) =>
    part.type === "tool-invocation" || part.type.startsWith("tool-"),
}));

mock.module("workflow/api", () => ({
  start: async (...args: unknown[]) => {
    routeEvents.push("start-workflow");
    startCalls.push(args);
    return {
      runId: "wrun_test-123",
      getReadable: () =>
        new ReadableStream({
          start(controller) {
            controller.close();
          },
        }),
    };
  },
  getRun: () => {
    if (getRunShouldThrow) {
      throw Object.assign(new Error("Run not found"), {
        name: getRunErrorName,
      });
    }

    return {
      status: Promise.resolve(existingRunStatus),
      getReadable: () =>
        new ReadableStream({
          start(controller) {
            controller.close();
          },
        }),
      cancel: async () => {
        routeEvents.push("cancel-run");
        if (cancelErrorName) {
          throw Object.assign(new Error("Cancel failed"), {
            name: cancelErrorName,
          });
        }
      },
    };
  },
}));

mock.module("@/app/workflows/chat", () => ({
  runAgentWorkflow: async () => {},
}));

mock.module("@/lib/chat/create-cancelable-readable-stream", () => ({
  ...realChatCreateCancelableReadableStream,
  createCancelableReadableStream: (stream: ReadableStream) => stream,
}));

mock.module("@entry-agents/agent", () => ({
  discoverSkills: async (_sandbox: unknown, skillDirs: string[]) => {
    discoverSkillDirsCalls.push(skillDirs);
    return [];
  },
  gateway: () => "mock-model",
}));

mock.module("@entry-agents/sandbox", () => ({
  connectSandbox: async () => ({
    workingDirectory: "/vercel/sandbox",
    exec: async () => ({ success: true, stdout: "", stderr: "" }),
    getState: () => ({
      type: "vercel",
      sandboxId: "sandbox-1",
      expiresAt: Date.now() + 60_000,
    }),
  }),
}));

mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  claimChatActiveStreamId: claimChatActiveStreamIdSpy,
  claimChatActiveStreamIdWithStatus: async (chatId: string, runId: string) => ({
    claimed: await (
      claimChatActiveStreamIdSpy as unknown as (
        chatId: string,
        runId: string,
      ) => Promise<boolean>
    )(chatId, runId),
    status: chatRecord?.status ?? null,
  }),
  compareAndSetChatActiveStreamId: compareAndSetChatActiveStreamIdSpy,
  countUserMessagesByUserId: async () => existingUserMessageCount,
  acknowledgeDirectUserIngress: acknowledgeDirectUserIngressSpy,
  getChatById: async () => chatRecord,
  getChatMessageById: async () => existingChatMessage,
  getChatMessageByIdForChat: async () => existingScopedChatMessage,
  getSessionById: async () => sessionRecord,
  isFirstChatMessage: isFirstChatMessageSpy,
  touchChat: touchChatSpy,
  updateChat: updateChatSpy,
  updateChatActiveStreamId: async () => {},
  updateChatAssistantActivity: async () => {},
  updateSession: async (_sessionId: string, patch: Record<string, unknown>) =>
    patch,
  upsertChatMessageScoped: upsertChatMessageScopedSpy,
  setChatRunStatus: async (
    _chatId: string,
    status: string,
    opts?: { onlyIfActiveStreamId?: string | null },
  ) => {
    routeEvents.push(`status:${status}`);
    if (
      chatRecord &&
      (opts?.onlyIfActiveStreamId === undefined ||
        opts.onlyIfActiveStreamId === null ||
        chatRecord.activeStreamId === opts.onlyIfActiveStreamId)
    ) {
      chatRecord.status = status;
    }
  },
}));

mock.module("@/lib/db/user-preferences", () => ({
  ...realDbUserPreferences,
  getUserPreferences: async () => preferencesState,
}));

mock.module("@/lib/skills-cache", () => ({
  ...realLibSkillsCache,
  getCachedSkills: async () => cachedSkillsState,
  setCachedSkills: async () => {},
}));

mock.module("@/lib/github/token", () => ({
  getUserGitHubToken: async () => null,
}));

mock.module("@/lib/sandbox/config", () => ({
  ...realSandboxConfig,
  DEFAULT_SANDBOX_PORTS: [],
}));

mock.module("@/lib/sandbox/lifecycle", () => ({
  buildActiveLifecycleUpdate: () => ({}),
}));

mock.module("@/lib/sandbox/utils", () => ({
  ...realSandboxUtils,
  isSandboxActive: () => isSandboxActive,
}));

mock.module("@/lib/session/get-server-session", () => ({
  ...realSessionGetServerSession,
  getServerSession: async () => currentAuthSession,
}));

const routeModulePromise = import("./route");

afterAll(() => {
  globalThis.fetch = originalFetch;
});

function createRequest(body: string, url = "http://localhost/api/chat") {
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      cookie: "session=abc",
    },
    body,
  });
}

function createValidRequest() {
  return createRequest(
    JSON.stringify({
      sessionId: "session-1",
      chatId: "chat-1",
      messages: [
        {
          id: "user-1",
          role: "user",
          parts: [{ type: "text", text: "Fix the bug" }],
        },
      ],
    }),
  );
}

describe("/api/chat route", () => {
  beforeEach(() => {
    managedPlanAllowed = true;
    botRequestHeaders = new Headers();
    isSandboxActive = true;
    existingRunStatus = "completed";
    getRunShouldThrow = false;
    getRunErrorName = "Error";
    cancelErrorName = null;
    claimActiveStreamDefaultResult = true;
    compareAndSetDefaultResult = true;
    compareAndSetResults = [];
    startCalls = [];
    originalAutomationRun = null;
    routeEvents = [];
    cachedSkillsState = null;
    discoverSkillDirsCalls = [];
    existingUserMessageCount = 0;
    existingChatMessage = null;
    existingScopedChatMessage = null;
    userIngressResult = "inserted";
    preferencesState = {
      autoCommitPush: true,
      autoCreatePr: false,
    };
    claimChatActiveStreamIdSpy.mockClear();
    compareAndSetChatActiveStreamIdSpy.mockClear();
    acknowledgeDirectUserIngressSpy.mockClear();
    upsertChatMessageScopedSpy.mockClear();
    touchChatSpy.mockClear();
    isFirstChatMessageSpy.mockClear();
    updateChatSpy.mockClear();
    currentAuthSession = {
      user: {
        id: "user-1",
      },
    };

    sessionRecord = {
      id: "session-1",
      userId: "user-1",
      title: "Session title",
      status: "running",
      cloneUrl: "https://github.com/acme/repo.git",
      repoOwner: "acme",
      repoName: "repo",
      prNumber: null,
      autoCommitPushOverride: null,
      autoCreatePrOverride: null,
      sandboxState: {
        type: "vercel",
      },
    };

    chatRecord = {
      sessionId: "session-1",
      modelId: null,
      activeStreamId: null,
      status: "idle",
      lastAssistantMessageAt: null,
    };
  });

  test("selfhost rate/origin failures never write or launch", async () => {
    const { POST } = await routeModulePromise;
    const config = {
      ENTRY_WORKFLOW_BACKEND: "postgres",
      WORKFLOW_TARGET_WORLD: "@workflow/world-postgres",
      ENTRY_BOT_PROTECTION: "selfhost-rate",
      NEXT_PUBLIC_ENTRY_BOT_PROTECTION: "selfhost-rate",
      ENTRY_INGRESS_SCOPE_SECRET: "11".repeat(32),
      ENTRY_INGRESS_POSTGRES_URL:
        "postgresql://entry_ingress:fixture@127.0.0.1:12345/entry_ingress",
      BETTER_AUTH_URL: "https://entry.example.com",
    };
    const env = process.env as Record<string, string | undefined>;
    const previous = Object.fromEntries(
      Object.keys(config).map((key) => [key, env[key]]),
    );
    Object.assign(env, config);
    try {
      botRequestHeaders = new Headers();
      expect((await POST(createValidRequest())).status).toBe(403);
      botRequestHeaders = new Headers({
        origin: "https://foreign.example.com",
      });
      expect((await POST(createValidRequest())).status).toBe(403);
      botRequestHeaders = new Headers({
        origin: "https://entry.example.com",
        "sec-fetch-site": "cross-site",
      });
      expect((await POST(createValidRequest())).status).toBe(403);
      botRequestHeaders = new Headers({ origin: "https://entry.example.com" });
      ingressOutcome = "limited";
      const limited = await POST(createValidRequest());
      expect(limited.status).toBe(429);
      expect(limited.headers.get("Retry-After")).toBe("60");
      ingressOutcome = "unavailable";
      expect((await POST(createValidRequest())).status).toBe(503);
      delete env.ENTRY_INGRESS_SCOPE_SECRET;
      expect((await POST(createValidRequest())).status).toBe(503);
      currentAuthSession = null;
      expect((await POST(createValidRequest())).status).toBe(401);
      expect(startCalls).toHaveLength(0);
      expect(acknowledgeDirectUserIngressSpy).not.toHaveBeenCalled();
      expect(routeEvents).toHaveLength(0);
    } finally {
      ingressOutcome = "unavailable";
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete env[key];
        else env[key] = value;
      }
    }
  });

  test("starts a workflow and returns a streaming response", async () => {
    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.ok).toBe(true);
  });

  test("returns 400 for archived sessions without starting a workflow", async () => {
    if (!sessionRecord) {
      throw new Error("sessionRecord must be set");
    }
    sessionRecord.status = "archived";
    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Session is archived",
    });
    expect(startCalls).toHaveLength(0);
    expect(acknowledgeDirectUserIngressSpy).not.toHaveBeenCalled();
  });

  test("persists the latest user message before starting the workflow", async () => {
    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.ok).toBe(true);
    expect(response.headers.get("x-entry-input-message-id")).toBe("user-1");
    expect(acknowledgeDirectUserIngressSpy).toHaveBeenCalledWith({
      chatId: "chat-1",
      sessionId: "session-1",
      userId: "user-1",
      body: expect.objectContaining({
        id: "user-1",
        sanitized: expect.objectContaining({ id: "user-1", role: "user" }),
        digest: expect.any(String),
      }),
    });
    expect(routeEvents.indexOf("status:queued")).toBeGreaterThanOrEqual(0);
    expect(routeEvents.indexOf("status:queued")).toBeGreaterThan(
      routeEvents.indexOf("persist-user"),
    );
    expect(routeEvents.indexOf("start-workflow")).toBeGreaterThan(
      routeEvents.indexOf("persist-user"),
    );
  });

  test("conflicting existing user ID never queues or launches workflow", async () => {
    userIngressResult = "conflict";
    const { POST } = await routeModulePromise;
    const response = await POST(createValidRequest());
    expect(response.status).toBe(409);
    expect(startCalls).toHaveLength(0);
    expect(routeEvents).toEqual(["persist-user"]);
    expect(upsertChatMessageScopedSpy).not.toHaveBeenCalled();
    expect(touchChatSpy).not.toHaveBeenCalled();
  });

  test("uncertain persistence acknowledgement never falls back to model", async () => {
    acknowledgeDirectUserIngressSpy.mockImplementationOnce(async () => {
      throw new Error("synthetic lost acknowledgement");
    });
    const { POST } = await routeModulePromise;
    const response = await POST(createValidRequest());
    expect(response.status).toBe(503);
    expect(startCalls).toHaveLength(0);
    expect(routeEvents).toEqual([]);
  });

  test("exact existing retry starts the saved body without redundant row writes", async () => {
    userIngressResult = "equivalent";
    const { POST } = await routeModulePromise;
    const response = await POST(createValidRequest());
    expect(response.ok).toBe(true);
    expect(startCalls).toHaveLength(1);
    expect(touchChatSpy).not.toHaveBeenCalled();
    expect(upsertChatMessageScopedSpy).not.toHaveBeenCalled();
  });

  test("post-confirmed activity failure preserves legacy durable fallback", async () => {
    touchChatSpy.mockImplementationOnce(async () => {
      throw new Error("synthetic activity write failure");
    });
    const { POST } = await routeModulePromise;
    const response = await POST(createValidRequest());
    expect(response.ok).toBe(true);
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0]?.[1]).toEqual([
      expect.objectContaining({ inputMessagesPersisted: false }),
    ]);
  });

  test("user text changed by storage sanitization is refused before admission", async () => {
    const { POST } = await routeModulePromise;
    const req = createRequest(
      JSON.stringify({
        sessionId: "session-1",
        chatId: "chat-1",
        messages: [
          {
            id: "user-1",
            role: "user",
            parts: [{ type: "text", text: "\0/plan fixture" }],
          },
        ],
      }),
    );
    const response = await POST(req);
    expect(response.status).toBe(409);
    expect(startCalls).toHaveLength(0);
    expect(acknowledgeDirectUserIngressSpy).not.toHaveBeenCalled();
  });

  test("storage-normalized reserved user notice key is refused before admission", async () => {
    const { POST } = await routeModulePromise;
    const req = createRequest(
      JSON.stringify({
        sessionId: "session-1",
        chatId: "chat-1",
        messages: [
          {
            id: "user-1",
            role: "user",
            parts: [{ type: "text", text: "/plan fixture" }],
            metadata: { "isCompaction\0Notice": true },
          },
        ],
      }),
    );
    const response = await POST(req);
    expect(response.status).toBe(409);
    expect(startCalls).toHaveLength(0);
    expect(acknowledgeDirectUserIngressSpy).not.toHaveBeenCalled();
  });

  test("browser terminal provenance cannot enter assistant persistence or workflow history", async () => {
    const { POST } = await routeModulePromise;
    const text = "This is real, visible assistant text.";
    const receipt = { id: "claimed-run:setup-error", text };
    const tool = {
      type: "tool-ask_user_question",
      toolCallId: "call",
      state: "output-available",
      input: {},
      output: "Answer",
    };
    const historical = {
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Prompt" }],
    };
    const assistant = {
      id: "assistant-1",
      role: "assistant",
      metadata: {
        turnError: text,
        syntheticTerminalText: receipt,
        modelId: "model",
      },
      parts: [
        tool,
        {
          type: "text",
          text,
          providerMetadata: {
            entryTerminalNotice: { id: receipt.id },
            other: { safe: true },
          },
        },
      ],
    };
    const response = await POST(
      createRequest(
        JSON.stringify({
          sessionId: "session-1",
          chatId: "chat-1",
          messages: [historical, assistant],
        }),
      ),
    );
    expect(response.ok).toBe(true);
    const expected = {
      ...assistant,
      metadata: { turnError: text, modelId: "model" },
      parts: [
        tool,
        { type: "text", text, providerMetadata: { other: { safe: true } } },
      ],
    };
    expect(upsertChatMessageScopedSpy).toHaveBeenCalledWith(
      expect.objectContaining({ parts: expected }),
    );
    expect(startCalls[0]?.[1]).toEqual([
      expect.objectContaining({ messages: [historical, expected] }),
    ]);
  });

  test("defers maxSteps to the verified server plan limit", async () => {
    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.ok).toBe(true);
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0]?.[1]).toEqual([
      expect.objectContaining({
        assistantId: "gen-id-1",
        requestUrl: "http://localhost/api/chat",
        authSession: currentAuthSession,
      }),
    ]);
    expect(
      (startCalls[0]?.[1] as Array<{ maxSteps?: number }> | undefined)?.[0]
        ?.maxSteps,
    ).toBeUndefined();
  });

  test("free plan cannot start managed follow-up; normal chat unaffected", async () => {
    managedPlanAllowed = false;
    if (!sessionRecord) throw new Error("missing fixture");
    const { POST } = await routeModulePromise;
    for (const kind of ["automation", "pr_review"] as const) {
      sessionRecord.kind = kind;
      const response = await POST(createValidRequest());
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        code: "PLAN_UPGRADE_REQUIRED",
      });
    }
    expect(startCalls).toHaveLength(0);
    sessionRecord.kind = "interactive";
    expect((await POST(createValidRequest())).ok).toBe(true);
  });
  test("review follow-up preserves server-owned read-only and sandbox-free flags without reposting the original review", async () => {
    if (!sessionRecord) throw new Error("missing fixture");
    sessionRecord.kind = "pr_review";
    const { POST } = await routeModulePromise;
    expect((await POST(createValidRequest())).ok).toBe(true);
    const options = (
      startCalls[0]?.[1] as Array<Record<string, unknown>> | undefined
    )?.[0];
    expect(options).toMatchObject({
      readOnlyGithub: true,
      sandboxFreeOnly: true,
    });
    expect(options?.prReviewRunId).toBeUndefined();
    expect(options?.unattended).toBeUndefined();
  });

  test("sandbox-free automation follow-up retains sandbox-free runtime flags", async () => {
    if (!sessionRecord) throw new Error("missing fixture");
    sessionRecord.kind = "automation";
    originalAutomationRun = {
      userId: sessionRecord.userId,
      sessionId: sessionRecord.id,
      executionMode: "sandbox_free",
    };
    const { POST } = await routeModulePromise;
    expect((await POST(createValidRequest())).ok).toBe(true);
    const options = (
      startCalls[0]?.[1] as Array<Record<string, unknown>> | undefined
    )?.[0];
    expect(options).toMatchObject({ sandboxFreeOnly: true });
    expect(options?.automationRunId).toBeUndefined();
    expect(options?.automationId).toBeUndefined();
  });

  test("defers selected model resolution to the workflow", async () => {
    const { POST } = await routeModulePromise;
    if (!chatRecord) {
      throw new Error("chatRecord must be set");
    }

    chatRecord.modelId = "deepseek-v4-pro";

    const response = await POST(createValidRequest());

    expect(response.ok).toBe(true);
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0]?.[1]).toEqual([
      expect.not.objectContaining({
        selectedModelId: expect.anything(),
        modelId: expect.anything(),
      }),
    ]);
  });

  test("does not connect to the sandbox before starting the workflow", async () => {
    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.ok).toBe(true);
    expect(discoverSkillDirsCalls).toEqual([]);
    expect(startCalls[0]?.[1]).toEqual([
      expect.not.objectContaining({
        agentOptions: expect.anything(),
      }),
    ]);
  });

  test("passes autoCreatePrEnabled when auto commit and auto PR are enabled", async () => {
    const { POST } = await routeModulePromise;
    preferencesState.autoCreatePr = true;

    const response = await POST(createValidRequest());

    expect(response.ok).toBe(true);
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0]?.[1]).toEqual([
      expect.not.objectContaining({
        autoCommitEnabled: true,
        autoCreatePrEnabled: true,
      }),
    ]);
  });

  test("keeps auto PR enabled when the session already has PR metadata", async () => {
    const { POST } = await routeModulePromise;
    preferencesState.autoCreatePr = true;
    if (!sessionRecord) {
      throw new Error("sessionRecord must be set");
    }
    sessionRecord.prNumber = 42;

    const response = await POST(createValidRequest());

    expect(response.ok).toBe(true);
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0]?.[1]).toEqual([
      expect.not.objectContaining({
        autoCommitEnabled: true,
        autoCreatePrEnabled: true,
      }),
    ]);
  });

  test("does not enable auto PR when auto commit is disabled", async () => {
    const { POST } = await routeModulePromise;
    preferencesState.autoCommitPush = false;
    preferencesState.autoCreatePr = true;

    const response = await POST(createValidRequest());

    expect(response.ok).toBe(true);
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0]?.[1]).toEqual([
      expect.not.objectContaining({
        autoCommitEnabled: true,
      }),
    ]);
  });

  test("returns 401 when not authenticated", async () => {
    currentAuthSession = null;
    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: "Not authenticated",
    });
  });

  test("returns 400 for invalid JSON body", async () => {
    const { POST } = await routeModulePromise;

    const response = await POST(createRequest("{"));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid JSON body",
    });
  });

  test("returns 400 when sessionId and chatId are missing", async () => {
    const { POST } = await routeModulePromise;

    const response = await POST(
      createRequest(
        JSON.stringify({
          messages: [
            {
              id: "user-1",
              role: "user",
              parts: [{ type: "text", text: "Fix the bug" }],
            },
          ],
        }),
      ),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "sessionId and chatId are required",
    });
  });

  test("returns 404 when session does not exist", async () => {
    sessionRecord = null;
    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      error: "Session not found",
    });
  });

  test("returns 403 when session is not owned by user", async () => {
    if (!sessionRecord) {
      throw new Error("sessionRecord must be set");
    }
    sessionRecord.userId = "user-2";

    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Unauthorized",
    });
  });

  test("starts a workflow when sandbox is not active", async () => {
    isSandboxActive = false;
    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.ok).toBe(true);
    expect(startCalls).toHaveLength(1);
  });

  test("reconnects to existing running workflow instead of starting new one", async () => {
    if (!chatRecord) throw new Error("chatRecord must be set");
    chatRecord.activeStreamId = "wrun_existing-456";
    existingRunStatus = "running";

    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.ok).toBe(true);
    expect(response.headers.get("x-workflow-run-id")).toBe("wrun_existing-456");
    expect(startCalls).toHaveLength(0);
    expect(acknowledgeDirectUserIngressSpy).not.toHaveBeenCalled();
    expect(compareAndSetChatActiveStreamIdSpy).not.toHaveBeenCalled();
  });

  test("starts new workflow when existing run is completed and clears the stale stream id first", async () => {
    if (!chatRecord) throw new Error("chatRecord must be set");
    chatRecord.activeStreamId = "wrun_old-789";
    existingRunStatus = "completed";

    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.ok).toBe(true);
    expect(response.headers.get("x-workflow-run-id")).toBe("wrun_test-123");

    const compareAndSetCalls = compareAndSetChatActiveStreamIdSpy.mock
      .calls as unknown[][];
    expect(compareAndSetCalls).toEqual([["chat-1", "wrun_old-789", null]]);
    expect(claimChatActiveStreamIdSpy).toHaveBeenCalledWith(
      "chat-1",
      "wrun_test-123",
    );
  });

  test("preserves possibly live run ownership even when an old lookup keeps failing transiently", async () => {
    if (!chatRecord) throw new Error("chatRecord must be set");
    chatRecord.activeStreamId = "wrun_live-999";
    chatRecord.status = "running";
    (chatRecord as { runStatusUpdatedAt?: Date | null }).runStatusUpdatedAt =
      new Date(Date.now() - 60 * 60_000);
    getRunShouldThrow = true;
    getRunErrorName = "WorkflowWorldError";
    const { POST } = await routeModulePromise;
    const response = await POST(createValidRequest());
    expect(response.status).toBe(409);
    expect(startCalls).toHaveLength(0);
    expect(compareAndSetChatActiveStreamIdSpy).not.toHaveBeenCalled();
  });

  test("refuses to clear activeStreamId on transient lookup error while a sleeping or resuming workflow is recently active", async () => {
    if (!chatRecord) throw new Error("chatRecord must be set");
    chatRecord.activeStreamId = "wrun_sleeping-123";
    chatRecord.status = "sleeping";
    (chatRecord as { runStatusUpdatedAt?: Date | null }).runStatusUpdatedAt =
      new Date();
    getRunShouldThrow = true;
    getRunErrorName = "WorkflowWorldError";

    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.status).toBe(409);
    expect(startCalls).toHaveLength(0);
    expect(compareAndSetChatActiveStreamIdSpy).not.toHaveBeenCalled();
  });

  test("clears the stream id and starts fresh only when the run is definitively gone", async () => {
    if (!chatRecord) throw new Error("chatRecord must be set");
    chatRecord.activeStreamId = "wrun_missing-789";
    getRunShouldThrow = true;
    getRunErrorName = "WorkflowRunNotFoundError";

    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.ok).toBe(true);
    expect(response.headers.get("x-workflow-run-id")).toBe("wrun_test-123");

    const compareAndSetCalls = compareAndSetChatActiveStreamIdSpy.mock
      .calls as unknown[][];
    expect(compareAndSetCalls).toEqual([["chat-1", "wrun_missing-789", null]]);
    expect(claimChatActiveStreamIdSpy).toHaveBeenCalledWith(
      "chat-1",
      "wrun_test-123",
    );
  });

  // IDEMPOTENCY REGRESSION TEST: a client retry after the POST response was
  // lost must not start a second workflow for a turn that already ran to
  // completion -- the response is already persisted.
  test("does not start a second workflow for a turn that already completed", async () => {
    if (!chatRecord) throw new Error("chatRecord must be set");
    chatRecord.status = "completed";
    chatRecord.lastAssistantMessageAt = new Date("2026-10-11T12:00:05Z");
    existingScopedChatMessage = {
      id: "user-1",
      createdAt: new Date("2026-10-11T12:00:00Z"),
    } as unknown as { id: string };

    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.status).toBe(409);
    expect(startCalls).toHaveLength(0);
    expect(compareAndSetChatActiveStreamIdSpy).not.toHaveBeenCalled();
  });

  // A turn that died mid-stream also has lastAssistantMessageAt set, but
  // its run never reached "completed" -- it must stay regenerable.
  test("still regenerates when the previous turn failed mid-stream", async () => {
    if (!chatRecord) throw new Error("chatRecord must be set");
    chatRecord.status = "failed";
    chatRecord.lastAssistantMessageAt = new Date("2026-10-11T12:00:05Z");
    existingScopedChatMessage = {
      id: "user-1",
      createdAt: new Date("2026-10-11T12:00:00Z"),
    } as unknown as { id: string };

    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.ok).toBe(true);
    expect(startCalls).toHaveLength(1);
  });

  test("succeeds when the started workflow already claimed the stream slot", async () => {
    compareAndSetDefaultResult = false;
    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.ok).toBe(true);
    expect(claimChatActiveStreamIdSpy).toHaveBeenCalledWith(
      "chat-1",
      "wrun_test-123",
    );
  });

  test("returns 409 when a different workflow owns the stream slot", async () => {
    claimActiveStreamDefaultResult = false;
    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "Another workflow is already running for this chat",
    });
  });

  test("cancels newly started workflow and returns 409 if stopped concurrently during start", async () => {
    compareAndSetDefaultResult = true;
    claimChatActiveStreamIdSpy.mockImplementationOnce(async () => {
      if (chatRecord) {
        chatRecord.status = "cancelled";
      }
      return true;
    });

    const { POST } = await routeModulePromise;
    const response = await POST(createValidRequest());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "Chat run was stopped",
    });
    expect(compareAndSetChatActiveStreamIdSpy).toHaveBeenCalledWith(
      "chat-1",
      "wrun_test-123",
      null,
    );
  });

  test("cancels an already-cancelled activeStreamId instead of resuming it", async () => {
    if (!chatRecord) throw new Error("chatRecord must be set");
    chatRecord.activeStreamId = "wrun_cancelled-1";
    chatRecord.status = "cancelled";
    existingRunStatus = "running";

    const { POST } = await routeModulePromise;
    const response = await POST(createValidRequest());

    expect(response.ok).toBe(true);
    expect(compareAndSetChatActiveStreamIdSpy).toHaveBeenCalledWith(
      "chat-1",
      "wrun_cancelled-1",
      null,
    );
    expect(startCalls).toHaveLength(1);
    expect(response.headers.get("x-workflow-run-id")).toBe("wrun_test-123");
  });

  test("failed cancellation of a previously stopped run preserves ownership", async () => {
    if (!chatRecord) throw new Error("chatRecord must be set");
    chatRecord.activeStreamId = "wrun_cancelled-1";
    chatRecord.status = "cancelled";
    existingRunStatus = "running";
    cancelErrorName = "WorkflowWorldError";
    const { POST } = await routeModulePromise;
    const response = await POST(createValidRequest());
    expect(response.status).toBe(409);
    expect(compareAndSetChatActiveStreamIdSpy).not.toHaveBeenCalled();
    expect(startCalls).toHaveLength(0);
    expect(acknowledgeDirectUserIngressSpy).not.toHaveBeenCalled();
  });

  test("failed cancellation during concurrent start preserves the newly claimed pointer", async () => {
    existingRunStatus = "running";
    cancelErrorName = "WorkflowWorldError";
    claimChatActiveStreamIdSpy.mockImplementationOnce(async () => {
      if (chatRecord) chatRecord.status = "cancelled";
      return true;
    });
    const { POST } = await routeModulePromise;
    const response = await POST(createValidRequest());
    expect(response.status).toBe(409);
    expect(startCalls).toHaveLength(1);
    expect(compareAndSetChatActiveStreamIdSpy).not.toHaveBeenCalled();
  });

  test("definitive cancellation absence releases exact stopped run before successor starts", async () => {
    if (!chatRecord) throw new Error("chatRecord must be set");
    chatRecord.activeStreamId = "wrun_cancelled-1";
    chatRecord.status = "cancelled";
    cancelErrorName = "RunExpiredError";
    // New workflow claim must observe the normal successor status.
    claimChatActiveStreamIdSpy.mockImplementationOnce(async () => {
      if (chatRecord) chatRecord.status = "running";
      return true;
    });
    const { POST } = await routeModulePromise;
    const response = await POST(createValidRequest());
    expect(response.ok).toBe(true);
    expect(routeEvents.indexOf("cancel-run")).toBeLessThan(
      routeEvents.indexOf("cas-stream"),
    );
    expect(routeEvents.indexOf("cas-stream")).toBeLessThan(
      routeEvents.indexOf("start-workflow"),
    );
  });

  test("recovers when cancellation acknowledgement fails after terminal event committed", async () => {
    if (!chatRecord) throw new Error("chatRecord must be set");
    chatRecord.activeStreamId = "wrun_cancelled-1";
    chatRecord.status = "cancelled";
    cancelErrorName = "WorkflowWorldError";
    existingRunStatus = "cancelled";
    claimChatActiveStreamIdSpy.mockImplementationOnce(async () => {
      if (chatRecord) chatRecord.status = "running";
      return true;
    });
    const { POST } = await routeModulePromise;
    const response = await POST(createValidRequest());
    expect(response.ok).toBe(true);
    expect(compareAndSetChatActiveStreamIdSpy).toHaveBeenCalledWith(
      "chat-1",
      "wrun_cancelled-1",
      null,
    );
    expect(startCalls).toHaveLength(1);
  });

  test("lost ownership after cancellation does not start a successor", async () => {
    if (!chatRecord) throw new Error("chatRecord must be set");
    chatRecord.activeStreamId = "wrun_cancelled-1";
    chatRecord.status = "cancelled";
    existingRunStatus = "running";
    compareAndSetDefaultResult = false;
    const { POST } = await routeModulePromise;
    const response = await POST(createValidRequest());
    expect(response.status).toBe(409);
    expect(startCalls).toHaveLength(0);
    expect(acknowledgeDirectUserIngressSpy).not.toHaveBeenCalled();
    expect(routeEvents).toEqual(["cancel-run", "cas-stream"]);
  });

  test("unknown SDK status never clears an active stream", async () => {
    if (!chatRecord) throw new Error("chatRecord must be set");
    chatRecord.activeStreamId = "wrun_future-1";
    chatRecord.status = "running";
    existingRunStatus = "future-state";
    const { POST } = await routeModulePromise;
    const response = await POST(createValidRequest());
    expect(response.status).toBe(409);
    expect(compareAndSetChatActiveStreamIdSpy).not.toHaveBeenCalled();
    expect(startCalls).toHaveLength(0);
  });

  test("includes x-workflow-run-id header on success", async () => {
    const { POST } = await routeModulePromise;

    const response = await POST(createValidRequest());

    expect(response.ok).toBe(true);
    expect(response.headers.get("x-workflow-run-id")).toBe("wrun_test-123");
  });
});

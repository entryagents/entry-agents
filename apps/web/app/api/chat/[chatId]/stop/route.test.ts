import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
mock.module("server-only", () => ({}));
const realSessionGetServerSession =
  await import("@/lib/session/get-server-session");
const realDbSessions = await import("@/lib/db/sessions");

// ── Mutable state ──────────────────────────────────────────────────

let currentAuthSession: { user: { id: string } } | null = {
  user: { id: "user-1" },
};

let chatRecord: {
  sessionId: string;
  activeStreamId: string | null;
  status?: string;
} | null = {
  sessionId: "session-1",
  activeStreamId: "wrun_active-123",
};

let sessionRecord: {
  id: string;
  userId: string;
  sandboxState?: { type: "boxd"; machineId: string };
  lifecycleVersion?: number;
} | null = {
  id: "session-1",
  userId: "user-1",
};

let cancelShouldThrow = false;
let callbacks: Array<() => Promise<void>> = [];
const realNextServer = await import("next/server");
mock.module("next/server", () => ({
  ...realNextServer,
  after: (callback: () => Promise<void>) => {
    callbacks.push(callback);
  },
}));

const spies = {
  cancel: mock(() => {
    if (cancelShouldThrow) throw new Error("Cancel failed");
    return Promise.resolve();
  }),
  compareAndSetChatActiveStreamId: mock(() => Promise.resolve(true)),
  upsertChatMessageScoped: mock(
    () =>
      Promise.resolve({
        status: "inserted",
        message: { id: "msg-1" },
      }) as Promise<{
        status: string;
        message?: unknown;
      }>,
  ),
  updateChatAssistantActivity: mock(() => Promise.resolve()),
  setChatRunStatus: mock(() => Promise.resolve(true)),
  markLinkedRunCancelledForChat: mock(() => Promise.resolve()),
  releaseUserBillingTurn: mock(() => Promise.resolve()),
  kickSharedTerminal: mock(async (_event: unknown) => {}),
  captureTerminal: mock(async (_event: unknown) => [
    {
      id: "session-1",
      lifecycleVersion: 9,
      lastActivity: "fixture",
      deadline: "fixture",
    },
  ]),
};
mock.module("@/lib/sandbox/shared-terminal-lifecycle", () => ({
  captureSharedTerminalBeforeSettlement: spies.captureTerminal,
}));
mock.module("@/lib/sandbox/lifecycle-kick", () => ({
  runKickSharedTerminalLifecycleWorkflow: spies.kickSharedTerminal,
}));

mock.module("@/lib/automations/runner", () => ({
  markLinkedRunCancelledForChat: spies.markLinkedRunCancelledForChat,
}));
mock.module("@/lib/billing/credit-ledger", () => ({
  releaseUserBillingTurn: spies.releaseUserBillingTurn,
}));

// ── Module mocks ───────────────────────────────────────────────────

const originalFetch = globalThis.fetch;
globalThis.fetch = (async () =>
  new Response("{}", {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })) as unknown as typeof fetch;

mock.module("workflow/api", () => ({
  getRun: () => ({
    cancel: spies.cancel,
  }),
}));

mock.module("@/lib/session/get-server-session", () => ({
  ...realSessionGetServerSession,
  getServerSession: async () => currentAuthSession,
}));

mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  getChatById: async () => chatRecord,
  getSessionById: async () => sessionRecord,
  compareAndSetChatActiveStreamId: spies.compareAndSetChatActiveStreamId,
  upsertChatMessageScoped: spies.upsertChatMessageScoped,
  updateChatAssistantActivity: spies.updateChatAssistantActivity,
  setChatRunStatus: spies.setChatRunStatus,
}));

const routeModulePromise = import("./route");

afterAll(() => {
  globalThis.fetch = originalFetch;
});

// ── Helpers ────────────────────────────────────────────────────────

function createStopRequest(body?: unknown) {
  return new Request("http://localhost/api/chat/chat-1/stop", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      cookie: "session=abc",
    },
    body: body !== undefined ? JSON.stringify(body) : "{}",
  });
}

const routeContext = {
  params: Promise.resolve({ chatId: "chat-1" }),
};

// ── Tests ──────────────────────────────────────────────────────────

beforeEach(() => {
  currentAuthSession = { user: { id: "user-1" } };
  sessionRecord = { id: "session-1", userId: "user-1" };
  chatRecord = {
    sessionId: "session-1",
    activeStreamId: "wrun_active-123",
  };
  cancelShouldThrow = false;
  callbacks = [];
  Object.values(spies).forEach((s) => s.mockClear());
});

describe("POST /api/chat/[chatId]/stop", () => {
  test("returns 401 when not authenticated", async () => {
    currentAuthSession = null;
    const { POST } = await routeModulePromise;

    const response = await POST(createStopRequest(), routeContext);
    expect(response.status).toBe(401);
  });

  test("returns 404 when chat not found", async () => {
    chatRecord = null;
    const { POST } = await routeModulePromise;

    const response = await POST(createStopRequest(), routeContext);
    expect(response.status).toBe(404);
  });

  test("returns 403 when session not owned by user", async () => {
    sessionRecord = { id: "session-1", userId: "user-2" };
    const { POST } = await routeModulePromise;

    const response = await POST(createStopRequest(), routeContext);
    expect(response.status).toBe(403);
    expect(spies.cancel).not.toHaveBeenCalled();
    expect(spies.compareAndSetChatActiveStreamId).not.toHaveBeenCalled();
    expect(spies.releaseUserBillingTurn).not.toHaveBeenCalled();
  });

  test("returns success immediately when no active stream", async () => {
    chatRecord = { sessionId: "session-1", activeStreamId: null };
    const { POST } = await routeModulePromise;

    const response = await POST(createStopRequest(), routeContext);
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body).toEqual({ success: true });

    // Should not attempt cancel or CAS
    expect(spies.cancel).not.toHaveBeenCalled();
    expect(spies.compareAndSetChatActiveStreamId).not.toHaveBeenCalled();

    // The cancelled write is guarded on an empty slot: a newer run that
    // claims the stream pointer concurrently keeps its own status.
    expect(spies.setChatRunStatus).toHaveBeenCalledWith("chat-1", "cancelled", {
      onlyIfActiveStreamId: null,
      onlyIfActiveStatus: true,
    });
  });

  test("a completed chat remains completed if a delayed explicit stop reaches its empty slot", async () => {
    chatRecord = {
      sessionId: "session-1",
      activeStreamId: null,
      status: "completed",
    };
    const { POST } = await routeModulePromise;
    const response = await POST(
      createStopRequest({ expectedWorkflowRunId: null }),
      routeContext,
    );
    expect(response.ok).toBe(true);
    expect(spies.setChatRunStatus).not.toHaveBeenCalled();
    expect(spies.cancel).not.toHaveBeenCalled();
  });

  test("rejects a delayed stop for an earlier run without any cancellation", async () => {
    const { POST } = await routeModulePromise;
    const response = await POST(
      createStopRequest({ expectedWorkflowRunId: "old-run" }),
      routeContext,
    );
    expect(response.status).toBe(409);
    expect(spies.cancel).not.toHaveBeenCalled();
    expect(spies.setChatRunStatus).not.toHaveBeenCalled();
    expect(spies.upsertChatMessageScoped).not.toHaveBeenCalled();
  });

  test("cancels workflow and clears activeStreamId on success", async () => {
    const { POST } = await routeModulePromise;

    const response = await POST(createStopRequest(), routeContext);
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body).toEqual({ success: true });

    expect(spies.cancel).toHaveBeenCalledTimes(1);
    expect(spies.compareAndSetChatActiveStreamId).toHaveBeenCalledWith(
      "chat-1",
      "wrun_active-123",
      null,
    );
  });

  test("successful Boxd stop returns before the exact terminal candidate callback", async () => {
    sessionRecord = {
      id: "session-1",
      userId: "user-1",
      sandboxState: { type: "boxd", machineId: "fixture-vm" },
      lifecycleVersion: 9,
    };
    const { POST } = await routeModulePromise;
    expect((await POST(createStopRequest(), routeContext)).ok).toBe(true);
    expect(callbacks).toHaveLength(1);
    expect(spies.kickSharedTerminal).not.toHaveBeenCalled();
    await callbacks[0]!();
    expect(spies.kickSharedTerminal).toHaveBeenCalledWith({
      sessionId: "session-1",
      userId: "user-1",
      machineId: "fixture-vm",
      lifecycleVersion: 9,
      chatId: "chat-1",
      workflowRunId: "wrun_active-123",
      terminalActivity: [
        {
          id: "session-1",
          lifecycleVersion: 9,
          lastActivity: "fixture",
          deadline: "fixture",
        },
      ],
    });
    expect(spies.captureTerminal).toHaveBeenCalledTimes(1);
  });

  test("failed stream-owner CAS does not queue terminal cleanup", async () => {
    sessionRecord = {
      id: "session-1",
      userId: "user-1",
      sandboxState: { type: "boxd", machineId: "fixture-vm" },
      lifecycleVersion: 9,
    };
    spies.compareAndSetChatActiveStreamId.mockResolvedValueOnce(false);
    const { POST } = await routeModulePromise;
    expect((await POST(createStopRequest(), routeContext)).ok).toBe(true);
    expect(callbacks).toHaveLength(0);
    expect(spies.kickSharedTerminal).not.toHaveBeenCalled();
  });

  test("guards the cancelled write on the stream-owning run", async () => {
    const { POST } = await routeModulePromise;

    await POST(createStopRequest(), routeContext);

    // Cross-run flip guard: the write only lands while the observed run
    // still owns active_stream_id, so a stale stop cannot cancel a
    // newer run that has since claimed the slot.
    expect(spies.setChatRunStatus).toHaveBeenCalledTimes(1);
    expect(spies.setChatRunStatus).toHaveBeenCalledWith("chat-1", "cancelled", {
      onlyIfActiveStreamId: "wrun_active-123",
    });
  });

  test("returns 500 when workflow cancel fails but still releases billing turn lease", async () => {
    cancelShouldThrow = true;
    const { POST } = await routeModulePromise;

    const response = await POST(createStopRequest(), routeContext);
    expect(response.status).toBe(500);

    const body = await response.json();
    expect(body).toEqual({ error: "Failed to cancel workflow run" });
    expect(spies.compareAndSetChatActiveStreamId).not.toHaveBeenCalled();
    expect(spies.releaseUserBillingTurn).toHaveBeenCalledWith(
      "user-1",
      "wrun_active-123",
    );
  });

  test("clears activeStreamId and returns 200 when workflow run is already gone", async () => {
    spies.cancel.mockImplementationOnce(() => {
      throw Object.assign(new Error("Workflow run not found"), {
        name: "WorkflowRunNotFoundError",
      });
    });
    const { POST } = await routeModulePromise;

    const response = await POST(createStopRequest(), routeContext);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(spies.compareAndSetChatActiveStreamId).toHaveBeenCalledWith(
      "chat-1",
      "wrun_active-123",
      null,
    );
    expect(spies.releaseUserBillingTurn).toHaveBeenCalledWith(
      "user-1",
      "wrun_active-123",
    );
  });

  test("persists assistant snapshot when valid message in body", async () => {
    const { POST } = await routeModulePromise;

    const body = {
      assistantMessage: {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Partial response..." }],
      },
    };

    await POST(createStopRequest(body), routeContext);

    expect(spies.upsertChatMessageScoped).toHaveBeenCalledTimes(1);
    expect(spies.upsertChatMessageScoped).toHaveBeenCalledWith(
      {
        id: "assistant-1",
        chatId: "chat-1",
        role: "assistant",
        parts: {
          id: "assistant-1",
          role: "assistant",
          parts: [{ type: "text", text: "Partial response..." }],
        },
      },
      { workflowRunId: "wrun_active-123", preserveCheckpointProgress: true },
    );
  });

  test("skips snapshot when body has no assistant message", async () => {
    const { POST } = await routeModulePromise;

    await POST(createStopRequest({}), routeContext);

    expect(spies.upsertChatMessageScoped).not.toHaveBeenCalled();
  });

  test("skips snapshot when body has invalid assistant message", async () => {
    const { POST } = await routeModulePromise;

    const body = {
      assistantMessage: { id: "x", role: "user", parts: [] },
    };

    await POST(createStopRequest(body), routeContext);

    expect(spies.upsertChatMessageScoped).not.toHaveBeenCalled();
  });

  test("updates assistant activity when snapshot is created", async () => {
    const { POST } = await routeModulePromise;

    const body = {
      assistantMessage: {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Partial" }],
      },
    };

    await POST(createStopRequest(body), routeContext);

    expect(spies.updateChatAssistantActivity).toHaveBeenCalledTimes(1);
  });

  test("skips activity update when snapshot hits scope conflict", async () => {
    spies.upsertChatMessageScoped.mockImplementationOnce(() =>
      Promise.resolve({ status: "conflict" }),
    );

    const { POST } = await routeModulePromise;

    const body = {
      assistantMessage: {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Partial" }],
      },
    };

    await POST(createStopRequest(body), routeContext);

    expect(spies.updateChatAssistantActivity).not.toHaveBeenCalled();
  });

  test("proceeds with cancel even if snapshot persistence fails", async () => {
    spies.upsertChatMessageScoped.mockImplementationOnce(() =>
      Promise.reject(new Error("DB down")),
    );

    const { POST } = await routeModulePromise;

    const body = {
      assistantMessage: {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Partial" }],
      },
    };

    const response = await POST(createStopRequest(body), routeContext);
    expect(response.status).toBe(200);
    expect(spies.cancel).toHaveBeenCalledTimes(1);
  });
});

test("delayed stop loses its owner CAS and never cancels linked successor", async () => {
  spies.setChatRunStatus.mockImplementationOnce(() => Promise.resolve(false));
  const { POST } = await routeModulePromise;
  const response = await POST(
    createStopRequest({ expectedWorkflowRunId: "wrun_active-123" }),
    routeContext,
  );
  expect(response.status).toBe(409);
  expect(spies.markLinkedRunCancelledForChat).not.toHaveBeenCalled();
  expect(spies.cancel).not.toHaveBeenCalled();
  expect(spies.compareAndSetChatActiveStreamId).not.toHaveBeenCalled();
});

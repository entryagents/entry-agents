import { beforeEach, describe, expect, mock, test } from "bun:test";
import * as realDbSessions from "@/lib/db/sessions";

type QueuedItem = {
  id: string;
  text: string;
  payload: { text: string };
  createdAt: string;
};

let queuedPrompts: QueuedItem[] | null = null;
let chatRow: {
  id: string;
  sessionId: string;
  status: string;
  activeStreamId: string | null;
} | null = null;
let sessionRecord = {
  id: "session-1",
  userId: "user-1",
  status: "running",
  kind: "interactive",
  readOnlyGithub: false,
};
let automationRun: {
  sessionId: string;
  userId: string;
  executionMode: string;
} | null = null;
mock.module("@/lib/db/automations", () => ({
  getAutomationRunByChatId: async () => automationRun,
}));
let claimResult = true;
let startShouldThrow: Error | null = null;
let insertShouldThrow: Error | null = null;
let insertedMessages: string[] = [];

const spies = {
  claimChatActiveStreamId: mock((_chatId?: unknown, _runId?: unknown) =>
    Promise.resolve(claimResult),
  ),
  setChatRunStatus: mock(
    (_chatId?: unknown, _status?: unknown, _opts?: unknown) =>
      Promise.resolve(),
  ),
  startWorkflow: mock(async (_fn?: unknown, _args?: unknown) => {
    if (startShouldThrow) {
      throw startShouldThrow;
    }
    return { runId: "wrun_next_1" };
  }),
  cancelRun: mock(() => Promise.resolve()),
};

mock.module("server-only", () => ({}));
mock.module("@/lib/billing/managed-feature-access-server", () => ({
  getUserManagedFeatureAccess: async () => ({ allowed: true }),
}));

mock.module("@/lib/db/client", () => ({
  db: {
    transaction: async (
      runTx: (tx: {
        select: (fields: Record<string, unknown>) => unknown;
        insert: () => unknown;
        update: () => unknown;
      }) => Promise<unknown>,
    ) =>
      runTx({
        select: (fields) => ({
          from: () => {
            const chain = {
              innerJoin: () => chain,
              where: () => chain,
              limit: () => chain,
              for: async (lock: string) => {
                if ("plan" in fields) {
                  expect(lock).toBe("share");
                  return [
                    {
                      plan: "builder_monthly",
                      billingCycleAnchor: null,
                      isAdmin: false,
                    },
                  ];
                }
                if ("id" in fields) {
                  expect(lock).toBe("share");
                  return [{ id: sessionRecord.id }];
                }
                expect(lock).toBe("update");
                return [
                  {
                    queuedPrompts,
                    activeStreamId: chatRow?.activeStreamId,
                    status: chatRow?.status,
                    sessionId: sessionRecord.id,
                    sessionStatus: sessionRecord.status,
                    ownerId: sessionRecord.userId,
                    kind: sessionRecord.kind,
                    readOnlyGithub: sessionRecord.readOnlyGithub,
                  },
                ];
              },
            };
            return chain;
          },
        }),
        insert: () => ({
          values: (message: { id: string }) => ({
            onConflictDoNothing: () => ({
              returning: async () => {
                if (insertShouldThrow) throw insertShouldThrow;
                insertedMessages.push(message.id);
                return [{ id: message.id }];
              },
            }),
          }),
        }),
        update: () => ({
          set: (patch: { queuedPrompts: QueuedItem[] | null }) => ({
            where: () => {
              queuedPrompts = patch.queuedPrompts;
              return Object.assign(Promise.resolve(), {
                returning: async () => [{ id: chatRow?.id }],
              });
            },
          }),
        }),
      }),
  },
}));

mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  getChatById: async () => chatRow,
  getSessionById: async () => sessionRecord,
  getChatMessages: async () => [],
  createChatMessageIfNotExists: async () => ({ id: "q-1" }),
  isFirstChatMessage: async () => false,
  touchChat: async () => {},
  updateChat: async () => {},
  claimChatActiveStreamId: spies.claimChatActiveStreamId,
  setChatRunStatus: spies.setChatRunStatus,
}));

mock.module("@/lib/billing/credit-ledger", () => ({
  releaseUserBillingTurn: mock(() => Promise.resolve()),
}));

mock.module("workflow/api", () => ({
  start: spies.startWorkflow,
  getRun: () => ({ cancel: spies.cancelRun }),
}));

mock.module("./chat", () => ({
  runAgentWorkflow: async () => {},
}));

const { startNextQueuedWorkflowInternal, startNextQueuedWorkflowStep } =
  await import("./chat-post-finish");

function makeQueuedItem(id: string): QueuedItem {
  return {
    id,
    text: `Prompt ${id}`,
    payload: { text: `Prompt ${id}` },
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

const baseParams = {
  chatId: "chat-1",
  sessionId: "session-1",
  userId: "user-1",
  requestUrl: "http://localhost/api/chat",
  authSession: null,
};

beforeEach(() => {
  queuedPrompts = [makeQueuedItem("q-1"), makeQueuedItem("q-2")];
  chatRow = {
    id: "chat-1",
    sessionId: "session-1",
    status: "completed",
    activeStreamId: null,
  };
  sessionRecord = {
    id: "session-1",
    userId: "user-1",
    status: "running",
    kind: "interactive",
    readOnlyGithub: false,
  };
  automationRun = null;
  claimResult = true;
  startShouldThrow = null;
  insertShouldThrow = null;
  insertedMessages = [];
  for (const spy of Object.values(spies)) {
    spy.mockClear();
  }
});

describe("startNextQueuedWorkflowInternal / startNextQueuedWorkflowStep", () => {
  test("queued automation follow-up keeps sandbox-free mode and never reposts the scheduled run", async () => {
    sessionRecord.kind = "automation";
    automationRun = {
      userId: "user-1",
      sessionId: "session-1",
      executionMode: "sandbox_free",
    };
    expect(await startNextQueuedWorkflowInternal(baseParams)).toEqual({
      started: true,
      runId: "wrun_next_1",
    });
    const args = spies.startWorkflow.mock.calls[0]?.[1] as Array<
      Record<string, unknown>
    >;
    expect(args[0]).toMatchObject({ sandboxFreeOnly: true });
    expect(args[0]?.automationRunId).toBeUndefined();
  });

  test("review history never consumes or launches an old queued prompt", async () => {
    sessionRecord.kind = "pr_review";
    expect(await startNextQueuedWorkflowInternal(baseParams)).toEqual({
      started: false,
    });
    expect(queuedPrompts).toHaveLength(2);
    expect(insertedMessages).toEqual([]);
    expect(spies.startWorkflow).not.toHaveBeenCalled();
  });

  test("a failed queued message insert preserves the queue and never starts inference", async () => {
    insertShouldThrow = new Error("DB down");
    await expect(startNextQueuedWorkflowStep(baseParams)).rejects.toThrow(
      "DB down",
    );
    expect((queuedPrompts ?? []).map((item) => item.id)).toEqual([
      "q-1",
      "q-2",
    ]);
    expect(spies.startWorkflow).not.toHaveBeenCalled();
    insertShouldThrow = null;
    expect(await startNextQueuedWorkflowStep(baseParams)).toEqual({
      started: true,
      runId: "wrun_next_1",
    });
    expect(insertedMessages).toEqual(["q-1"]);
    expect((queuedPrompts ?? []).map((item) => item.id)).toEqual(["q-2"]);
  });

  test("restores dequeued prompt to the front of the queue when claimChatActiveStreamId returns false", async () => {
    claimResult = false;

    const result = await startNextQueuedWorkflowInternal(baseParams);

    expect(result).toEqual({ started: false });
    expect(spies.cancelRun).toHaveBeenCalledTimes(1);
    expect((queuedPrompts ?? []).map((item) => item.id)).toEqual([
      "q-1",
      "q-2",
    ]);
  });

  test("rethrows transient start() errors in startNextQueuedWorkflowStep after restoring prompt without duplicating", async () => {
    startShouldThrow = new Error("Workflow API 503");

    await expect(startNextQueuedWorkflowStep(baseParams)).rejects.toThrow(
      "Workflow API 503",
    );

    expect((queuedPrompts ?? []).map((item) => item.id)).toEqual([
      "q-1",
      "q-2",
    ]);
    expect(spies.setChatRunStatus).toHaveBeenLastCalledWith(
      "chat-1",
      "completed",
      { onlyIfActiveStreamId: null },
    );
  });

  test("does not throw on start() error when called with default best-effort options", async () => {
    startShouldThrow = new Error("Transient failure");

    const result = await startNextQueuedWorkflowInternal(baseParams);

    expect(result).toEqual({ started: false });
    expect((queuedPrompts ?? []).map((item) => item.id)).toEqual([
      "q-1",
      "q-2",
    ]);
  });

  test("skips cancelled chats by default, but allows starting when allowFromCancelled is true", async () => {
    chatRow = {
      id: "chat-1",
      sessionId: "session-1",
      status: "cancelled",
      activeStreamId: null,
    };

    const skipped = await startNextQueuedWorkflowInternal(baseParams);
    expect(skipped).toEqual({ started: false });
    expect(spies.startWorkflow).not.toHaveBeenCalled();

    const started = await startNextQueuedWorkflowInternal({
      ...baseParams,
      allowFromCancelled: true,
    });
    expect(started).toEqual({ started: true, runId: "wrun_next_1" });
    expect(spies.startWorkflow).toHaveBeenCalledTimes(1);
    expect((queuedPrompts ?? []).map((item) => item.id)).toEqual(["q-2"]);
  });

  test("cancels started run and restores prompt if claimChatActiveStreamId throws", async () => {
    spies.claimChatActiveStreamId.mockImplementationOnce(() =>
      Promise.reject(new Error("DB connection reset during claim")),
    );

    await expect(startNextQueuedWorkflowStep(baseParams)).rejects.toThrow(
      "DB connection reset during claim",
    );

    expect(spies.cancelRun).toHaveBeenCalledTimes(1);
    expect((queuedPrompts ?? []).map((item) => item.id)).toEqual([
      "q-1",
      "q-2",
    ]);
  });
});

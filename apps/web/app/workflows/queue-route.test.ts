import { beforeEach, describe, expect, mock, test } from "bun:test";

// ── In-memory chat row + lock-emulating transaction ────────────────

type QueuedPrompt = {
  id: string;
  text: string;
  payload: unknown;
  modelId?: string | null;
  createdAt: string;
};

// The single chat row's queued_prompts column, as the fake tx sees it.
let queuedPrompts: QueuedPrompt[] | null = null;
let consumedMessageRows: Array<{ id: string }> = [];
let inboxRows: Array<{ content: string }> = [];
let failInboxInsert = false;

// When set, the next FOR UPDATE read only resolves once this gate
// resolves -- models a transaction pausing while holding the row lock.
let gateNextSelect: Promise<void> | null = null;

// Serializes transaction callbacks: the fake stands in for Postgres
// row locks, where a transaction's SELECT ... FOR UPDATE blocks every
// other writer on the row until it commits.
let txChain: Promise<unknown> = Promise.resolve();

const spies = {
  transaction: mock(() => {}),
  selectForUpdate: mock((_strength: string) => {}),
  writeQueuedPrompts: mock((_next: QueuedPrompt[] | null) => {}),
};

function makeTx() {
  return {
    select: (fields: Record<string, unknown>) => ({
      from: () => ({
        where: () => ({
          limit: () =>
            Object.assign(Promise.resolve(consumedMessageRows), {
              for: (strength: string) => {
                spies.selectForUpdate(strength);
                if (!("queuedPrompts" in fields))
                  throw new Error("Expected queue row lock");
                const gate = gateNextSelect;
                gateNextSelect = null;
                const row = [
                  {
                    queuedPrompts,
                    activeStreamId: currentChat.activeStreamId,
                    status: currentChat.status,
                  },
                ];
                return gate ? gate.then(() => row) : Promise.resolve(row);
              },
            }),
        }),
      }),
    }),
    update: () => ({
      set: (patch: { queuedPrompts: QueuedPrompt[] | null }) => {
        spies.writeQueuedPrompts(patch.queuedPrompts);
        return {
          where: async () => {
            queuedPrompts = patch.queuedPrompts;
          },
        };
      },
    }),
    insert: () => ({
      values: async (row: { content: string }) => {
        if (failInboxInsert) throw new Error("Inbox insert failed");
        inboxRows.push(row);
      },
    }),
  };
}
type FakeTx = ReturnType<typeof makeTx>;

// ── Module mocks (must appear before the module-under-test import) ──
// This fixture only exercises interactive chats; managed entitlement
// service must not read billing or import its server-only DB dependency.
mock.module("@/lib/billing/managed-feature-access-server", () => ({
  getUserManagedFeatureAccess: async () => {
    throw new Error("Unexpected managed plan read for interactive queue");
  },
}));

mock.module("@/lib/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve([{ queuedPrompts }]),
        }),
      }),
    }),
    transaction: async (runTx: (tx: FakeTx) => Promise<unknown>) => {
      spies.transaction();
      const prev = txChain;
      let release!: () => void;
      txChain = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await prev;
        const beforeQueue = queuedPrompts;
        const beforeInbox = [...inboxRows];
        try {
          return await runTx(makeTx());
        } catch (error) {
          queuedPrompts = beforeQueue;
          inboxRows = beforeInbox;
          throw error;
        }
      } finally {
        release();
      }
    },
  },
}));

let currentChat: {
  id: string;
  status: string;
  activeStreamId: string | null;
} = {
  id: "chat-1",
  status: "running",
  activeStreamId: "wrun_active_1",
};
let verifyRunOutcome: "alive" | "gone" | "unknown" = "alive";
let verifyTerminalStatus: "completed" | "failed" | "cancelled" | undefined =
  undefined;
const startNextQueuedSpy = mock((_params?: unknown) =>
  Promise.resolve({ started: true, runId: "wrun_started_from_post" }),
);
const casClearActiveStreamSpy = mock(
  (_chatId?: unknown, _expected?: unknown, _next?: unknown) =>
    Promise.resolve(true),
);

mock.module("@/app/api/chat/_lib/chat-context", () => ({
  requireAuthenticatedUser: async () => ({ ok: true, userId: "user-1" }),
  requireOwnedChatById: async () => ({
    ok: true,
    sessionRecord: { id: "session-1", userId: "user-1", kind: "interactive" },
    chat: currentChat,
  }),
}));

mock.module("@/lib/db/sessions", () => ({
  getChatById: async () => currentChat,
  compareAndSetChatActiveStreamId: casClearActiveStreamSpy,
  setChatRunStatus: mock(() => Promise.resolve()),
}));

mock.module("@/lib/workflow-run-recovery", () => ({
  verifyRunStateWithStatus: async () => ({
    outcome: verifyRunOutcome,
    terminalStatus: verifyTerminalStatus,
  }),
}));

mock.module("@/app/workflows/chat-post-finish", () => ({
  startNextQueuedWorkflowInternal: startNextQueuedSpy,
}));

mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => null,
}));

const { GET, POST, DELETE, PATCH, PUT } =
  await import("../api/chat/[chatId]/queue/route");

// ── Helpers ────────────────────────────────────────────────────────

function makePrompt(id: string, text = `prompt ${id}`): QueuedPrompt {
  return {
    id,
    text,
    payload: { text },
    modelId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function post(body: unknown): Promise<Response> {
  return POST(
    new Request("http://localhost/api/chat/chat-1/queue", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ chatId: "chat-1" }) },
  );
}

function removeQueued(id: string): Promise<Response> {
  return DELETE(
    new Request(
      `http://localhost/api/chat/chat-1/queue?id=${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
    { params: Promise.resolve({ chatId: "chat-1" }) },
  );
}

function queuedIds(): string[] {
  return (queuedPrompts ?? []).map((p) => p.id);
}

// ── Tests ──────────────────────────────────────────────────────────

beforeEach(() => {
  queuedPrompts = null;
  consumedMessageRows = [];
  inboxRows = [];
  failInboxInsert = false;
  gateNextSelect = null;
  txChain = Promise.resolve();
  currentChat = {
    id: "chat-1",
    status: "running",
    activeStreamId: "wrun_active_1",
  };
  verifyRunOutcome = "alive";
  verifyTerminalStatus = undefined;
  Object.values(spies).forEach((s) => s.mockClear());
  startNextQueuedSpy.mockClear();
  casClearActiveStreamSpy.mockClear();
});

describe("queue route mutations", () => {
  function mutate(
    body: unknown,
    method: "PATCH" | "PUT" = "PATCH",
  ): Promise<Response> {
    const handler = method === "PATCH" ? PATCH : PUT;
    return handler(
      new Request("http://localhost/api/chat/chat-1/queue", {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ chatId: "chat-1" }) },
    );
  }

  test("consumed prompt ID retry does not requeue it", async () => {
    consumedMessageRows = [{ id: "already-consumed" }];
    queuedPrompts = [makePrompt("next")];
    const response = await post({
      id: "already-consumed",
      text: "original",
      payload: { text: "original" },
    });
    expect(response.status).toBe(200);
    expect(queuedIds()).toEqual(["next"]);
  });

  test("stale reorder/legacy whole-list replacement cannot resurrect a departed prompt", async () => {
    queuedPrompts = [makePrompt("b"), makePrompt("new")];
    const response = await mutate({
      op: "reorder",
      expectedIds: ["a", "b"],
      orderedIds: ["b", "a"],
    });
    expect(response.status).toBe(409);
    const legacy = await mutate({ queued: [makePrompt("a")] }, "PUT");
    expect(legacy.status).toBe(409);
    expect(queuedIds()).toEqual(["b", "new"]);
  });

  test("steering commits inbox insertion and removal together; failed insert retains queue", async () => {
    queuedPrompts = [makePrompt("a"), makePrompt("b")];
    const body = { op: "steer", id: "a", expectedText: "prompt a" };
    failInboxInsert = true;
    await expect(mutate(body)).rejects.toThrow("Inbox insert failed");
    expect(queuedIds()).toEqual(["a", "b"]);
    expect(inboxRows).toHaveLength(0);
    failInboxInsert = false;
    expect((await mutate(body)).status).toBe(200);
    expect(queuedIds()).toEqual(["b"]);
    expect(inboxRows).toEqual([
      expect.objectContaining({ content: "prompt a" }),
    ]);
    expect((await mutate(body)).status).toBe(409);
    expect(inboxRows).toHaveLength(1);
  });

  test("enqueue rejects with 409 when the queue is already full", async () => {
    queuedPrompts = Array.from({ length: 20 }, (_, i) => makePrompt(`p-${i}`));
    const before = queuedIds();

    const response = await post({
      text: "one too many",
      payload: { text: "one too many" },
    });

    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("Queue is full (20 messages)");
    // The rejected POST must not change the list it found under the lock.
    expect(queuedIds()).toEqual(before);
  });

  test("DELETE removes only the requested id", async () => {
    queuedPrompts = [makePrompt("a"), makePrompt("b"), makePrompt("c")];

    const response = await removeQueued("b");

    expect(response.status).toBe(200);
    const body = (await response.json()) as { queued: QueuedPrompt[] };
    expect(body.queued.map((p) => p.id)).toEqual(["a", "c"]);
    expect(queuedIds()).toEqual(["a", "c"]);
  });

  test("enqueue-while-locked appends after the lock holder", async () => {
    let releaseLock!: () => void;
    const lockGate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    // First POST enters its transaction and pauses holding the row lock
    // (its FOR UPDATE read only resolves when the gate opens).
    gateNextSelect = lockGate;
    const first = post({ id: "a", text: "a", payload: { text: "a" } });

    // Wait until the first POST has actually entered its transaction.
    for (let i = 0; i < 100 && spies.transaction.mock.calls.length === 0; i++) {
      await Promise.resolve();
    }
    expect(spies.transaction).toHaveBeenCalledTimes(1);

    // Second POST arrives while the first still holds the lock.
    const second = post({ id: "b", text: "b", payload: { text: "b" } });
    releaseLock();

    const [firstResponse, secondResponse] = await Promise.all([first, second]);
    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);

    // The locked read-modify-write serialized the enqueues: both survive,
    // in lock-acquisition order -- a lost update would leave only ["b"].
    expect(queuedIds()).toEqual(["a", "b"]);
    const writes = spies.writeQueuedPrompts.mock.calls.map((call) =>
      (call[0] as QueuedPrompt[]).map((p) => p.id),
    );
    expect(writes).toEqual([["a"], ["a", "b"]]);
    expect(spies.selectForUpdate).toHaveBeenCalledTimes(2);
    const strengths = spies.selectForUpdate.mock.calls.map(
      (call) => call[0] as string,
    );
    expect(strengths.every((strength) => strength === "update")).toBe(true);
  });

  test("GET reports hasActiveStream so clients can detect chained runs", async () => {
    queuedPrompts = [makePrompt("q1")];
    currentChat = {
      id: "chat-1",
      status: "running",
      activeStreamId: "wrun_next_1",
    };

    const res = await GET(
      new Request("http://localhost/api/chat/chat-1/queue"),
      { params: Promise.resolve({ chatId: "chat-1" }) },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      queued: QueuedPrompt[];
      hasActiveStream: boolean;
    };
    expect(body.hasActiveStream).toBe(true);
    expect(body.queued.map((p) => p.id)).toEqual(["q1"]);
  });

  test("POST starts queued workflow when chat was previously cancelled and idle", async () => {
    currentChat = {
      id: "chat-1",
      status: "cancelled",
      activeStreamId: null,
    };

    const res = await post({
      id: "after-cancel",
      text: "run after stop",
      payload: { text: "run after stop" },
    });
    expect(res.status).toBe(200);
    expect(startNextQueuedSpy).toHaveBeenCalledTimes(1);
    expect(startNextQueuedSpy.mock.calls[0]?.[0]).toMatchObject({
      chatId: "chat-1",
      allowFromCancelled: true,
    });
  });

  test("POST clears stale gone activeStreamId and starts the queued workflow", async () => {
    currentChat = {
      id: "chat-1",
      status: "running",
      activeStreamId: "wrun_dead_1",
    };
    verifyRunOutcome = "gone";
    verifyTerminalStatus = "failed";

    const res = await post({
      id: "after-stale",
      text: "recover stale run",
      payload: { text: "recover stale run" },
    });
    expect(res.status).toBe(200);
    expect(casClearActiveStreamSpy).toHaveBeenCalledWith(
      "chat-1",
      "wrun_dead_1",
      null,
    );
    expect(startNextQueuedSpy).toHaveBeenCalledTimes(1);
  });
});

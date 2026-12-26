import { beforeEach, describe, expect, mock, test } from "bun:test";
import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect, type PgTable } from "drizzle-orm/pg-core";

const dialect = new PgDialect();
const workflowPredicates: ReturnType<PgDialect["sqlToQuery"]>[] = [];
const chatPredicates: ReturnType<PgDialect["sqlToQuery"]>[] = [];

let signedIn = true;
let isAdmin = false;
let rateCapped = false;
let existing = 0;
let transactionTail: Promise<unknown> = Promise.resolve();
let lockCount = 0;
let dbReads = 0;
const inserts: Array<Record<string, unknown>> = [];
const sessions = [
  { id: "session-owned", userId: "user-owner" },
  { id: "session-other", userId: "user-other" },
  { id: "session-second", userId: "user-owner" },
];
const chats = [
  {
    id: "chat-owned",
    sessionId: "session-owned",
    activeStreamId: "wrun_current",
  },
  {
    id: "chat-other",
    sessionId: "session-other",
    activeStreamId: "wrun_other",
  },
  { id: "chat-second", sessionId: "session-second", activeStreamId: null },
];
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () =>
    signedIn ? { user: { id: "user-owner" } } : null,
}));
mock.module("@/lib/db/sessions", () => ({
  getSessionById: async (id: string) =>
    sessions.find((session) => session.id === id),
  getChatById: async (id: string) => chats.find((chat) => chat.id === id),
}));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => isAdmin }));
mock.module("@/lib/rate-limit", () => ({
  rateLimitKey: (parts: string[]) => parts.join(":"),
  checkRateLimit: async () =>
    rateCapped
      ? Response.json({ error: "rate limited" }, { status: 429 })
      : null,
}));
const adapter = {
  select: () => ({
    from: (table: PgTable) => ({
      where: (clause: SQL) => {
        dbReads++;
        const name = getTableName(table);
        const query = dialect.sqlToQuery(clause);
        if (name === "workflow_runs") workflowPredicates.push(query);
        if (name === "chats") chatPredicates.push(query);
        const result =
          name === "chat_diagnostic_events"
            ? [{ total: existing + inserts.length }]
            : name === "chats"
              ? [chats[0]]
              : name === "workflow_runs"
                ? [{ id: "wrun_previous" }]
                : [];
        return Object.assign(Promise.resolve(result), {
          for: async (kind: string) => {
            expect(kind).toBe("update");
            expect(name).toBe("chats");
            lockCount++;
            return result;
          },
        });
      },
    }),
  }),
  insert: () => ({
    values: async (data: Record<string, unknown>) => {
      inserts.push(data);
    },
  }),
};
mock.module("@/lib/db/client", () => ({
  db: {
    ...adapter,
    transaction: async <T>(work: (tx: typeof adapter) => Promise<T>) => {
      const prior = transactionTail;
      const next = Promise.withResolvers<undefined>();
      transactionTail = next.promise;
      await prior;
      try {
        return await work(adapter);
      } finally {
        next.resolve(undefined);
      }
    },
  },
}));

const { POST } = await import("./route");
const legitimate = {
  eventType: "stream-divergence",
  workflowRunId: "wrun_current",
  details: {
    reason: "run-id-changed",
    serverUpdatedAt: "2026-12-26T11:00:00.000Z",
    clientRunId: "wrun_previous",
    serverRunId: "wrun_current",
    lastChunkAgeMs: null,
    lastUiChunkAgeMs: 3500,
    isVisibilityRecovery: true,
  },
};
function request(value: unknown = legitimate) {
  return new Request("https://fixture.invalid/diagnostics", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(value),
  });
}
function context(sessionId = "session-owned", chatId = "chat-owned") {
  return { params: Promise.resolve({ sessionId, chatId }) };
}
beforeEach(() => {
  signedIn = true;
  isAdmin = false;
  workflowPredicates.length = 0;
  chatPredicates.length = 0;
  rateCapped = false;
  existing = 0;
  lockCount = 0;
  dbReads = 0;
  inserts.length = 0;
  transactionTail = Promise.resolve();
});

describe("diagnostics ingestion authorization and data minimization", () => {
  test("anonymous caller does not read or insert", async () => {
    signedIn = false;
    expect((await POST(request(), context())).status).toBe(401);
    expect(dbReads).toBe(0);
    expect(inserts).toHaveLength(0);
  });
  test("authenticated caller cannot publish into another account's chat", async () => {
    expect(
      (await POST(request(), context("session-other", "chat-other"))).status,
    ).toBe(403);
    expect(inserts).toHaveLength(0);
    expect(dbReads).toBe(0);
  });
  test("own session paired with another chat or nonexistent chat is rejected", async () => {
    expect(
      (await POST(request(), context("session-owned", "chat-second"))).status,
    ).toBe(404);
    expect(
      (await POST(request(), context("session-owned", "chat-other"))).status,
    ).toBe(404);
    expect(
      (await POST(request(), context("session-owned", "chat-unknown"))).status,
    ).toBe(404);
    expect(inserts).toHaveLength(0);
  });
  test("reject arbitrary content, unknown reason, invalid timestamp and unbounded numeric data", async () => {
    for (const details of [
      { ...legitimate.details, secret: "fake-private-text" },
      { ...legitimate.details, reason: "fake-private-text" },
      { ...legitimate.details, serverUpdatedAt: "fake-private-text" },
      { ...legitimate.details, lastChunkAgeMs: -1 },
      { ...legitimate.details, lastUiChunkAgeMs: 10 ** 12 },
    ]) {
      expect(
        (await POST(request({ ...legitimate, details }), context())).status,
      ).toBe(400);
    }
    expect(inserts).toHaveLength(0);
  });
  test("oversized body cannot reach a DB insert", async () => {
    expect(
      (
        await POST(
          request({ ...legitimate, details: { message: "x".repeat(20_000) } }),
          context(),
        )
      ).status,
    ).toBe(413);
    expect(inserts).toHaveLength(0);
  });
  test("preserves legitimate divergence and removes unverified workflow IDs", async () => {
    expect((await POST(request(), context())).status).toBe(200);
    expect(inserts[0]).toMatchObject({
      userId: "user-owner",
      sessionId: "session-owned",
      chatId: "chat-owned",
      workflowRunId: "wrun_current",
      eventType: "stream-divergence",
      detailsJson: legitimate.details,
    });
    const forged = {
      ...legitimate,
      workflowRunId: "wrun_other",
      details: {
        ...legitimate.details,
        clientRunId: "wrun_other",
        serverRunId: "wrun_fake",
      },
    };
    expect((await POST(request(forged), context())).status).toBe(200);
    expect(inserts[1]).toMatchObject({
      workflowRunId: null,
      detailsJson: {
        clientRunId: null,
        serverRunId: null,
        reason: "run-id-changed",
      },
    });
  });
  test("server-side chat cap remains exact under parallel requests, with a lock before count", async () => {
    const responses = await Promise.all(
      Array.from({ length: 24 }, () => POST(request(), context())),
    );
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(inserts).toHaveLength(20);
    expect(lockCount).toBe(24);
    expect(
      (await Promise.all(responses.map((r) => r.json()))).filter(
        (r) => r.dropped === "rate-capped",
      ),
    ).toHaveLength(4);
  });
  test("per-user rate cap prevents DB reads", async () => {
    rateCapped = true;
    expect((await POST(request(), context())).status).toBe(429);
    expect(dbReads).toBe(0);
    expect(inserts).toHaveLength(0);
  });
});

test("existing diagnostic event families accept only bounded typed action metadata", async () => {
  for (const [eventType, details] of [
    [
      "stream-reconnect",
      { reason: "transport-error", strategy: "reconnect", automatic: true },
    ],
    [
      "message-rollback",
      {
        reason: "checkpoint-regression",
        localMessageCount: 5,
        serverMessageCount: 8,
      },
    ],
    [
      "snapshot-reconcile",
      {
        reason: "visibility-recovery",
        applied: true,
        localMessageCount: 3,
        serverMessageCount: 4,
      },
    ],
    ["stream-error", { reason: "decode-error", recoverable: true }],
  ] as const) {
    expect(
      (await POST(request({ eventType, details }), context())).status,
    ).toBe(200);
    expect(inserts.at(-1)).toMatchObject({ eventType, detailsJson: details });
    expect(
      (
        await POST(
          request({
            eventType,
            details: { ...details, message: "private payload" },
          }),
          context(),
        )
      ).status,
    ).toBe(400);
  }
  expect(
    (
      await POST(
        request({
          eventType: "stream-error",
          details: { reason: "checkpoint-regression" },
        }),
        context(),
      )
    ).status,
  ).toBe(400);
  expect(inserts).toHaveLength(4);
});

test("workflow-run lookup is fenced by actual chat, session and owner SQL predicates", async () => {
  await POST(request(), context());
  expect(chatPredicates[0]?.params).toEqual(["chat-owned", "session-owned"]);
  expect(chatPredicates[0]?.sql).toContain('"chats"."session_id"');
  expect(workflowPredicates[0]?.params).toEqual([
    "wrun_previous",
    "chat-owned",
    "session-owned",
    "user-owner",
  ]);
  for (const column of ["chat_id", "session_id", "user_id"]) {
    expect(workflowPredicates[0]?.sql).toContain(`"workflow_runs"."${column}"`);
  }
});
test("admin read permission does not authorize submitting another owner's client diagnostic", async () => {
  isAdmin = true;
  expect(
    (await POST(request(), context("session-other", "chat-other"))).status,
  ).toBe(403);
  expect(inserts).toHaveLength(0);
});

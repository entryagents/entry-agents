import { beforeEach, expect, mock, test } from "bun:test";
import { getTableName, type SQL } from "drizzle-orm";
import { type PgTable, PgDialect } from "drizzle-orm/pg-core";

let owner: {
  activeStreamId: string | null;
  lastSettledStreamId: string | null;
  status: string;
};
let message: {
  id: string;
  chatId: string;
  role: "assistant";
  parts: unknown;
  metadata?: unknown;
};
const actions: string[] = [];
let chatPatch: Record<string, unknown> | undefined;
let chatWhere: SQL | undefined;
const dialect = new PgDialect();

const tx = {
  select: () => ({
    from: (table: PgTable) => ({
      where: () => ({
        for: async (lock: string) => {
          actions.push(`lock:${getTableName(table)}:${lock}`);
          return [owner];
        },
      }),
    }),
  }),
  insert: () => ({
    values: () => ({
      onConflictDoNothing: () => ({
        returning: async () => {
          actions.push("insert");
          return [];
        },
      }),
    }),
  }),
  query: {
    chatMessages: { findFirst: async () => message },
  },
  update: (table: PgTable) => ({
    set: (patch: Record<string, unknown>) => ({
      where: (where: SQL) => ({
        returning: async () => {
          const name = getTableName(table);
          actions.push(`update:${name}`);
          if (name === "chat_messages") {
            message = { ...message, ...patch };
            return [message];
          }
          chatPatch = patch;
          chatWhere = where;
          if (patch.activeStreamId === null) owner.activeStreamId = null;
          return [{ id: "chat" }];
        },
      }),
    }),
  }),
};
mock.module("./client", () => ({
  db: {
    ...tx,
    transaction: async <T>(work: (adapter: typeof tx) => Promise<T>) =>
      work(tx),
  },
}));
const {
  upsertChatMessageScoped,
  upsertChatMessageAndClearActiveStream,
  compareAndSetChatActiveStreamId,
} = await import("./sessions");

beforeEach(() => {
  owner = {
    activeStreamId: "new-run",
    lastSettledStreamId: null,
    status: "running",
  };
  message = {
    id: "assistant",
    chatId: "chat",
    role: "assistant",
    parts: [{ type: "text", text: "Newer durable text" }],
  };
  actions.length = 0;
  chatPatch = undefined;
  chatWhere = undefined;
});

const stale = {
  id: "assistant",
  chatId: "chat",
  role: "assistant" as const,
  parts: [{ type: "text", text: "Stale text" }],
};

test("stale final and checkpoint both refuse payload mutation before INSERT or UPDATE", async () => {
  expect(
    await upsertChatMessageAndClearActiveStream(stale, "old-run", {
      finalizeStatus: "completed",
    }),
  ).toEqual({ status: "conflict" });
  expect(
    await upsertChatMessageScoped(stale, { workflowRunId: "old-run" }),
  ).toEqual({ status: "conflict" });
  expect(actions).toEqual(["lock:chats:update", "lock:chats:update"]);
  expect(message.parts).toEqual([{ type: "text", text: "Newer durable text" }]);
});

test("matching owner commits terminal stream pointer with message and replay cannot replace it", async () => {
  const completed = {
    ...stale,
    parts: [{ type: "text", text: "Authoritative answer" }],
  };
  expect(
    await upsertChatMessageAndClearActiveStream(completed, "new-run", {
      finalizeStatus: "completed",
    }),
  ).toMatchObject({ chatFinalized: true });
  expect(actions).toEqual([
    "lock:chats:update",
    "insert",
    "update:chat_messages",
    "update:chats",
  ]);
  expect(chatPatch).toMatchObject({
    activeStreamId: null,
    lastSettledStreamId: "new-run",
    status: "completed",
  });
  expect(
    dialect.sqlToQuery(chatPatch?.assistantCheckpointRevision as SQL).sql,
  ).toContain('"chats"."assistant_checkpoint_revision" + 1');
  owner.status = "completed";
  owner.lastSettledStreamId = "new-run";
  actions.length = 0;
  expect(
    await upsertChatMessageAndClearActiveStream(stale, "new-run", {
      finalizeStatus: "completed",
    }),
  ).toMatchObject({ chatFinalized: true, message: completed });
  expect(actions).toEqual(["lock:chats:update"]);
});

test("atomic fallback clear writes status under same ownership SQL fence", async () => {
  expect(
    await compareAndSetChatActiveStreamId("chat", "new-run", null, {
      failIfActive: true,
    }),
  ).toBe(true);
  expect(chatPatch).toMatchObject({
    activeStreamId: null,
    lastSettledStreamId: "new-run",
  });
  expect(dialect.sqlToQuery(chatPatch?.status as SQL).sql).toContain(
    "then 'failed' else",
  );
  expect(dialect.sqlToQuery(chatWhere!).params).toEqual(["chat", "new-run"]);
  expect(actions).toEqual(["update:chats"]);
});

test("checkpoint revision advances for changed assistant payload, not identical retry", async () => {
  const current = {
    ...stale,
    parts: [{ type: "text", text: "Newer durable text" }],
  };
  expect(
    await upsertChatMessageScoped(current, { workflowRunId: "new-run" }),
  ).toMatchObject({ status: "updated" });
  expect(actions).toEqual(["lock:chats:update", "insert"]);
  expect(chatPatch).toBeUndefined();
  actions.length = 0;
  expect(
    await upsertChatMessageScoped(
      { ...current, parts: [{ type: "text", text: "Changed checkpoint" }] },
      { workflowRunId: "new-run" },
    ),
  ).toMatchObject({ status: "updated" });
  expect(actions).toEqual([
    "lock:chats:update",
    "insert",
    "update:chat_messages",
    "update:chats",
  ]);
  expect(
    dialect.sqlToQuery(chatPatch?.assistantCheckpointRevision as SQL).sql,
  ).toContain('"chats"."assistant_checkpoint_revision" + 1');
});
test("unchanged final clears owned stream but does not advance checkpoint revision", async () => {
  const current = {
    ...stale,
    parts: [{ type: "text", text: "Newer durable text" }],
  };
  expect(
    await upsertChatMessageAndClearActiveStream(current, "new-run", {
      finalizeStatus: "completed",
    }),
  ).toMatchObject({ chatFinalized: true });
  expect(actions).toEqual(["lock:chats:update", "insert", "update:chats"]);
  expect(chatPatch?.assistantCheckpointRevision).toBeUndefined();
});

test("stop checkpoint preserves durable text prefix and terminal tool result", async () => {
  const terminal = {
    type: "tool-bash",
    toolCallId: "call",
    state: "output-available",
    output: "ok",
  };
  message.parts = [{ type: "text", text: "Newer durable text" }, terminal];
  await upsertChatMessageScoped(
    {
      ...stale,
      parts: [
        { type: "text", text: "Newer" },
        {
          type: "tool-bash",
          toolCallId: "call",
          state: "input-available",
          input: { command: "test" },
        },
      ],
    },
    { workflowRunId: "new-run", preserveCheckpointProgress: true },
  );
  expect(message.parts).toEqual([
    { type: "text", text: "Newer durable text" },
    terminal,
  ]);
  expect(chatPatch).toBeUndefined();
});

test("stop checkpoint extends aligned text and accepts valid newer tool output without erasing durable tail", async () => {
  const pending = {
    type: "tool-bash",
    toolCallId: "call",
    state: "input-available",
    input: { command: "test" },
  };
  const finished = { ...pending, state: "output-available", output: "ok" };
  const tail = { type: "text", text: "Durable tail" };
  message.parts = [{ type: "text", text: "Start" }, pending, tail];
  await upsertChatMessageScoped(
    {
      ...stale,
      parts: [{ type: "text", text: "Start and more" }, finished],
    },
    { workflowRunId: "new-run", preserveCheckpointProgress: true },
  );
  expect(message.parts).toEqual([
    { type: "text", text: "Start and more" },
    finished,
    tail,
  ]);
});

test("stop checkpoint cannot splice incompatible text into durable history", async () => {
  message.parts = [{ type: "text", text: "Saved answer" }];
  await upsertChatMessageScoped(
    {
      ...stale,
      parts: [
        { type: "text", text: "Different answer" },
        { type: "text", text: "Extra" },
      ],
    },
    { workflowRunId: "new-run", preserveCheckpointProgress: true },
  );
  expect(message.parts).toEqual([{ type: "text", text: "Saved answer" }]);
});

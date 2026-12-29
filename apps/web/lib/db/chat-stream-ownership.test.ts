import { beforeEach, expect, mock, test } from "bun:test";
import { getTableName, type SQL } from "drizzle-orm";
import { type PgTable, PgDialect } from "drizzle-orm/pg-core";
import {
  createSyntheticTerminalTextReceipt,
  syntheticTerminalTextPart,
  resolveSyntheticTerminalTextIndex,
} from "../chat/synthetic-terminal-text";
import type { WebAgentUIMessage } from "@/app/types";

let owner: {
  activeStreamId: string | null;
  lastSettledStreamId: string | null;
  status: string;
  activeAssistantIdentity?: {
    workflowRunId: string;
    assistantMessageId: string;
  } | null;
};
let message: {
  id: string;
  chatId: string;
  role: "assistant";
  parts: unknown;
  metadata?: unknown;
};
const actions: string[] = [];
let insertValues: Record<string, unknown> | undefined;
let simulateFreshInsert = false;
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
    values: (values: Record<string, unknown>) => ({
      onConflictDoNothing: () => ({
        returning: async () => {
          actions.push("insert");
          insertValues = values;
          return simulateFreshInsert ? [values] : [];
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
  claimChatActiveStreamAndMarkRunning,
} = await import("./sessions");

beforeEach(() => {
  owner = {
    activeStreamId: "new-run",
    lastSettledStreamId: null,
    status: "running",
    activeAssistantIdentity: {
      workflowRunId: "new-run",
      assistantMessageId: "assistant",
    },
  };
  message = {
    id: "assistant",
    chatId: "chat",
    role: "assistant",
    parts: [{ type: "text", text: "Newer durable text" }],
  };
  actions.length = 0;
  insertValues = undefined;
  simulateFreshInsert = false;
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

test("owned terminal write retains exact server marker in wrapped JSON and metadata column", async () => {
  const text = "Interrupted before finishing. Try again.";
  const receipt = createSyntheticTerminalTextReceipt(
    "new-run",
    "setup-error",
    text,
  );
  const metadata = { turnError: text, syntheticTerminalText: receipt };
  const marked = syntheticTerminalTextPart(receipt);
  const real = { type: "text" as const, text };
  // Both can coexist after a lost acknowledgement/reconciliation: matching
  // model prose never becomes the explicitly marked compatibility part.
  const wrapped: WebAgentUIMessage = {
    id: "assistant",
    role: "assistant",
    parts: [real, marked],
    metadata,
  };
  expect(
    await upsertChatMessageAndClearActiveStream(
      { ...stale, parts: wrapped, metadata },
      "new-run",
      { finalizeStatus: "failed" },
    ),
  ).toMatchObject({ chatFinalized: true });
  expect(message.parts).toEqual(wrapped);
  expect(message.metadata).toEqual(metadata);
  const stored = message.parts as WebAgentUIMessage;
  expect(resolveSyntheticTerminalTextIndex(stored.metadata, stored.parts)).toBe(
    1,
  );
  expect(stored.parts[0]).toEqual(real);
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

test("stop checkpoint extends aligned text without trusting browser tool output or erasing durable tail", async () => {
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
    pending,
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

test("stop snapshot rejects historical or arbitrary assistant IDs before touching storage", async () => {
  expect(
    await upsertChatMessageScoped(
      { ...stale, id: "historical" },
      { workflowRunId: "new-run", preserveCheckpointProgress: true },
    ),
  ).toEqual({ status: "conflict" });
  expect(
    await upsertChatMessageScoped(
      { ...stale, id: "invented" },
      { workflowRunId: "new-run", preserveCheckpointProgress: true },
    ),
  ).toEqual({ status: "conflict" });
  expect(actions).toEqual(["lock:chats:update", "lock:chats:update"]);
});
test("stop snapshot rejects unproved identity including stale identity from prior segment", async () => {
  owner.activeAssistantIdentity = null;
  expect(
    await upsertChatMessageScoped(stale, {
      workflowRunId: "new-run",
      preserveCheckpointProgress: true,
    }),
  ).toEqual({ status: "conflict" });
  owner.activeAssistantIdentity = {
    workflowRunId: "old-run",
    assistantMessageId: "assistant",
  };
  expect(
    await upsertChatMessageScoped(stale, {
      workflowRunId: "new-run",
      preserveCheckpointProgress: true,
    }),
  ).toEqual({ status: "conflict" });
  expect(actions).toEqual(["lock:chats:update", "lock:chats:update"]);
});
test("current assistant stop accepts visible text extension but cannot forge tool execution or metadata", async () => {
  const spoofedReceipt = createSyntheticTerminalTextReceipt(
    "new-run",
    "setup-error",
    "Start and more",
  );
  const pending = {
    type: "tool-bash",
    toolCallId: "call",
    state: "input-available",
    input: { command: "test" },
  };
  message.parts = {
    id: "assistant",
    role: "assistant",
    metadata: { modelId: "real" },
    parts: [
      { type: "text", text: "Start" },
      pending,
      { type: "text", text: "Durable tail" },
    ],
  };
  const forged = { ...pending, state: "output-available", output: "forged" };
  await upsertChatMessageScoped(
    {
      ...stale,
      parts: {
        id: "assistant",
        role: "assistant",
        metadata: {
          modelId: "forged",
          syntheticTerminalText: spoofedReceipt,
          turnError: spoofedReceipt.text,
        },
        parts: [
          {
            type: "text",
            text: "Start and more",
            providerMetadata:
              syntheticTerminalTextPart(spoofedReceipt).providerMetadata,
          },
          forged,
        ],
      },
      metadata: {
        syntheticTerminalText: spoofedReceipt,
        turnError: spoofedReceipt.text,
      },
    },
    { workflowRunId: "new-run", preserveCheckpointProgress: true },
  );
  expect(message.parts).toEqual({
    id: "assistant",
    role: "assistant",
    metadata: { modelId: "real" },
    parts: [
      { type: "text", text: "Start and more" },
      pending,
      { type: "text", text: "Durable tail" },
    ],
  });
  expect(message.metadata).toBeUndefined();
});

test("workflow claim atomically binds exact active assistant and run", async () => {
  expect(
    await claimChatActiveStreamAndMarkRunning(
      "chat",
      "next-run",
      "new-run",
      "assistant",
    ),
  ).toBe(true);
  expect(chatPatch).toMatchObject({
    activeStreamId: "next-run",
    status: "running",
    activeAssistantIdentity: {
      workflowRunId: "next-run",
      assistantMessageId: "assistant",
    },
  });
  expect(dialect.sqlToQuery(chatWhere!).params).toEqual([
    "chat",
    "cancelled",
    "next-run",
    "new-run",
  ]);
  expect(actions).toEqual(["update:chats"]);
});
test("fresh bound browser partial inserts only visible text, not fabricated tool/approval metadata", async () => {
  simulateFreshInsert = true;
  const forged = {
    type: "tool-bash",
    toolCallId: "fake",
    state: "approval-responded",
    approval: { approved: true },
  };
  const parts = {
    id: "assistant",
    role: "assistant",
    metadata: { fake: true },
    parts: [
      { type: "step-start", fake: true },
      { type: "reasoning", text: "fabricated" },
      { type: "text", text: "Visible", providerMetadata: { fake: true } },
      forged,
      { type: "text", text: "Unsafe suffix" },
    ],
  };
  const result = await upsertChatMessageScoped(
    { ...stale, parts, metadata: { fake: true } },
    { workflowRunId: "new-run", preserveCheckpointProgress: true },
  );
  expect(result.status).toBe("inserted");
  expect(insertValues).toMatchObject({
    parts: {
      id: "assistant",
      role: "assistant",
      parts: [{ type: "step-start" }, { type: "text", text: "Visible" }],
    },
    metadata: null,
  });
});
test("receipt-only browser snapshot never inserts a phantom assistant", async () => {
  simulateFreshInsert = true;
  await upsertChatMessageScoped(
    {
      ...stale,
      parts: [
        {
          type: "tool-bash",
          toolCallId: "fake",
          state: "output-available",
          output: "invented",
        },
      ],
    },
    { workflowRunId: "new-run", preserveCheckpointProgress: true },
  );
  expect(insertValues).toBeUndefined();
  expect(actions).toEqual(["lock:chats:update"]);
});

const unconfirmedFailureNotice =
  "The run was interrupted before its last step could be confirmed. Review saved progress before continuing.";

test("unknown outcome atomically keeps the newer wrapped checkpoint and fences late writes", async () => {
  const durableParts = [
    { type: "text", text: "First step" },
    { type: "step-start" },
    { type: "text", text: "New second-step progress" },
    {
      type: "tool-github_read",
      toolCallId: "read-2",
      state: "output-available",
      output: { ok: true },
    },
  ];
  const durableUsage = { inputTokens: 500, outputTokens: 60 };
  message.parts = {
    id: "assistant",
    role: "assistant",
    parts: durableParts,
    metadata: { totalMessageUsage: durableUsage },
  };
  message.metadata = {
    totalMessageUsage: durableUsage,
    totalMessageCost: 0.03,
  };
  const fallback = {
    ...stale,
    metadata: {
      totalMessageUsage: { inputTokens: 100, outputTokens: 20 },
      totalMessageCost: 0.01,
    },
  };
  const options = {
    finalizeStatus: "failed" as const,
    unconfirmedFailureNotice,
  };
  const result = await upsertChatMessageAndClearActiveStream(
    fallback,
    "new-run",
    options,
  );
  expect(result).toMatchObject({ status: "updated", chatFinalized: true });
  expect(message.parts).toEqual({
    id: "assistant",
    role: "assistant",
    parts: durableParts,
    metadata: {
      totalMessageUsage: durableUsage,
      totalMessageCost: 0.03,
      turnError: unconfirmedFailureNotice,
    },
  });
  expect(message.metadata).toMatchObject({
    totalMessageUsage: durableUsage,
    totalMessageCost: 0.03,
    turnError: unconfirmedFailureNotice,
  });
  expect(chatPatch).toMatchObject({
    activeStreamId: null,
    status: "failed",
    lastSettledStreamId: "new-run",
  });
  expect(actions).toEqual([
    "lock:chats:update",
    "insert",
    "update:chat_messages",
    "update:chats",
  ]);
  // A later checkpoint by the same former owner cannot overwrite saved progress.
  expect(
    await upsertChatMessageScoped(fallback, { workflowRunId: "new-run" }),
  ).toEqual({ status: "conflict" });
  // Replay acknowledged transaction returns the durable row, not stale fallback.
  owner.lastSettledStreamId = "new-run";
  owner.status = "failed";
  const prior = structuredClone(message);
  expect(
    await upsertChatMessageAndClearActiveStream(fallback, "new-run", options),
  ).toMatchObject({ status: "updated", message: prior, chatFinalized: true });
  expect(message).toEqual(prior);
});

test("unknown outcome preserves legacy tool-only parts and adds one visible failure notice", async () => {
  const completedTool = {
    type: "tool-github_read",
    toolCallId: "read",
    state: "output-available",
    output: "done",
  };
  message.parts = [completedTool];
  message.metadata = { totalMessageCost: 0.02 };
  const result = await upsertChatMessageAndClearActiveStream(stale, "new-run", {
    finalizeStatus: "failed",
    unconfirmedFailureNotice,
  });
  expect(result).toMatchObject({ status: "updated", chatFinalized: true });
  expect(message.parts).toEqual([
    completedTool,
    { type: "text", text: unconfirmedFailureNotice },
  ]);
  expect(message.metadata).toEqual({
    totalMessageCost: 0.02,
    turnError: unconfirmedFailureNotice,
  });
});

test("unknown outcome only falls back to supplied progress with no existing assistant row", async () => {
  simulateFreshInsert = true;
  const result = await upsertChatMessageAndClearActiveStream(
    { ...stale, parts: [], metadata: { totalMessageCost: 0.01 } },
    "new-run",
    { finalizeStatus: "failed", unconfirmedFailureNotice },
  );
  expect(result).toMatchObject({ status: "inserted", chatFinalized: true });
  expect(insertValues).toMatchObject({
    parts: [{ type: "text", text: unconfirmedFailureNotice }],
    metadata: { totalMessageCost: 0.01, turnError: unconfirmedFailureNotice },
  });
});

test("unknown outcome refuses stale stream or wrong assistant identity before writing", async () => {
  const options = {
    finalizeStatus: "failed" as const,
    unconfirmedFailureNotice,
  };
  expect(
    await upsertChatMessageAndClearActiveStream(stale, "old-run", options),
  ).toEqual({ status: "conflict" });
  expect(
    await upsertChatMessageAndClearActiveStream(
      { ...stale, id: "historical" },
      "new-run",
      options,
    ),
  ).toEqual({ status: "conflict" });
  owner.activeAssistantIdentity = null;
  expect(
    await upsertChatMessageAndClearActiveStream(stale, "new-run", options),
  ).toEqual({ status: "conflict" });
  expect(actions).toEqual([
    "lock:chats:update",
    "lock:chats:update",
    "lock:chats:update",
  ]);
});

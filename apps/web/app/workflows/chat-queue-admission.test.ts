import { beforeEach, expect, mock, test } from "bun:test";
import { getTableName, type Table } from "drizzle-orm";

mock.module("server-only", () => ({}));
type Row = Record<string, unknown>;
const savedHead = {
  id: "head",
  text: "Continue the task",
  payload: { text: "Continue the task" },
};
let queue: Row[];
let persisted: Row[];
let plan: string;
let anchor: Date | null;
let admin: boolean;
let failBillingRead: boolean;
let failQueueRestore: boolean;
let failWorkflowStart: boolean;
let calls: string[];
let externalAdmissionReads: number;
let startedMessages: Row[];

mock.module("@/lib/billing/managed-feature-access-server", () => ({
  // This is the initial preflight; the authoritative admission happens in the
  // real dequeue transaction. Any extra post-pop read would fail in fixture.
  getUserManagedFeatureAccess: async () => {
    externalAdmissionReads++;
    if (externalAdmissionReads > 1)
      throw new Error("Former post-pop billing probe unavailable");
    return { allowed: true };
  },
}));
mock.module("@/lib/chat/follow-up-constraints", () => ({
  resolveFollowUpConstraints: async () => ({ sandboxFreeOnly: true }),
}));
const realSessions = await import("@/lib/db/sessions");
mock.module("@/lib/db/sessions", () => ({
  ...realSessions,
  getChatById: async () => ({
    id: "chat",
    sessionId: "session",
    status: "completed",
    activeStreamId: null,
    queuedPrompts: queue,
  }),
  getSessionById: async () => ({
    id: "session",
    userId: "owner",
    status: "running",
    kind: "automation",
  }),
  setChatRunStatus: async () => {
    calls.push("chat-status");
  },
  getChatMessages: async () => persisted,
  claimChatActiveStreamId: async () => true,
}));
mock.module("@/app/workflows/chat", () => ({
  runAgentWorkflow: async () => {},
}));
mock.module("workflow/api", () => ({
  start: async (_workflow: unknown, args: { messages: Row[] }[]) => {
    calls.push("workflow-start");
    if (failWorkflowStart) throw new Error("fixture workflow start outage");
    startedMessages = args[0]?.messages ?? [];
    return { runId: "run" };
  },
  getRun: () => ({ cancel: async () => {} }),
}));
mock.module("@/lib/db/client", () => ({
  db: {
    transaction: async (callback: (tx: unknown) => Promise<unknown>) => {
      let stagedQueue = [...queue];
      let stagedMessages = [...persisted];
      const tx = {
        select: () => ({
          from: (table: Table) => {
            const name = getTableName(table);
            const chain = {
              innerJoin: () => chain,
              where: () => chain,
              limit: () => chain,
              for: async (lock: string) => {
                calls.push(`lock:${name}:${lock}`);
                if (name === "users") {
                  if (failBillingRead)
                    throw new Error("fixture billing DB unavailable");
                  return [{ plan, billingCycleAnchor: anchor, isAdmin: admin }];
                }
                if (name === "sessions") return [{ id: "session" }];
                return [
                  {
                    queuedPrompts: stagedQueue,
                    activeStreamId: null,
                    status: "completed",
                    sessionId: "session",
                    sessionStatus: "running",
                    ownerId: "owner",
                    kind: "automation",
                    readOnlyGithub: false,
                  },
                ];
              },
            };
            return chain;
          },
        }),
        insert: (table: Table) => ({
          values: (row: Row) => ({
            onConflictDoNothing: () => ({
              returning: async () => {
                calls.push(`insert:${getTableName(table)}`);
                stagedMessages.push(row);
                return [{ id: row.id }];
              },
            }),
          }),
        }),
        update: (table: Table) => ({
          set: (patch: Row) => ({
            where: () => {
              const apply = async () => {
                calls.push(`update:${getTableName(table)}`);
                if (
                  failQueueRestore &&
                  Array.isArray(patch.queuedPrompts) &&
                  patch.queuedPrompts.length
                )
                  throw new Error("Former restore outage");
                stagedQueue = Array.isArray(patch.queuedPrompts)
                  ? (patch.queuedPrompts as Row[])
                  : [];
              };
              const applied = apply();
              return Object.assign(applied, {
                returning: async () => {
                  await applied;
                  return [{ id: "chat" }];
                },
              });
            },
          }),
        }),
      };
      const result = await callback(tx);
      queue = stagedQueue;
      persisted = stagedMessages;
      calls.push("commit");
      return result;
    },
  },
}));

const { startNextQueuedWorkflowInternal, dequeueQueuedPromptWithAdmission } =
  await import("./chat-post-finish");
const params = {
  chatId: "chat",
  sessionId: "session",
  userId: "owner",
  requestUrl: "https://fixture.invalid",
  authSession: null,
};
const expected = { sessionId: "session", userId: "owner", kind: "automation" };

beforeEach(() => {
  queue = [savedHead];
  persisted = [];
  plan = "builder_monthly";
  anchor = null;
  admin = false;
  failBillingRead = false;
  failQueueRestore = false;
  failWorkflowStart = false;
  calls = [];
  externalAdmissionReads = 0;
  startedMessages = [];
});

test("late downgrade at atomic admission never consumes queue, even when restore would fail", async () => {
  plan = "free";
  failQueueRestore = true;
  const result = await startNextQueuedWorkflowInternal(params);
  expect(result).toMatchObject({
    started: false,
    blockedReason: expect.stringContaining("active paid plan"),
  });
  expect(queue).toEqual([savedHead]);
  expect(persisted).toEqual([]);
  expect(calls).toEqual(["lock:users:share", "commit"]);
});

test("billing read outage rolls back prior to dequeue, returns reason, and never starts workflow", async () => {
  failBillingRead = true;
  failQueueRestore = true;
  const result = await startNextQueuedWorkflowInternal(params);
  expect(result).toMatchObject({
    started: false,
    blockedReason: expect.stringContaining("temporarily unavailable"),
  });
  expect(queue).toEqual([savedHead]);
  expect(persisted).toEqual([]);
  expect(calls).toEqual(["lock:users:share"]);
});

test("paid admission commits exact transcript with queue pop before workflow start without post-pop billing check", async () => {
  failQueueRestore = true;
  expect(await startNextQueuedWorkflowInternal(params)).toMatchObject({
    started: true,
    runId: "run",
  });
  expect(externalAdmissionReads).toBe(1);
  expect(queue).toEqual([]);
  expect(persisted).toHaveLength(1);
  expect(startedMessages).toEqual([
    expect.objectContaining({
      id: "head",
      role: "user",
      parts: [{ type: "text", text: "Continue the task" }],
    }),
  ]);
  expect(calls).toEqual([
    "lock:users:share",
    "lock:sessions:share",
    "lock:chats:update",
    "insert:chat_messages",
    "update:chats",
    "commit",
    "chat-status",
    "workflow-start",
  ]);
});

test("expired plan denied at locked owner read; authoritative admin can admit", async () => {
  anchor = new Date(Date.now() - 60 * 86400_000);
  expect(
    await dequeueQueuedPromptWithAdmission("chat", expected),
  ).toMatchObject({
    dequeued: null,
    blockedReason: expect.stringContaining("active paid plan"),
  });
  expect(queue).toEqual([savedHead]);
  plan = "free";
  admin = true;
  expect(
    await dequeueQueuedPromptWithAdmission("chat", expected),
  ).toMatchObject({ dequeued: { message: { id: "head" } } });
  expect(queue).toEqual([]);
  expect(persisted).toHaveLength(1);
});

test("unrelated workflow-start and restore outage keeps exact admitted user message and reports retry failure", async () => {
  failWorkflowStart = true;
  failQueueRestore = true;
  expect(await startNextQueuedWorkflowInternal(params)).toMatchObject({
    started: false,
    blockedReason: expect.stringContaining("prompt is saved in the chat"),
  });
  expect(queue).toEqual([]);
  expect(persisted).toEqual([
    expect.objectContaining({ id: "head", role: "user" }),
  ]);
  expect(calls.at(-1)).toBe("chat-status");
});

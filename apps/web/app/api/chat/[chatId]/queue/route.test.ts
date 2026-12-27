import { beforeEach, expect, mock, test } from "bun:test";
import { getTableName, type Table } from "drizzle-orm";
import { SAVED_PROMPT_FAILURE_NOTICE } from "@/lib/chat/queue-failure-notice";

mock.module("server-only", () => ({}));
type Row = Record<string, unknown>;
let chat: Row;
let kind: string;
let queue: Row[];
let latestRole: string | null;
let roleReads: number;
let roleLookupFailed: boolean;
let planAllowed: boolean;

mock.module("@/app/api/chat/_lib/chat-context", () => ({
  requireAuthenticatedUser: async () => ({ ok: true, userId: "owner" }),
  requireOwnedChatById: async () => ({
    ok: true,
    chat,
    sessionRecord: { id: "session", userId: "owner", kind },
  }),
}));
mock.module("@/lib/db/sessions", () => ({ getChatById: async () => chat }));
mock.module("@/lib/billing/managed-feature-access-server", () => ({
  getUserManagedFeatureAccess: async () =>
    planAllowed
      ? { allowed: true }
      : {
          allowed: false,
          code: "PLAN_UPGRADE_REQUIRED",
          reason: "Paid plan required.",
        },
}));
mock.module("@/lib/db/client", () => ({
  db: {
    select: () => ({
      from: (table: Table) => {
        const chain = {
          where: () => chain,
          orderBy: () => chain,
          limit: async () => {
            if (getTableName(table) === "chats")
              return [{ queuedPrompts: queue }];
            roleReads++;
            if (roleLookupFailed) throw new Error("latest row unavailable");
            return latestRole ? [{ role: latestRole }] : [];
          },
        };
        return chain;
      },
    }),
  },
}));

const { GET } = await import("./route");
async function read() {
  const response = await GET(new Request("https://fixture.invalid"), {
    params: Promise.resolve({ chatId: "chat" }),
  });
  expect(response.status).toBe(200);
  return response.json();
}

beforeEach(() => {
  chat = { id: "chat", status: "failed", activeStreamId: null };
  kind = "interactive";
  queue = [];
  latestRole = "user";
  roleReads = 0;
  roleLookupFailed = false;
  planAllowed = true;
});

test("failed chat with empty queue and saved last user message exposes durable retry notice", async () => {
  expect(await read()).toEqual({
    queued: [],
    hasActiveStream: false,
    blockedReason: SAVED_PROMPT_FAILURE_NOTICE,
  });
  expect(roleReads).toBe(1);
});

test("failed chat with reply or no stored user prompt does not invent saved-prompt notice", async () => {
  for (const role of ["assistant", null]) {
    latestRole = role;
    expect(await read()).toEqual({ queued: [], hasActiveStream: false });
  }
});

test("nonfailed or owned active chat does not read latest message or display failure", async () => {
  for (const status of ["completed", "running", "cancelled", "idle"]) {
    chat.status = status;
    expect(await read()).not.toHaveProperty("blockedReason");
  }
  chat.status = "failed";
  chat.activeStreamId = "another-run";
  expect(await read()).not.toHaveProperty("blockedReason");
  expect(roleReads).toBe(0);
});

test("nonempty denied managed queue still reports entitlement instead of transcript failure", async () => {
  kind = "automation";
  queue = [{ id: "queued", text: "Continue", payload: { text: "Continue" } }];
  planAllowed = false;
  expect(await read()).toMatchObject({
    queued: queue,
    blockedReason: "Paid plan required.",
  });
  expect(roleReads).toBe(0);
});

test("latest-row query failure never guesses that a prompt was saved", async () => {
  roleLookupFailed = true;
  expect(await read()).toEqual({ queued: [], hasActiveStream: false });
});

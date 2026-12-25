import { beforeEach, describe, expect, mock, test } from "bun:test";
import { getTableName, type SQLWrapper, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

type Row = Record<string, unknown> & { id: string };
let committedSessions: Row[] = [];
let committedChats: Row[] = [];
let committedMessages: Row[] = [];
const dialect = new PgDialect();

mock.module("./client", () => ({
  db: {
    transaction: async <T>(callback: (tx: unknown) => Promise<T>) => {
      const stagedSessions: Row[] = [];
      const stagedChats: Row[] = [];
      const stagedMessages: Row[] = [];
      const result = await callback({
        insert: (table: Table) => ({
          values: (row: Row) => {
            const name = getTableName(table);
            if (name === "sessions") {
              stagedSessions.push(row);
              return { returning: async () => [row] };
            }
            if (name === "chats") {
              stagedChats.push(row);
              return { returning: async () => [row] };
            }
            if (name === "chat_messages") {
              return {
                onConflictDoNothing: () => ({
                  returning: async () => {
                    if (committedMessages.some((m) => m.id === row.id))
                      return [];
                    stagedMessages.push(row);
                    return [{ id: row.id }];
                  },
                }),
              };
            }
            throw new Error("Unexpected table");
          },
        }),
      });
      // Mimic transaction atomic publication; an exception commits none.
      committedSessions.push(...stagedSessions);
      committedChats.push(...stagedChats);
      committedMessages.push(...stagedMessages);
      return result;
    },
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          innerJoin: () => ({
            where: (condition: SQLWrapper) => ({
              limit: async () => {
                const [messageId, role, userId] = dialect.sqlToQuery(
                  condition.getSQL(),
                ).params;
                const message = committedMessages.find(
                  (m) => m.id === messageId && m.role === role,
                );
                const chat = committedChats.find(
                  (c) => c.id === message?.chatId,
                );
                const session = committedSessions.find(
                  (s) => s.id === chat?.sessionId && s.userId === userId,
                );
                return message && chat && session
                  ? [{ message, chat, session, parts: message.parts }]
                  : [];
              },
            }),
          }),
        }),
      }),
    }),
  },
}));

const { createSessionWithInitialChat } = await import("./sessions");

function input(sessionId: string, userId = "owner", content = "First prompt") {
  return {
    session: {
      id: sessionId,
      userId,
      title: "Initial",
      sandboxState: null,
      status: "running" as const,
    },
    initialChat: {
      id: "chat-" + sessionId,
      modelId: "model",
      title: "First chat",
      status: "queued" as const,
    },
    initialMessage: {
      id: "first-request",
      role: "user" as const,
      parts: {
        id: "first-request",
        role: "user",
        parts: [{ type: "text", text: content }],
      },
    },
  };
}

beforeEach(() => {
  committedSessions = [];
  committedChats = [];
  committedMessages = [];
});

describe("initial session creation idempotency", () => {
  test("retry of lost creation response returns original session without committing a second one", async () => {
    const first = await createSessionWithInitialChat(input("original"));
    const retry = await createSessionWithInitialChat(input("duplicate"));
    expect(first.created).toBe(true);
    expect(retry.created).toBe(false);
    expect(retry.session.id).toBe("original");
    expect(retry.chat.id).toBe("chat-original");
    expect(committedSessions).toHaveLength(1);
    expect(committedChats).toHaveLength(1);
    expect(committedMessages).toHaveLength(1);
  });

  test("message id collision for a different owner fails without leaking original or creating empty chat", async () => {
    await createSessionWithInitialChat(input("original"));
    await expect(
      createSessionWithInitialChat(input("foreign", "other-user")),
    ).rejects.toThrow("Initial message ID already exists");
    expect(committedSessions).toHaveLength(1);
    expect(committedChats).toHaveLength(1);
  });

  test("same-id changed prompt cannot masquerade as the already-accepted input", async () => {
    await createSessionWithInitialChat(input("original"));
    await expect(
      createSessionWithInitialChat(
        input("duplicate", "owner", "Different prompt"),
      ),
    ).rejects.toThrow("Initial message ID already exists");
    expect(committedSessions).toHaveLength(1);
  });
});

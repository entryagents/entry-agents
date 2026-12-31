import { beforeEach, describe, expect, mock, test } from "bun:test";
import * as realClient from "./client";

type UpsertMode = "inserted" | "updated" | "conflict";

let upsertMode: UpsertMode = "inserted";
let fakeOrderedMessages: Array<{ id: string; role: "user" | "assistant" }> = [];

// Rows returned by the fakeDb select() chain (used by getUsedSessionTitles)
let fakeSelectRows: { title: string }[] = [];

// Rows returned by the top-level update().set().where().returning() chain
// (used by claimChatActiveStreamIdWithStatus).
let fakeUpdateReturning: Array<{ id: string; status: string | null }> = [];

const fakeInsertedMessage = {
  id: "message-1",
  chatId: "chat-1",
  role: "assistant" as const,
  parts: { id: "message-1", role: "assistant", parts: [] },
  createdAt: new Date(),
};

const fakeDb = {
  // Fluent select chain: db.select({…}).from(table).where(condition)
  select: (_columns: unknown) => ({
    from: (_table: unknown) => ({
      where: async (_condition: unknown) => fakeSelectRows,
    }),
  }),

  // Top-level update chain: db.update(table).set(…).where(…).returning()
  update: (_table: unknown) => ({
    set: (_input: unknown) => ({
      where: (_condition: unknown) => ({
        returning: async () => fakeUpdateReturning,
      }),
    }),
  }),

  transaction: async <T>(
    callback: (tx: {
      insert: (table: unknown) => {
        values: (input: unknown) => {
          onConflictDoNothing: (config: unknown) => {
            returning: () => Promise<(typeof fakeInsertedMessage)[]>;
          };
        };
      };
      query: {
        chatMessages: {
          findFirst: (
            config: unknown,
          ) => Promise<typeof fakeInsertedMessage | null>;
        };
      };
      update: (table: unknown) => {
        set: (input: unknown) => {
          where: (condition: unknown) => {
            returning: () => Promise<(typeof fakeInsertedMessage)[]>;
          };
        };
      };
    }) => Promise<T>,
  ) => {
    const tx = {
      select: (_columns: unknown) => ({
        from: (_table: unknown) => ({
          where: (_condition: unknown) => ({
            orderBy: async (..._columns: unknown[]) => fakeOrderedMessages,
            for: async () => [{ activeStreamId: null }],
          }),
        }),
      }),
      insert: (_table: unknown) => ({
        values: (_input: unknown) => ({
          onConflictDoNothing: (_config: unknown) => ({
            returning: async () =>
              upsertMode === "inserted" ? [fakeInsertedMessage] : [],
          }),
        }),
      }),
      query: {
        chatMessages: {
          findFirst: async (_config: unknown) =>
            upsertMode === "updated" ? fakeInsertedMessage : null,
        },
      },
      update: (_table: unknown) => ({
        set: (_input: unknown) => ({
          where: (_condition: unknown) => ({
            returning: async () =>
              upsertMode === "updated" ? [fakeInsertedMessage] : [],
          }),
        }),
      }),
    };

    return callback(tx);
  },
};

mock.module("./client", () => ({
  ...realClient,
  db: fakeDb,
}));

const sessionsModulePromise = import("./sessions");

describe("normalizeLegacySandboxState", () => {
  test("reserved personal markers survive unknown or malformed provider normalization", async () => {
    const { normalizeLegacySandboxState } = await sessionsModulePromise;
    for (const type of ["unknown-retired", "modal", null, undefined, 123]) {
      for (const personalWorkspace of [null, false, {}, { scope: "fixture" }]) {
        const marked = { type, personalWorkspace, machineId: "fixture" };
        expect(normalizeLegacySandboxState(marked) as unknown).toEqual(marked);
      }
    }
  });

  test("drops state from a removed provider so the session re-provisions", async () => {
    const { normalizeLegacySandboxState } = await sessionsModulePromise;

    // Returning the dead handle would make connect() throw
    // UnsupportedSandboxProviderError on EVERY future reconnect -- a
    // permanently broken session. null means "no live sandbox", so the
    // next connect provisions a fresh one on a new volume.
    expect(
      normalizeLegacySandboxState({
        type: "vercel",
        sandboxName: "session_123",
        expiresAt: 123,
      }),
    ).toBeNull();

    expect(
      normalizeLegacySandboxState({
        type: "boat",
        sandboxId: "bx_legacy-1",
        expiresAt: 123,
      }),
    ).toBeNull();

    // "hybrid" is the oldest label and also reads as unregistered.
    expect(
      normalizeLegacySandboxState({
        type: "hybrid",
        sandboxId: "sbx-legacy-1",
        expiresAt: 123,
      }),
    ).toBeNull();
  });

  test("leaves state from a registered provider untouched", async () => {
    const { normalizeLegacySandboxState } = await sessionsModulePromise;

    // Modal's durable handle is the volume -- it must survive normalization
    // exactly as stored, including the sandbox id of the live container.
    const modalState = {
      type: "modal",
      volumeName: "entry-workspace-session_current-1",
      sandboxId: "sb-live",
      expiresAt: Date.now() + 60_000,
    } as const;

    expect(normalizeLegacySandboxState(modalState)).toEqual(modalState);

    const localState = { type: "local", rootDir: "/tmp/x" } as const;
    expect(normalizeLegacySandboxState(localState)).toEqual(localState);
  });

  test("passes non-object values through untouched", async () => {
    const { normalizeLegacySandboxState } = await sessionsModulePromise;

    expect(normalizeLegacySandboxState(null)).toBeNull();
    expect(normalizeLegacySandboxState(undefined)).toBeUndefined();
    // A malformed row with no discriminator: nothing to normalize, so it
    // is returned as-is and callers treat a typeless object as absent.
    const malformed: unknown = { volumeName: "x" };
    expect(normalizeLegacySandboxState(malformed)).toBe(malformed as null);
  });
});

describe("getUsedSessionTitles", () => {
  beforeEach(() => {
    fakeSelectRows = [];
  });

  test("returns an empty Set when the user has no sessions", async () => {
    const { getUsedSessionTitles } = await sessionsModulePromise;
    fakeSelectRows = [];

    const result = await getUsedSessionTitles("user-1");
    expect(result).toBeInstanceOf(Set);
    expect(result.size).toBe(0);
  });

  test("returns a Set containing all existing session titles", async () => {
    const { getUsedSessionTitles } = await sessionsModulePromise;
    fakeSelectRows = [
      { title: "Tokyo" },
      { title: "Paris" },
      { title: "Lagos" },
    ];

    const result = await getUsedSessionTitles("user-1");
    expect(result.size).toBe(3);
    expect(result.has("Tokyo")).toBe(true);
    expect(result.has("Paris")).toBe(true);
    expect(result.has("Lagos")).toBe(true);
  });

  test("deduplicates titles if the DB returns duplicates", async () => {
    const { getUsedSessionTitles } = await sessionsModulePromise;
    fakeSelectRows = [{ title: "Rome" }, { title: "Rome" }];

    const result = await getUsedSessionTitles("user-1");
    expect(result.size).toBe(1);
    expect(result.has("Rome")).toBe(true);
  });
});

describe("upsertChatMessageScoped", () => {
  beforeEach(() => {
    upsertMode = "inserted";
  });

  test("returns inserted when no existing row conflicts", async () => {
    const { upsertChatMessageScoped } = await sessionsModulePromise;
    upsertMode = "inserted";

    const result = await upsertChatMessageScoped({
      id: "message-1",
      chatId: "chat-1",
      role: "assistant",
      parts: { id: "message-1", role: "assistant", parts: [] },
    });

    expect(result.status).toBe("inserted");
  });

  test("returns updated when id exists in same chat and role", async () => {
    const { upsertChatMessageScoped } = await sessionsModulePromise;
    upsertMode = "updated";

    const result = await upsertChatMessageScoped({
      id: "message-1",
      chatId: "chat-1",
      role: "assistant",
      parts: { id: "message-1", role: "assistant", parts: [{ type: "text" }] },
    });

    expect(result.status).toBe("updated");
  });

  test("returns conflict when id exists for different chat/role scope", async () => {
    const { upsertChatMessageScoped } = await sessionsModulePromise;
    upsertMode = "conflict";

    const result = await upsertChatMessageScoped({
      id: "message-1",
      chatId: "chat-1",
      role: "assistant",
      parts: { id: "message-1", role: "assistant", parts: [{ type: "text" }] },
    });

    expect(result.status).toBe("conflict");
  });
});

describe("claimChatActiveStreamIdWithStatus", () => {
  test("claims the slot and returns the current chat status", async () => {
    const { claimChatActiveStreamIdWithStatus } = await sessionsModulePromise;
    fakeUpdateReturning = [{ id: "chat-1", status: "queued" }];

    const result = await claimChatActiveStreamIdWithStatus("chat-1", "wrun_1");
    expect(result).toEqual({ claimed: true, status: "queued" });
  });

  test("reports unclaimed with a null status when another run owns the slot", async () => {
    const { claimChatActiveStreamIdWithStatus } = await sessionsModulePromise;
    fakeUpdateReturning = [];

    const result = await claimChatActiveStreamIdWithStatus("chat-1", "wrun_2");
    expect(result).toEqual({ claimed: false, status: null });
  });
});

describe("deleteChatMessageAndFollowing managed root", () => {
  test("rejects original managed root before issuing any deletion", async () => {
    const { deleteChatMessageAndFollowing } = await sessionsModulePromise;
    fakeOrderedMessages = [
      { id: "managed-task", role: "user" },
      { id: "review-answer", role: "assistant" },
      { id: "follow-up", role: "user" },
    ];
    // The fake transaction intentionally has no delete method. Calling it
    // would fail this test, proving the guard runs before DB mutation.
    expect(
      await deleteChatMessageAndFollowing("chat-1", "managed-task", {
        preserveManagedTaskRoot: true,
      }),
    ).toEqual({ status: "managed_task_root" });
  });
});

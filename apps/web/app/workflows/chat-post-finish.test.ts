import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { WebAgentUIMessage } from "@/app/types";
import * as realDbSessions from "@/lib/db/sessions";
import * as realDbUsage from "@/lib/db/usage";
import * as realDiffComputeDiff from "@/lib/diff/compute-diff";

// ── Mutable spy state ──────────────────────────────────────────────

let queueChat: Record<string, unknown> | null = null;
let queuePlanAllowed = false;
mock.module("@/lib/billing/managed-feature-access-server", () => ({
  getUserManagedFeatureAccess: async () =>
    queuePlanAllowed
      ? { allowed: true }
      : {
          allowed: false,
          code: "PLAN_UPGRADE_REQUIRED",
          reason: "Paid plan required.",
        },
}));
let finalizationSession: Record<string, unknown> | null = null;
let createChatMessageIfNotExistsResult: unknown = { id: "msg-1" };
let existingUserMessage: {
  id: string;
  role: string;
  parts: unknown;
  metadata?: unknown;
} | null = null;
let isFirstChatMessageResult = false;
let upsertChatMessageScopedResult: { status: string } = {
  status: "inserted",
};
let upsertChatMessageAndClearActiveStreamResult: {
  status: string;
  chatFinalized: boolean;
  message?: { id: string; role: string; parts: unknown; metadata?: unknown };
} = { status: "inserted", chatFinalized: true };

const sandboxExec = mock(() =>
  Promise.resolve({ success: true, stdout: " M file.ts\n" }),
);

const spies = {
  claimChatActiveStreamId: mock(() => Promise.resolve(true)),
  compareAndSetChatActiveStreamId: mock(() => Promise.resolve(true)),
  createChatMessageIfNotExists: mock(
    () =>
      Promise.resolve(createChatMessageIfNotExistsResult) as Promise<unknown>,
  ),
  isFirstChatMessage: mock(
    () => Promise.resolve(isFirstChatMessageResult) as Promise<boolean>,
  ),
  touchChat: mock(() => Promise.resolve()),
  updateChat: mock((_chatId: string, _patch: Record<string, unknown>) =>
    Promise.resolve(),
  ),
  updateChatAssistantActivity: mock(() => Promise.resolve()),
  updateSession: mock((_sessionId: string, _patch: Record<string, unknown>) =>
    Promise.resolve(),
  ),
  upsertChatMessageScoped: mock(() =>
    Promise.resolve(upsertChatMessageScopedResult),
  ),
  upsertChatMessageAndClearActiveStream: mock(() =>
    Promise.resolve(upsertChatMessageAndClearActiveStreamResult),
  ),
  setChatRunStatus: mock(() => Promise.resolve()),
  failActiveChatRun: mock(() => Promise.resolve()),
  recordUsage: mock(() => Promise.resolve()),
  buildActiveLifecycleUpdate: mock(() => ({})),
  buildLifecycleActivityUpdate: mock(() => ({})),
  connectSandbox: mock(() =>
    Promise.resolve({
      workingDirectory: "/vercel/sandbox",
      exec: sandboxExec,
      getState: () => ({ type: "vercel", sandboxId: "sb-1" }),
    }),
  ),
  computeAndCacheDiff: mock(() => Promise.resolve()),
  performAutoCommit: mock(() =>
    Promise.resolve({ committed: true, pushed: true }),
  ),
  performAutoCreatePr: mock(() =>
    Promise.resolve({ created: true, syncedExisting: false, skipped: false }),
  ),
};

// ── Module mocks (must appear before the module-under-test import) ──

mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  claimChatActiveStreamId: spies.claimChatActiveStreamId,
  compareAndSetChatActiveStreamId: spies.compareAndSetChatActiveStreamId,
  createChatMessageIfNotExists: spies.createChatMessageIfNotExists,
  getChatMessageByIdForChat: async () => existingUserMessage,
  isFirstChatMessage: spies.isFirstChatMessage,
  touchChat: spies.touchChat,
  updateChat: spies.updateChat,
  updateChatAssistantActivity: spies.updateChatAssistantActivity,
  updateSession: spies.updateSession,
  getSessionById: async () => finalizationSession,
  getChatById: async () => queueChat,
  upsertChatMessageScoped: spies.upsertChatMessageScoped,
  upsertChatMessageAndClearActiveStream:
    spies.upsertChatMessageAndClearActiveStream,
  setChatRunStatus: spies.setChatRunStatus,
  failActiveChatRun: spies.failActiveChatRun,
}));

mock.module("@/lib/db/usage", () => ({
  ...realDbUsage,
  recordUsage: spies.recordUsage,
}));

mock.module("@/lib/sandbox/lifecycle", () => ({
  buildActiveLifecycleUpdate: spies.buildActiveLifecycleUpdate,
  buildLifecycleActivityUpdate: spies.buildLifecycleActivityUpdate,
}));

mock.module("@entry-agents/sandbox", () => ({
  connectSandbox: spies.connectSandbox,
}));

mock.module("@/lib/diff/compute-diff", () => ({
  ...realDiffComputeDiff,
  computeAndCacheDiff: spies.computeAndCacheDiff,
}));

mock.module("@/lib/chat/auto-commit-direct", () => ({
  performAutoCommit: spies.performAutoCommit,
}));

mock.module("@/lib/chat/auto-pr-direct", () => ({
  performAutoCreatePr: spies.performAutoCreatePr,
}));

// chat-post-finish.ts statically imports releaseUserBillingTurn (added
// by the per-user billing-turn lock feature) at module top-level, so
// merely importing the module under test pulls in the real,
// "server-only"-guarded DB client unless this is mocked -- even though
// none of the exports tested in this file touch billing.
mock.module("@/lib/billing/credit-ledger", () => ({
  releaseUserBillingTurn: mock(() => Promise.resolve()),
}));

const {
  persistUserMessage,
  persistAssistantMessage,
  persistAssistantMessageWithToolResults,
  persistFinalAssistantMessage,
  persistUnconfirmedAssistantFailureStep,
  refreshLifecycleActivity,
  persistSandboxState,
  clearActiveStream,
  finalizeAbortedChatStep,
  refreshDiffCache,
  hasAutoCommitChangesStep,
  runAutoCommitStep,
  runAutoCreatePrStep,
  startNextQueuedWorkflowInternal,
} = await import("./chat-post-finish");

// ── Helpers ────────────────────────────────────────────────────────

function makeUserMessage(
  overrides?: Partial<WebAgentUIMessage>,
): WebAgentUIMessage {
  return {
    id: "msg-1",
    role: "user",
    parts: [{ type: "text", text: "Hello world, this is a test message" }],
    ...overrides,
  } as WebAgentUIMessage;
}

function makeAssistantMessage(
  overrides?: Partial<WebAgentUIMessage>,
): WebAgentUIMessage {
  return {
    id: "msg-2",
    role: "assistant",
    parts: [{ type: "text", text: "Response" }],
    ...overrides,
  } as WebAgentUIMessage;
}

// ── Tests ──────────────────────────────────────────────────────────

// Default implementations captured once, right after the spies object is
// created, so beforeEach can reinstall them after mockReset().
const spyDefaults = new Map(
  Object.entries(spies).map(([key, spy]) => [key, spy.getMockImplementation()]),
);

beforeEach(() => {
  sandboxExec.mockClear();
  sandboxExec.mockImplementation(() =>
    Promise.resolve({ success: true, stdout: " M file.ts\n" }),
  );
  // mockClear() does not drain queued mockImplementationOnce callbacks,
  // so an unconsumed once-implementation leaks into the next test (and
  // flips results between runs). Reset, then reinstall the default
  // implementation captured at creation time.
  for (const [key, spy] of Object.entries(spies)) {
    spy.mockReset();
    const fallback = spyDefaults.get(key);
    if (fallback) {
      // spy is a union of mock signatures; cast through unknown for the reset.
      spy.mockImplementation(fallback as never);
    }
  }
  queueChat = null;
  queuePlanAllowed = false;
  createChatMessageIfNotExistsResult = { id: "msg-1" };
  existingUserMessage = null;
  isFirstChatMessageResult = false;
  upsertChatMessageScopedResult = { status: "inserted" };
  upsertChatMessageAndClearActiveStreamResult = {
    status: "inserted",
    chatFinalized: true,
  };
});

// ─── persistUserMessage ────────────────────────────────────────────

describe("persistUserMessage", () => {
  test("skips non-user messages", async () => {
    await persistUserMessage("chat-1", makeAssistantMessage());
    expect(spies.createChatMessageIfNotExists).not.toHaveBeenCalled();
  });

  test("creates message and touches chat", async () => {
    await persistUserMessage("chat-1", makeUserMessage());

    expect(spies.createChatMessageIfNotExists).toHaveBeenCalledTimes(1);
    expect(spies.touchChat).toHaveBeenCalledWith("chat-1");
  });

  test("returns early when message already exists", async () => {
    createChatMessageIfNotExistsResult = undefined;
    const user = makeUserMessage();
    existingUserMessage = { id: user.id, role: "user", parts: user };
    await persistUserMessage("chat-1", user);

    expect(spies.touchChat).not.toHaveBeenCalled();
  });

  test("rejects same-ID conflicting or absent durable row during fallback", async () => {
    createChatMessageIfNotExistsResult = undefined;
    const user = makeUserMessage({
      parts: [{ type: "text", text: "/plan fixture" }],
    });
    existingUserMessage = {
      id: user.id,
      role: "user",
      parts: [{ type: "text", text: "Build fixture" }],
    };
    await expect(persistUserMessage("chat-1", user)).rejects.toThrow(
      "Saved user message could not be confirmed",
    );
    existingUserMessage = null;
    await expect(persistUserMessage("chat-1", user)).rejects.toThrow(
      "Saved user message could not be confirmed",
    );
    expect(spies.touchChat).not.toHaveBeenCalled();
  });

  test("fallback rejects storage-normalized reserved user notice key before DB write", async () => {
    const user = makeUserMessage({
      metadata: { "isCompaction\0Notice": true } as never,
    });
    await expect(persistUserMessage("chat-1", user)).rejects.toThrow(
      "User message could not be persisted exactly",
    );
    expect(spies.createChatMessageIfNotExists).not.toHaveBeenCalled();
  });

  test("sets title when first message with short text", async () => {
    isFirstChatMessageResult = true;
    const msg = makeUserMessage({
      parts: [{ type: "text", text: "Fix bug" }],
    });

    await persistUserMessage("chat-1", msg);

    expect(spies.updateChat).toHaveBeenCalledWith("chat-1", {
      title: "Fix bug",
    });
  });

  test("truncates title when text exceeds 80 chars", async () => {
    isFirstChatMessageResult = true;
    const longText = "A".repeat(100);
    const msg = makeUserMessage({
      parts: [{ type: "text", text: longText }],
    });

    await persistUserMessage("chat-1", msg);

    expect(spies.updateChat).toHaveBeenCalledWith("chat-1", {
      title: `${"A".repeat(80)}...`,
    });
  });

  test("skips title when no text parts", async () => {
    isFirstChatMessageResult = true;
    const msg = makeUserMessage({
      parts: [{ type: "tool-invocation" as unknown as "text", text: "" }],
    });

    await persistUserMessage("chat-1", msg);

    // updateChat should not be called since text extraction yields ""
    expect(spies.updateChat).not.toHaveBeenCalled();
  });

  test("rejects failed input write so the durable workflow can retry", async () => {
    spies.createChatMessageIfNotExists.mockImplementationOnce(() =>
      Promise.reject(new Error("DB down")),
    );

    await expect(
      persistUserMessage("chat-1", makeUserMessage()),
    ).rejects.toThrow("DB down");
    await persistUserMessage("chat-1", makeUserMessage());
    expect(spies.createChatMessageIfNotExists).toHaveBeenCalledTimes(2);
  });
});

// ─── persistAssistantMessage ───────────────────────────────────────

describe("persistAssistantMessageWithToolResults", () => {
  const resultMessage = () =>
    makeAssistantMessage({
      parts: [
        {
          type: "tool-ask_user_question",
          toolCallId: "tool-1",
          state: "output-available",
          input: {},
          output: "answer",
        },
      ] as unknown as WebAgentUIMessage["parts"],
    });

  test("rejects a transient tool-result DB failure for workflow retry", async () => {
    spies.upsertChatMessageScoped.mockImplementationOnce(() =>
      Promise.reject(new Error("DB down")),
    );
    await expect(
      persistAssistantMessageWithToolResults("chat-1", resultMessage()),
    ).rejects.toThrow("DB down");
    await persistAssistantMessageWithToolResults("chat-1", resultMessage());
    expect(spies.upsertChatMessageScoped).toHaveBeenCalledTimes(2);
  });

  test("rejects a tool result whose message ID is outside the chat scope", async () => {
    upsertChatMessageScopedResult = { status: "conflict" };
    await expect(
      persistAssistantMessageWithToolResults("chat-1", resultMessage()),
    ).rejects.toThrow("ID scope conflict");
  });
});

describe("persistAssistantMessage", () => {
  test("upserts assistant message and updates activity on insert", async () => {
    upsertChatMessageScopedResult = { status: "inserted" };

    await persistAssistantMessage("chat-1", makeAssistantMessage());

    expect(spies.upsertChatMessageScoped).toHaveBeenCalledTimes(1);
    expect(spies.updateChatAssistantActivity).toHaveBeenCalledTimes(1);
  });

  test("skips activity update on conflict", async () => {
    upsertChatMessageScopedResult = { status: "conflict" };

    await persistAssistantMessage("chat-1", makeAssistantMessage());

    expect(spies.upsertChatMessageScoped).toHaveBeenCalledTimes(1);
    expect(spies.updateChatAssistantActivity).not.toHaveBeenCalled();
  });

  test("skips activity update on update status", async () => {
    upsertChatMessageScopedResult = { status: "updated" };

    await persistAssistantMessage("chat-1", makeAssistantMessage());

    expect(spies.updateChatAssistantActivity).not.toHaveBeenCalled();
  });

  test("does not throw on db error", async () => {
    spies.upsertChatMessageScoped.mockImplementationOnce(() =>
      Promise.reject(new Error("DB down")),
    );

    await persistAssistantMessage("chat-1", makeAssistantMessage());
  });
});

// ─── refreshLifecycleActivity ──────────────────────────────────────

describe("refreshLifecycleActivity", () => {
  test("updates session lifecycle timing", async () => {
    await refreshLifecycleActivity("session-1");

    expect(spies.buildLifecycleActivityUpdate).toHaveBeenCalledTimes(1);
    expect(spies.updateSession).toHaveBeenCalledTimes(1);
    expect(spies.updateSession).toHaveBeenCalledWith("session-1", {});
  });

  test("does not throw on update error", async () => {
    spies.updateSession.mockImplementationOnce(() =>
      Promise.reject(new Error("DB down")),
    );

    await refreshLifecycleActivity("session-1");
  });
});

// ─── persistSandboxState ───────────────────────────────────────────

describe("persistSandboxState", () => {
  const handle = {
    type: "boxd" as const,
    machineId: "stable",
    machineName: "stable",
  };
  test("reads matching verified live handle without connecting or updating it", async () => {
    finalizationSession = {
      status: "running",
      lifecycleState: "active",
      sandboxState: handle,
    };
    expect(await persistSandboxState("session-1", handle)).toEqual(handle);
    expect(spies.connectSandbox).not.toHaveBeenCalled();
    expect(spies.updateSession).not.toHaveBeenCalled();
  });
  test("rejects changed workspace identity without connecting", async () => {
    finalizationSession = {
      status: "running",
      lifecycleState: "active",
      sandboxState: { ...handle, machineId: "replacement" },
    };
    expect(await persistSandboxState("session-1", handle)).toBeNull();
    expect(spies.connectSandbox).not.toHaveBeenCalled();
    expect(spies.updateSession).not.toHaveBeenCalled();
  });
  test("does not wake a retained hibernating workspace", async () => {
    finalizationSession = {
      status: "running",
      lifecycleState: "hibernating",
      sandboxState: handle,
    };
    expect(await persistSandboxState("session-1", handle)).toBeNull();
    expect(spies.connectSandbox).not.toHaveBeenCalled();
    expect(spies.updateSession).not.toHaveBeenCalled();
  });
});

// ─── clearActiveStream ─────────────────────────────────────────────

describe("clearActiveStream", () => {
  test("calls compareAndSet with correct args", async () => {
    await clearActiveStream("chat-1", "wrun_abc");

    expect(spies.compareAndSetChatActiveStreamId).toHaveBeenCalledWith(
      "chat-1",
      "wrun_abc",
      null,
      { failIfActive: true },
    );
    // Failure status is now part of the same ownership CAS.
    expect(spies.failActiveChatRun).not.toHaveBeenCalled();
  });

  test("does not fail a newer run after losing the CAS", async () => {
    spies.compareAndSetChatActiveStreamId.mockImplementationOnce(() =>
      Promise.resolve(false),
    );

    await clearActiveStream("chat-1", "wrun_stale");

    expect(spies.compareAndSetChatActiveStreamId).toHaveBeenCalledWith(
      "chat-1",
      "wrun_stale",
      null,
      { failIfActive: true },
    );
    // A newer run owns the slot -- its status must stay untouched.
    expect(spies.failActiveChatRun).not.toHaveBeenCalled();
  });

  test("keeps the fallback off when a retry loses the CAS", async () => {
    spies.compareAndSetChatActiveStreamId
      .mockImplementationOnce(() => Promise.reject(new Error("DB down")))
      .mockImplementationOnce(() => Promise.resolve(false));

    await clearActiveStream("chat-1", "wrun_stale");

    expect(spies.compareAndSetChatActiveStreamId).toHaveBeenCalledTimes(2);
    expect(spies.failActiveChatRun).not.toHaveBeenCalled();
  });

  test("retries transient db errors before succeeding", async () => {
    spies.compareAndSetChatActiveStreamId
      .mockImplementationOnce(() => Promise.reject(new Error("DB down")))
      .mockImplementationOnce(() => Promise.reject(new Error("DB still down")));

    await clearActiveStream("chat-1", "wrun_abc");

    expect(spies.compareAndSetChatActiveStreamId).toHaveBeenCalledTimes(3);

    const compareAndSetCalls = spies.compareAndSetChatActiveStreamId.mock
      .calls as unknown[][];
    expect(compareAndSetCalls).toEqual([
      ["chat-1", "wrun_abc", null, { failIfActive: true }],
      ["chat-1", "wrun_abc", null, { failIfActive: true }],
      ["chat-1", "wrun_abc", null, { failIfActive: true }],
    ]);
  });

  test("does not throw after retry budget is exhausted", async () => {
    spies.compareAndSetChatActiveStreamId
      .mockImplementationOnce(() => Promise.reject(new Error("DB down")))
      .mockImplementationOnce(() => Promise.reject(new Error("DB still down")))
      .mockImplementationOnce(() =>
        Promise.reject(new Error("DB really down")),
      );

    await clearActiveStream("chat-1", "wrun_abc");

    expect(spies.compareAndSetChatActiveStreamId).toHaveBeenCalledTimes(3);
    // Every attempt threw, so ownership was never established.
    expect(spies.failActiveChatRun).not.toHaveBeenCalled();
  });
});

describe("persistUnconfirmedAssistantFailureStep", () => {
  const errorText = "Safe unknown-outcome notice";
  test.each(["legacy", "wrapped"])(
    "returns the actual fenced %s checkpoint instead of the fallback",
    async (shape) => {
      const wrapped = shape === "wrapped";
      const parts = [{ type: "text", text: "Newer durable progress" }];
      const metadata = { totalMessageCost: 0.03, turnError: errorText };
      upsertChatMessageAndClearActiveStreamResult = {
        status: "updated",
        chatFinalized: true,
        message: {
          id: "msg-2",
          role: "assistant",
          parts: wrapped
            ? { id: "msg-2", role: "assistant", parts, metadata }
            : parts,
          metadata,
        },
      };
      const result = await persistUnconfirmedAssistantFailureStep(
        "chat-1",
        makeAssistantMessage(),
        "wrun_abc",
        errorText,
      );
      expect(result).toMatchObject({
        kind: "settled",
        message: { id: "msg-2", role: "assistant", parts, metadata },
      });
      const calls = spies.upsertChatMessageAndClearActiveStream.mock
        .calls as unknown[][];
      expect(calls[0]?.[1]).toBe("wrun_abc");
      expect(calls[0]?.[2]).toEqual({
        finalizeStatus: "failed",
        unconfirmedFailureNotice: errorText,
      });
    },
  );

  test("does not return or write a newer owner's message after a conflict", async () => {
    upsertChatMessageAndClearActiveStreamResult = {
      status: "conflict",
      chatFinalized: false,
    };
    expect(
      await persistUnconfirmedAssistantFailureStep(
        "chat-1",
        makeAssistantMessage(),
        "wrun_stale",
        errorText,
      ),
    ).toEqual({ kind: "conflict" });
    expect(spies.updateChatAssistantActivity).not.toHaveBeenCalled();
    expect(spies.upsertChatMessageAndClearActiveStream).toHaveBeenCalledTimes(
      1,
    );
  });

  test("DB failure propagates for durable idempotent retries", async () => {
    const error = new Error("DB temporarily unavailable");
    spies.upsertChatMessageAndClearActiveStream.mockImplementationOnce(() =>
      Promise.reject(error),
    );
    await expect(
      persistUnconfirmedAssistantFailureStep(
        "chat-1",
        makeAssistantMessage(),
        "wrun_abc",
        errorText,
      ),
    ).rejects.toBe(error);
    expect(spies.updateChatAssistantActivity).not.toHaveBeenCalled();
  });
});

// ─── persistFinalAssistantMessage ──────────────────────────────────

describe("persistFinalAssistantMessage", () => {
  test("persists message and status via one guarded upsert", async () => {
    await persistFinalAssistantMessage(
      "chat-1",
      makeAssistantMessage(),
      "wrun_abc",
    );

    expect(spies.upsertChatMessageAndClearActiveStream).toHaveBeenCalledTimes(
      1,
    );
    const calls = spies.upsertChatMessageAndClearActiveStream.mock
      .calls as unknown[][];
    const [data, workflowRunId, opts] = calls[0] as [
      Record<string, unknown>,
      string,
      { finalizeStatus: string },
    ];
    expect(data).toMatchObject({
      id: "msg-2",
      chatId: "chat-1",
      role: "assistant",
    });
    expect(workflowRunId).toBe("wrun_abc");
    expect(opts).toEqual({ finalizeStatus: "completed" });
    // No separate status write: "completed" rides the same guarded
    // UPDATE that clears the stream pointer.
    expect(spies.setChatRunStatus).not.toHaveBeenCalled();
  });

  test("step budget failure preserves atomic failed status on encoding fallback", async () => {
    const encodingErr = Object.assign(new Error("invalid byte sequence"), {
      code: "22P05",
    });
    spies.upsertChatMessageAndClearActiveStream
      .mockImplementationOnce(() => Promise.reject(encodingErr))
      .mockImplementationOnce(() =>
        Promise.resolve({ status: "updated", chatFinalized: true }),
      );
    await persistFinalAssistantMessage(
      "chat-1",
      makeAssistantMessage(),
      "wrun_abc",
      "failed",
    );
    const calls = spies.upsertChatMessageAndClearActiveStream.mock
      .calls as unknown[][];
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call[1]).toBe("wrun_abc");
      expect(call[2]).toEqual({ finalizeStatus: "failed" });
    }
    expect(spies.setChatRunStatus).not.toHaveBeenCalled();
  });

  test("skips terminal status when a newer run owns the slot", async () => {
    upsertChatMessageAndClearActiveStreamResult = {
      status: "inserted",
      chatFinalized: false,
    };

    // Must not throw -- the newer run owns the chat from here on.
    await persistFinalAssistantMessage(
      "chat-1",
      makeAssistantMessage(),
      "wrun_stale",
    );

    expect(spies.upsertChatMessageAndClearActiveStream).toHaveBeenCalledTimes(
      1,
    );
    expect(spies.setChatRunStatus).not.toHaveBeenCalled();
  });

  test("skips activity update on conflict", async () => {
    upsertChatMessageAndClearActiveStreamResult = {
      status: "conflict",
      chatFinalized: false,
    };

    await persistFinalAssistantMessage(
      "chat-1",
      makeAssistantMessage(),
      "wrun_abc",
    );

    expect(spies.updateChatAssistantActivity).not.toHaveBeenCalled();
  });

  test("encoding error retries with scrubbed fallback parts array and preserves original error on fallback failure", async () => {
    const encodingErr = Object.assign(new Error("invalid byte sequence"), {
      code: "22P05",
    });
    spies.upsertChatMessageAndClearActiveStream
      .mockImplementationOnce(() => Promise.reject(encodingErr))
      .mockImplementationOnce(() =>
        Promise.resolve({ status: "updated", chatFinalized: true }),
      );

    await persistFinalAssistantMessage(
      "chat-1",
      makeAssistantMessage(),
      "wrun_abc",
    );

    const calls = spies.upsertChatMessageAndClearActiveStream.mock
      .calls as unknown[][];
    expect(calls).toHaveLength(2);
    const fallbackData = calls[1]?.[0] as Record<string, unknown>;
    expect(Array.isArray(fallbackData.parts)).toBe(true);
  });

  test("rethrows the original encoding error when the fallback upsert also fails", async () => {
    const encodingErr = Object.assign(new Error("invalid byte sequence"), {
      code: "22P05",
    });
    spies.upsertChatMessageAndClearActiveStream
      .mockImplementationOnce(() => Promise.reject(encodingErr))
      .mockImplementationOnce(() => Promise.reject(new Error("DB down")));

    await expect(
      persistFinalAssistantMessage(
        "chat-1",
        makeAssistantMessage(),
        "wrun_abc",
      ),
    ).rejects.toThrow("invalid byte sequence");
  });

  test("re-throws on db error so Workflow retries the step", async () => {
    spies.upsertChatMessageAndClearActiveStream.mockImplementationOnce(() =>
      Promise.reject(new Error("DB down")),
    );

    await expect(
      persistFinalAssistantMessage(
        "chat-1",
        makeAssistantMessage(),
        "wrun_abc",
      ),
    ).rejects.toThrow("DB down");
  });
});

// ─── refreshDiffCache ──────────────────────────────────────────────

describe("refreshDiffCache", () => {
  test("connects sandbox and computes diff", async () => {
    await refreshDiffCache("session-1", { type: "vercel" } as never);

    expect(spies.connectSandbox).toHaveBeenCalledTimes(1);
    expect(spies.computeAndCacheDiff).toHaveBeenCalledTimes(1);
  });

  test("does not throw on error", async () => {
    spies.connectSandbox.mockImplementationOnce(() =>
      Promise.reject(new Error("Sandbox unavailable")),
    );

    await refreshDiffCache("session-1", { type: "vercel" } as never);
  });
});

// ─── hasAutoCommitChangesStep ───────────────────────────────────────

describe("hasAutoCommitChangesStep", () => {
  test("returns false when git status is clean", async () => {
    sandboxExec.mockImplementationOnce(() =>
      Promise.resolve({ success: true, stdout: "" }),
    );

    await expect(
      hasAutoCommitChangesStep({
        sandboxState: { type: "vercel" } as never,
      }),
    ).resolves.toBe(false);
  });

  test("falls back to true when preflight fails", async () => {
    sandboxExec.mockImplementationOnce(() =>
      Promise.resolve({ success: false, stdout: "" }),
    );

    await expect(
      hasAutoCommitChangesStep({
        sandboxState: { type: "vercel" } as never,
      }),
    ).resolves.toBe(true);
  });
});

// ─── runAutoCommitStep ─────────────────────────────────────────────

describe("runAutoCommitStep", () => {
  test("connects sandbox and performs auto-commit", async () => {
    await runAutoCommitStep({
      userId: "user-1",
      sessionId: "session-1",
      sessionTitle: "My session",
      repoOwner: "acme",
      repoName: "repo",
      sandboxState: { type: "vercel" } as never,
    });

    expect(spies.connectSandbox).toHaveBeenCalledTimes(1);
    expect(spies.performAutoCommit).toHaveBeenCalledTimes(1);
    expect(spies.performAutoCommit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        sessionId: "session-1",
        sessionTitle: "My session",
        repoOwner: "acme",
        repoName: "repo",
      }),
    );
  });

  test("does not throw on error", async () => {
    spies.performAutoCommit.mockImplementationOnce(() =>
      Promise.reject(new Error("Git error")),
    );

    await runAutoCommitStep({
      userId: "user-1",
      sessionId: "session-1",
      sessionTitle: "My session",
      repoOwner: "acme",
      repoName: "repo",
      sandboxState: { type: "vercel" } as never,
    });
  });
});

describe("runAutoCreatePrStep", () => {
  test("connects sandbox and performs auto PR creation", async () => {
    await runAutoCreatePrStep({
      userId: "user-1",
      sessionId: "session-1",
      sessionTitle: "My session",
      repoOwner: "acme",
      repoName: "repo",
      sandboxState: { type: "vercel" } as never,
    });

    expect(spies.connectSandbox).toHaveBeenCalledTimes(1);
    expect(spies.performAutoCreatePr).toHaveBeenCalledTimes(1);
    expect(spies.performAutoCreatePr).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        sessionId: "session-1",
        sessionTitle: "My session",
        repoOwner: "acme",
        repoName: "repo",
      }),
    );
  });

  test("does not throw on error", async () => {
    spies.performAutoCreatePr.mockImplementationOnce(() =>
      Promise.reject(new Error("GitHub error")),
    );

    await runAutoCreatePrStep({
      userId: "user-1",
      sessionId: "session-1",
      sessionTitle: "My session",
      repoOwner: "acme",
      repoName: "repo",
      sandboxState: { type: "vercel" } as never,
    });
  });
});

describe("finalizeAbortedChatStep", () => {
  test("marks chat cancelled for workflowRunId and CAS-clears activeStreamId", async () => {
    await finalizeAbortedChatStep("chat-1", "wrun_abc");

    expect(spies.setChatRunStatus).toHaveBeenCalledWith("chat-1", "cancelled", {
      onlyIfActiveStreamId: "wrun_abc",
    });
    expect(spies.compareAndSetChatActiveStreamId).toHaveBeenCalledWith(
      "chat-1",
      "wrun_abc",
      null,
    );
    expect(spies.failActiveChatRun).not.toHaveBeenCalled();
  });

  test("does not throw when DB update fails", async () => {
    spies.setChatRunStatus.mockImplementationOnce(() =>
      Promise.reject(new Error("DB down")),
    );

    await finalizeAbortedChatStep("chat-1", "wrun_abc");
  });
});

test("expired managed chat queue returns clear denial before any dequeue or status write", async () => {
  const saved = [{ id: "queued-1", text: "Continue work", payload: {} }];
  queueChat = {
    id: "chat-1",
    sessionId: "session-1",
    status: "completed",
    activeStreamId: null,
    queuedPrompts: saved,
  };
  finalizationSession = {
    id: "session-1",
    userId: "user-1",
    status: "running",
    kind: "automation",
  };
  const result = await startNextQueuedWorkflowInternal({
    chatId: "chat-1",
    sessionId: "session-1",
    userId: "user-1",
    requestUrl: "https://fixture.invalid",
    authSession: null,
  });
  expect(result).toEqual({
    started: false,
    blockedReason: "Paid plan required.",
  });
  expect(queueChat.queuedPrompts).toEqual(saved);
  expect(spies.createChatMessageIfNotExists).not.toHaveBeenCalled();
  expect(spies.setChatRunStatus).not.toHaveBeenCalled();
  expect(spies.claimChatActiveStreamId).not.toHaveBeenCalled();
});

import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { WebAgentUIMessage } from "@/app/types";

mock.module("server-only", () => ({}));

type ChatRow = {
  id: string;
  sessionId: string;
  status: string;
  activeStreamId: string | null;
};

let chatRow: ChatRow = {
  id: "chat-1",
  sessionId: "sess-1",
  status: "running",
  activeStreamId: "wrun_seg_1",
};

const callOrder: string[] = [];
const cancelledRunIds: string[] = [];
let startedPayloads: unknown[] = [];
let simulateSegment2WinsRaceBeforeCas = false;
let simulateHijackBeforeCas = false;
let simulateCasResponseLost = false;
let simulateCancelBeforeCas = false;
let checkpointFailure: "error" | "conflict" | "lost_ack" | null = null;
let simulateReadOnlyFailure = false;

const realDbSessions = await import("@/lib/db/sessions");
const realCreditLedger = await import("@/lib/billing/credit-ledger");

mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  getChatById: mock(async () => ({ ...chatRow })),
  getChatMessages: mock(async () => []),
  upsertChatMessageScoped: mock(async () => {
    if (checkpointFailure === "error" || checkpointFailure === "lost_ack")
      throw new Error("fixture checkpoint write lost");
    return {
      status: checkpointFailure === "conflict" ? "conflict" : "updated",
    };
  }),
  confirmContinuationCheckpointScoped: mock(async () => {
    if (simulateReadOnlyFailure)
      throw new Error("fixture readback unavailable");
    if (
      chatRow.status === "cancelled" ||
      chatRow.activeStreamId === "wrun_unrelated"
    )
      return "ownership_lost";
    return checkpointFailure === "error" || checkpointFailure === "conflict"
      ? "unconfirmed"
      : "confirmed";
  }),
  updateChatAssistantActivity: mock(async () => undefined),
  touchChatRunHeartbeat: mock(async () => undefined),
  setChatRunStatus: mock(async (_chatId: string, status: string) => {
    chatRow.status = status;
  }),
  claimChatActiveStreamAndMarkRunning: mock(
    async (_chatId: string, runId: string, previousRunId?: string | null) => {
      if (chatRow.status === "cancelled") return false;
      if (
        chatRow.activeStreamId === null ||
        chatRow.activeStreamId === runId ||
        (previousRunId && chatRow.activeStreamId === previousRunId)
      ) {
        chatRow.activeStreamId = runId;
        chatRow.status = "running";
        return true;
      }
      return false;
    },
  ),
  claimChatActiveStreamId: mock(async (_chatId: string, runId: string) => {
    if (chatRow.activeStreamId === null || chatRow.activeStreamId === runId) {
      chatRow.activeStreamId = runId;
      return true;
    }
    return false;
  }),
  compareAndSetChatActiveStreamId: mock(
    async (
      _chatId: string,
      expected: string | null,
      next: string | null,
      guards?: { onlyIfNotCancelled?: boolean },
    ) => {
      if (guards?.onlyIfNotCancelled && chatRow.status === "cancelled")
        return false;
      if (simulateCasResponseLost) {
        simulateCasResponseLost = false;
        if (chatRow.activeStreamId === expected) chatRow.activeStreamId = next;
        throw new Error("DB response lost");
      }
      if (chatRow.activeStreamId === expected) {
        chatRow.activeStreamId = next;
        return true;
      }
      return false;
    },
  ),
}));

mock.module("@/lib/billing/credit-ledger", () => ({
  ...realCreditLedger,
  releaseUserBillingTurn: mock(async (_userId: string, runId: string) => {
    callOrder.push(`releaseUserBillingTurn:${runId}`);
  }),
}));

mock.module("workflow/api", () => ({
  start: mock(async (_fn: unknown, args: unknown[]) => {
    callOrder.push("workflow.start");
    startedPayloads.push(args[0]);
    const nextRunId =
      (args[0] as { previousWorkflowRunId?: string }).previousWorkflowRunId ===
      "wrun_seg_2"
        ? "wrun_seg_3"
        : "wrun_seg_2";
    if (simulateCancelBeforeCas) chatRow.status = "cancelled";
    if (simulateSegment2WinsRaceBeforeCas) {
      // Simulate segment 2's claimActiveStream running before segment 1's CAS
      chatRow.activeStreamId = nextRunId;
    } else if (simulateHijackBeforeCas) {
      chatRow.activeStreamId = "wrun_other_hijack";
    }
    return { runId: nextRunId };
  }),
  getRun: mock((runId: string) => ({
    cancel: mock(async () => {
      cancelledRunIds.push(runId);
    }),
  })),
}));

const { claimActiveStream, continueAgentWorkflowSegmentStep } =
  await import("./chat-post-finish");

function makePendingAssistant(): WebAgentUIMessage {
  return {
    id: "asst-1",
    role: "assistant",
    parts: [{ type: "text", text: "Working on step 50..." }],
  };
}

describe("Vercel Workflow background segment chaining", () => {
  beforeEach(() => {
    chatRow = {
      id: "chat-1",
      sessionId: "sess-1",
      status: "running",
      activeStreamId: "wrun_seg_1",
    };
    callOrder.length = 0;
    cancelledRunIds.length = 0;
    startedPayloads = [];
    simulateSegment2WinsRaceBeforeCas = false;
    simulateHijackBeforeCas = false;
    simulateCasResponseLost = false;
    simulateCancelBeforeCas = false;
    checkpointFailure = null;
    simulateReadOnlyFailure = false;
  });

  test("claimActiveStream atomically promotes activeStreamId when segment 2 starts before segment 1 CAS", async () => {
    const result = await claimActiveStream(
      "chat-1",
      "wrun_seg_2",
      undefined,
      "asst-1",
      "wrun_seg_1",
      null,
    );

    expect(result).toBe("claimed");
    expect(chatRow.activeStreamId).toBe("wrun_seg_2");
    expect(chatRow.status).toBe("running");
  });

  test("claimActiveStream returns conflict when chat was cancelled before segment 2 claimed", async () => {
    chatRow.status = "cancelled";

    const result = await claimActiveStream(
      "chat-1",
      "wrun_seg_2",
      undefined,
      "asst-1",
      "wrun_seg_1",
      null,
    );

    expect(result).toBe("conflict");
    expect(chatRow.activeStreamId).toBe("wrun_seg_1");
  });

  test("claimActiveStream returns conflict when an unrelated run owns activeStreamId", async () => {
    chatRow.activeStreamId = "wrun_unrelated";

    const result = await claimActiveStream(
      "chat-1",
      "wrun_seg_2",
      undefined,
      "asst-1",
      "wrun_seg_1",
      null,
    );

    expect(result).toBe("conflict");
    expect(chatRow.activeStreamId).toBe("wrun_unrelated");
  });

  test.each(["error", "conflict"] as const)(
    "unconfirmed checkpoint blocks successor on %s",
    async (failure) => {
      checkpointFailure = failure;
      const result = await continueAgentWorkflowSegmentStep({
        chatId: "chat-1",
        sessionId: "sess-1",
        userId: "user-1",
        requestUrl: "https://entry.app/api/chat",
        authSession: null,
        currentWorkflowRunId: "wrun_seg_1",
        assistantId: "asst-1",
        pendingAssistantResponse: makePendingAssistant(),
        turnStartedAt: 1_700_000_000_000,
        nextStepOffset: 50,
      });
      expect(result).toEqual({ continued: false, checkpointUnconfirmed: true });
      expect(callOrder).toEqual([]);
      expect(startedPayloads).toEqual([]);
      expect(chatRow.activeStreamId).toBe("wrun_seg_1");
    },
  );

  test("lost checkpoint write ack can hand off once on independently confirmed exact row", async () => {
    checkpointFailure = "lost_ack";
    const result = await continueAgentWorkflowSegmentStep({
      chatId: "chat-1",
      sessionId: "sess-1",
      userId: "user-1",
      requestUrl: "https://entry.app/api/chat",
      authSession: null,
      currentWorkflowRunId: "wrun_seg_1",
      assistantId: "asst-1",
      pendingAssistantResponse: makePendingAssistant(),
      turnStartedAt: 1_700_000_000_000,
      nextStepOffset: 50,
    });
    expect(result).toEqual({ continued: true, nextRunId: "wrun_seg_2" });
    expect(startedPayloads).toHaveLength(1);
  });
  test("a successful checkpoint write cannot hand off on readback failure", async () => {
    simulateReadOnlyFailure = true;
    const result = await continueAgentWorkflowSegmentStep({
      chatId: "chat-1",
      sessionId: "sess-1",
      userId: "user-1",
      requestUrl: "https://entry.app/api/chat",
      authSession: null,
      currentWorkflowRunId: "wrun_seg_1",
      assistantId: "asst-1",
      pendingAssistantResponse: makePendingAssistant(),
      turnStartedAt: 1_700_000_000_000,
      nextStepOffset: 50,
    });
    expect(result).toEqual({ continued: false, checkpointUnconfirmed: true });
    expect(callOrder).toEqual([]);
  });
  test("continueAgentWorkflowSegmentStep releases billing lease BEFORE starting segment 2 and hands off cleanly", async () => {
    const res = await continueAgentWorkflowSegmentStep({
      chatId: "chat-1",
      sessionId: "sess-1",
      userId: "user-1",
      requestUrl: "https://entry.app/api/chat",
      authSession: null,
      currentWorkflowRunId: "wrun_seg_1",
      assistantId: "asst-1",
      pendingAssistantResponse: makePendingAssistant(),
      turnStartedAt: 1_700_000_000_000,
      nextStepOffset: 50,
      maxSteps: 2000,
    });

    expect(res).toEqual({ continued: true, nextRunId: "wrun_seg_2" });
    expect(chatRow.activeStreamId).toBe("wrun_seg_2");
    expect(cancelledRunIds).toEqual([]);
    // Critical race-prevention invariant: billing lease MUST be released before start()
    expect(callOrder).toEqual([
      "releaseUserBillingTurn:wrun_seg_1",
      "workflow.start",
    ]);
    expect(startedPayloads[0]).toEqual(
      expect.objectContaining({
        messages: [],
        isContinuationSegment: true,
        previousWorkflowRunId: "wrun_seg_1",
        assistantId: "asst-1",
        turnStartedAt: 1_700_000_000_000,
        stepOffset: 50,
        maxSteps: 2000,
      }),
    );
  });

  test("managed review's launch ID survives subsequent segment handoff", async () => {
    const first = await continueAgentWorkflowSegmentStep({
      chatId: "chat-1",
      sessionId: "sess-1",
      userId: "user-1",
      requestUrl: "https://entry.app/api/chat",
      authSession: null,
      currentWorkflowRunId: "wrun_seg_1",
      assistantId: "asst-1",
      pendingAssistantResponse: makePendingAssistant(),
      turnStartedAt: 1_700_000_000_000,
      nextStepOffset: 50,
      prReviewRunId: "review-1",
      managedReviewOriginRunId: "wrun_seg_1",
    });
    expect(first.continued).toBe(true);
    const origin = (startedPayloads[0] as { managedReviewOriginRunId: string })
      .managedReviewOriginRunId;
    expect(origin).toBe("wrun_seg_1");
    const second = await continueAgentWorkflowSegmentStep({
      chatId: "chat-1",
      sessionId: "sess-1",
      userId: "user-1",
      requestUrl: "https://entry.app/api/chat",
      authSession: null,
      currentWorkflowRunId: "wrun_seg_2",
      assistantId: "asst-1",
      pendingAssistantResponse: makePendingAssistant(),
      turnStartedAt: 1_700_000_000_000,
      nextStepOffset: 100,
      prReviewRunId: "review-1",
      managedReviewOriginRunId: origin,
    });
    expect(second).toEqual({ continued: true, nextRunId: "wrun_seg_3" });
    expect(chatRow.activeStreamId).toBe("wrun_seg_3");
    expect(startedPayloads[1]).toMatchObject({
      managedReviewOriginRunId: "wrun_seg_1",
      previousWorkflowRunId: "wrun_seg_2",
      isContinuationSegment: true,
    });
  });

  test("continueAgentWorkflowSegmentStep succeeds without cancelling when segment 2 already promoted activeStreamId", async () => {
    simulateSegment2WinsRaceBeforeCas = true;

    const res = await continueAgentWorkflowSegmentStep({
      chatId: "chat-1",
      sessionId: "sess-1",
      userId: "user-1",
      requestUrl: "https://entry.app/api/chat",
      authSession: null,
      currentWorkflowRunId: "wrun_seg_1",
      assistantId: "asst-1",
      pendingAssistantResponse: makePendingAssistant(),
      turnStartedAt: 1_700_000_000_000,
      nextStepOffset: 50,
    });

    expect(res).toEqual({ continued: true, nextRunId: "wrun_seg_2" });
    expect(cancelledRunIds).toEqual([]);
    expect(chatRow.activeStreamId).toBe("wrun_seg_2");
  });

  test("continueAgentWorkflowSegmentStep aborts handoff when user stopped the chat", async () => {
    chatRow.status = "cancelled";

    const res = await continueAgentWorkflowSegmentStep({
      chatId: "chat-1",
      sessionId: "sess-1",
      userId: "user-1",
      requestUrl: "https://entry.app/api/chat",
      authSession: null,
      currentWorkflowRunId: "wrun_seg_1",
      assistantId: "asst-1",
      pendingAssistantResponse: makePendingAssistant(),
      turnStartedAt: 1_700_000_000_000,
      nextStepOffset: 50,
    });

    expect(res).toEqual({ continued: false });
    expect(startedPayloads).toHaveLength(0);
  });

  test("continueAgentWorkflowSegmentStep cancels segment 2 if an unrelated run took over during handoff", async () => {
    simulateHijackBeforeCas = true;

    const res = await continueAgentWorkflowSegmentStep({
      chatId: "chat-1",
      sessionId: "sess-1",
      userId: "user-1",
      requestUrl: "https://entry.app/api/chat",
      authSession: null,
      currentWorkflowRunId: "wrun_seg_1",
      assistantId: "asst-1",
      pendingAssistantResponse: makePendingAssistant(),
      turnStartedAt: 1_700_000_000_000,
      nextStepOffset: 50,
    });

    expect(res).toEqual({ continued: false });
    expect(cancelledRunIds).toEqual(["wrun_seg_2"]);
    expect(chatRow.activeStreamId).toBe("wrun_other_hijack");
  });
});

test("lost CAS response after successful swap must not cancel successor", async () => {
  chatRow = {
    id: "chat-1",
    sessionId: "sess-1",
    status: "running",
    activeStreamId: "wrun_seg_1",
  };
  cancelledRunIds.length = 0;
  simulateCasResponseLost = true;
  simulateHijackBeforeCas = false;
  simulateSegment2WinsRaceBeforeCas = false;
  const result = await continueAgentWorkflowSegmentStep({
    chatId: "chat-1",
    sessionId: "sess-1",
    userId: "user-1",
    requestUrl: "https://entry.app/api/chat",
    authSession: null,
    currentWorkflowRunId: "wrun_seg_1",
    assistantId: "asst-1",
    pendingAssistantResponse: makePendingAssistant(),
    turnStartedAt: 1,
    nextStepOffset: 50,
  });
  expect(result).toEqual({ continued: true, nextRunId: "wrun_seg_2" });
  expect(cancelledRunIds).toEqual([]);
});
test("cancelled chat cannot be promoted to successor during handoff", async () => {
  chatRow = {
    id: "chat-1",
    sessionId: "sess-1",
    status: "running",
    activeStreamId: "wrun_seg_1",
  };
  cancelledRunIds.length = 0;
  simulateCancelBeforeCas = true;
  const result = await continueAgentWorkflowSegmentStep({
    chatId: "chat-1",
    sessionId: "sess-1",
    userId: "user-1",
    requestUrl: "https://entry.app/api/chat",
    authSession: null,
    currentWorkflowRunId: "wrun_seg_1",
    assistantId: "asst-1",
    pendingAssistantResponse: makePendingAssistant(),
    turnStartedAt: 1,
    nextStepOffset: 50,
  });
  expect(result).toEqual({ continued: false });
  expect(cancelledRunIds).toEqual(["wrun_seg_2"]);
  expect(chatRow.activeStreamId).toBe("wrun_seg_1");
});

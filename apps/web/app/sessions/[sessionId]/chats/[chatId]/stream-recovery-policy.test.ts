import { describe, expect, test } from "bun:test";
import type { WebAgentUIMessage } from "@/app/types";
import { StreamDivergenceTracker } from "@/lib/chat/stream-divergence-tracker";
import {
  CONTINUE_AFTER_ERROR_PROMPT,
  STREAM_RECOVERY_MIN_INTERVAL_MS,
  STREAM_RECOVERY_STALL_MS,
  getDeadTurnRetryAction,
  getEffectiveAssistantCheckpointRevision,
  getTerminalSnapshotExpectation,
  matchesTerminalSnapshotExpectation,
  getStreamRecoveryDecision,
  getStreamRecoveryDelayMs,
  isChatStreamingProbeResponse,
  shouldScheduleStallRecovery,
  shouldAttachErroredServerStream,
  shouldRetryPassiveSnapshot,
  TERMINAL_SNAPSHOT_RETRY_MS,
} from "./stream-recovery-policy";

describe("getStreamRecoveryDecision", () => {
  const now = 50_000;

  test("blocks recovery while cooldown is active", () => {
    const decision = getStreamRecoveryDecision({
      now,
      lastRecoveryAt: now - STREAM_RECOVERY_MIN_INTERVAL_MS + 1,
      status: "error",
      hasAssistantRenderableContent: false,
      inFlightStartedAt: now - STREAM_RECOVERY_STALL_MS,
      isProbeInFlight: false,
    });

    expect(decision).toBe("none");
  });

  test("retries immediately when in error after cooldown", () => {
    const decision = getStreamRecoveryDecision({
      now,
      lastRecoveryAt: now - STREAM_RECOVERY_MIN_INTERVAL_MS,
      status: "error",
      hasAssistantRenderableContent: false,
      inFlightStartedAt: now - STREAM_RECOVERY_STALL_MS,
      isProbeInFlight: false,
    });

    expect(decision).toBe("retry-error");
  });

  test("continues passive polling after an error has already consumed its retry", () => {
    const input = {
      now,
      lastRecoveryAt: now - STREAM_RECOVERY_MIN_INTERVAL_MS,
      status: "error" as const,
      hasAssistantRenderableContent: false,
      inFlightStartedAt: null,
      isProbeInFlight: false,
      isVisibilityRecovery: true,
      hasAutoRetriedCurrentError: true,
    };
    expect(getStreamRecoveryDecision(input)).toBe("probe");
    expect(getStreamRecoveryDecision({ ...input, isProbeInFlight: true })).toBe(
      "none",
    );
    expect(
      getStreamRecoveryDecision({ ...input, isVisibilityRecovery: false }),
    ).toBe("none");
    expect(
      getStreamRecoveryDecision({
        ...input,
        hasAutoRetriedCurrentError: false,
      }),
    ).toBe("retry-error");
  });

  test("does not start another errored attachment for the same server owner or while attaching", () => {
    const observation = {
      operationActive: false,
      previouslyAttached: true,
      previousAttachedStreamId: "run-a",
      serverActiveStreamId: "run-a",
    };
    expect(shouldAttachErroredServerStream(observation)).toBe(false);
    expect(
      shouldAttachErroredServerStream({
        ...observation,
        serverActiveStreamId: "run-b",
      }),
    ).toBe(true);
    expect(
      shouldAttachErroredServerStream({
        ...observation,
        previouslyAttached: false,
      }),
    ).toBe(true);
    expect(
      shouldAttachErroredServerStream({
        ...observation,
        serverActiveStreamId: "run-b",
        operationActive: true,
      }),
    ).toBe(false);
  });

  test("does not probe unless chat is still submitted with no content", () => {
    const decision = getStreamRecoveryDecision({
      now,
      lastRecoveryAt: now - STREAM_RECOVERY_MIN_INTERVAL_MS,
      status: "streaming",
      hasAssistantRenderableContent: false,
      inFlightStartedAt: now - STREAM_RECOVERY_STALL_MS,
      isProbeInFlight: false,
    });

    expect(decision).toBe("none");
  });

  test("does not probe if assistant content is already visible", () => {
    const decision = getStreamRecoveryDecision({
      now,
      lastRecoveryAt: now - STREAM_RECOVERY_MIN_INTERVAL_MS,
      status: "submitted",
      hasAssistantRenderableContent: true,
      inFlightStartedAt: now - STREAM_RECOVERY_STALL_MS,
      isProbeInFlight: false,
    });

    expect(decision).toBe("none");
  });

  test("does not probe before the stall threshold is reached", () => {
    const decision = getStreamRecoveryDecision({
      now,
      lastRecoveryAt: now - STREAM_RECOVERY_MIN_INTERVAL_MS,
      status: "submitted",
      hasAssistantRenderableContent: false,
      inFlightStartedAt: now - STREAM_RECOVERY_STALL_MS + 1,
      isProbeInFlight: false,
    });

    expect(decision).toBe("none");
  });

  test("does not probe while another probe is in flight", () => {
    const decision = getStreamRecoveryDecision({
      now,
      lastRecoveryAt: now - STREAM_RECOVERY_MIN_INTERVAL_MS,
      status: "submitted",
      hasAssistantRenderableContent: false,
      inFlightStartedAt: now - STREAM_RECOVERY_STALL_MS,
      isProbeInFlight: true,
    });

    expect(decision).toBe("none");
  });

  test("does not probe while a submitted stream appears stalled", () => {
    const decision = getStreamRecoveryDecision({
      now,
      lastRecoveryAt: now - STREAM_RECOVERY_MIN_INTERVAL_MS,
      status: "submitted",
      hasAssistantRenderableContent: false,
      inFlightStartedAt: now - STREAM_RECOVERY_STALL_MS,
      isProbeInFlight: false,
    });

    expect(decision).toBe("none");
  });

  test("probes on visibility recovery when chat is ready", () => {
    const decision = getStreamRecoveryDecision({
      now,
      lastRecoveryAt: now - STREAM_RECOVERY_MIN_INTERVAL_MS,
      status: "ready",
      hasAssistantRenderableContent: true,
      inFlightStartedAt: null,
      isProbeInFlight: false,
      isVisibilityRecovery: true,
    });

    expect(decision).toBe("probe");
  });

  test("does not probe on visibility recovery when already probing", () => {
    const decision = getStreamRecoveryDecision({
      now,
      lastRecoveryAt: now - STREAM_RECOVERY_MIN_INTERVAL_MS,
      status: "ready",
      hasAssistantRenderableContent: true,
      inFlightStartedAt: null,
      isProbeInFlight: true,
      isVisibilityRecovery: true,
    });

    expect(decision).toBe("none");
  });

  test("does not probe ready status without visibility flag", () => {
    const decision = getStreamRecoveryDecision({
      now,
      lastRecoveryAt: now - STREAM_RECOVERY_MIN_INTERVAL_MS,
      status: "ready",
      hasAssistantRenderableContent: true,
      inFlightStartedAt: null,
      isProbeInFlight: false,
      isVisibilityRecovery: false,
    });

    expect(decision).toBe("none");
  });

  test("ignores visibility/poll probe while status is submitted during initial POST grace window", () => {
    const decision = getStreamRecoveryDecision({
      now,
      lastRecoveryAt: now - STREAM_RECOVERY_MIN_INTERVAL_MS,
      status: "submitted",
      hasAssistantRenderableContent: false,
      inFlightStartedAt: now - 500,
      isProbeInFlight: false,
      isVisibilityRecovery: true,
    });

    expect(decision).toBe("none");
  });

  test("ignores visibility/poll probe while status is submitted with an active POST request before inFlightStartedAt is recorded", () => {
    const decision = getStreamRecoveryDecision({
      now,
      lastRecoveryAt: now - STREAM_RECOVERY_MIN_INTERVAL_MS,
      status: "submitted",
      hasAssistantRenderableContent: false,
      inFlightStartedAt: null,
      isProbeInFlight: false,
      isVisibilityRecovery: true,
      hasActiveSendMessages: true,
    });

    expect(decision).toBe("none");
  });

  test("allows visibility/poll probe once submitted grace window expires even if POST stream stays hung", () => {
    const decision = getStreamRecoveryDecision({
      now,
      lastRecoveryAt: now - STREAM_RECOVERY_MIN_INTERVAL_MS,
      status: "submitted",
      hasAssistantRenderableContent: false,
      inFlightStartedAt: now - 30_000,
      isProbeInFlight: false,
      isVisibilityRecovery: true,
      hasActiveSendMessages: true,
    });

    expect(decision).toBe("probe");
  });

  test("allows visibility probe once submitted grace window expires and no active POST exists", () => {
    const decision = getStreamRecoveryDecision({
      now,
      lastRecoveryAt: now - STREAM_RECOVERY_MIN_INTERVAL_MS,
      status: "submitted",
      hasAssistantRenderableContent: false,
      inFlightStartedAt: now - 20_000,
      isProbeInFlight: false,
      isVisibilityRecovery: true,
      hasActiveSendMessages: false,
    });

    expect(decision).toBe("probe");
  });
});

describe("shouldScheduleStallRecovery", () => {
  test("does not schedule stall recovery during an active request", () => {
    expect(
      shouldScheduleStallRecovery({
        isChatInFlight: false,
        hasAssistantRenderableContent: false,
        isDocumentVisible: true,
      }),
    ).toBe(false);

    expect(
      shouldScheduleStallRecovery({
        isChatInFlight: true,
        hasAssistantRenderableContent: true,
        isDocumentVisible: true,
      }),
    ).toBe(false);

    expect(
      shouldScheduleStallRecovery({
        isChatInFlight: true,
        hasAssistantRenderableContent: false,
        isDocumentVisible: false,
      }),
    ).toBe(false);

    expect(
      shouldScheduleStallRecovery({
        isChatInFlight: true,
        hasAssistantRenderableContent: false,
        isDocumentVisible: true,
      }),
    ).toBe(false);
  });
});

describe("getStreamRecoveryDelayMs", () => {
  test("returns full stall delay when start time is unknown", () => {
    expect(
      getStreamRecoveryDelayMs({
        now: 30_000,
        inFlightStartedAt: null,
      }),
    ).toBe(STREAM_RECOVERY_STALL_MS);
  });

  test("returns remaining stall delay when turn is in progress", () => {
    expect(
      getStreamRecoveryDelayMs({
        now: 30_000,
        inFlightStartedAt: 27_500,
      }),
    ).toBe(1_500);
  });

  test("clamps delay to zero after stall threshold", () => {
    expect(
      getStreamRecoveryDelayMs({
        now: 30_000,
        inFlightStartedAt: 10_000,
      }),
    ).toBe(0);
  });
});

describe("isChatStreamingProbeResponse", () => {
  test("accepts valid probe payload", () => {
    expect(
      isChatStreamingProbeResponse({
        chats: [
          { id: "chat-1", isStreaming: true },
          { id: "chat-2", isStreaming: false },
        ],
      }),
    ).toBe(true);
  });

  test("rejects invalid payloads", () => {
    expect(isChatStreamingProbeResponse(null)).toBe(false);
    expect(isChatStreamingProbeResponse({})).toBe(false);
    expect(
      isChatStreamingProbeResponse({
        chats: [{ id: "chat-1", isStreaming: "yes" }],
      }),
    ).toBe(false);
  });
});

describe("getDeadTurnRetryAction (hard strategy)", () => {
  test("regenerates when the last message is a user message (no output yet)", () => {
    const action = getDeadTurnRetryAction(
      [{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }],
      "hard",
    );
    expect(action).toBe("regenerate");
  });

  test("regenerates when the last assistant message is empty", () => {
    const action = getDeadTurnRetryAction(
      [
        { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
        { id: "a1", role: "assistant", parts: [] },
      ],
      "hard",
    );
    expect(action).toBe("regenerate");
  });

  test("regenerates when the last assistant message is only step-start parts", () => {
    const action = getDeadTurnRetryAction(
      [
        { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
        { id: "a1", role: "assistant", parts: [{ type: "step-start" }] },
      ],
      "hard",
    );
    expect(action).toBe("regenerate");
  });

  test("regenerates when the last assistant message is only the friendly error notice", () => {
    const action = getDeadTurnRetryAction(
      [
        { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
        {
          id: "a1",
          role: "assistant",
          parts: [
            {
              type: "text",
              text: "The AI provider is temporarily unavailable. Please try again in a moment.",
            },
          ],
        },
      ],
      "hard",
    );
    expect(action).toBe("regenerate");
  });

  test("regenerates for a friendly timeout error notice", () => {
    const action = getDeadTurnRetryAction(
      [
        { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
        {
          id: "a1",
          role: "assistant",
          parts: [
            {
              type: "text",
              text: "The request took too long and timed out. Please try again.",
            },
          ],
        },
      ],
      "hard",
    );
    expect(action).toBe("regenerate");
  });

  test("regenerates when the last assistant message has completed tool calls without injecting a synthetic continue prompt", () => {
    const action = getDeadTurnRetryAction(
      [
        { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
        {
          id: "a1",
          role: "assistant",
          parts: [
            { type: "step-start" },
            {
              type: "tool-bash",
              toolCallId: "tc1",
              state: "output-available",
              input: { command: "ls" },
              output: {
                success: true,
                exitCode: 0,
                stdout: "file.txt",
                stderr: "",
              },
            },
          ],
        },
      ],
      "hard",
    );
    expect(action).toBe("regenerate");
  });

  test("regenerates when the last assistant message has partial text without injecting a synthetic continue prompt", () => {
    const action = getDeadTurnRetryAction(
      [
        { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
        {
          id: "a1",
          role: "assistant",
          parts: [
            { type: "text", text: "Let me look at your project files first." },
          ],
        },
      ],
      "hard",
    );
    expect(action).toBe("regenerate");
  });

  test("regenerates when the last assistant message has data parts", () => {
    const action = getDeadTurnRetryAction(
      [
        { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
        {
          id: "a1",
          role: "assistant",
          parts: [
            {
              type: "data-workspace-status",
              id: "d1",
              data: { status: "setting-up", message: "Preparing workspace" },
            },
          ],
        },
      ],
      "hard",
    );
    expect(action).toBe("regenerate");
  });

  test("regenerates when an error notice coexists with partial work", () => {
    const action = getDeadTurnRetryAction(
      [
        { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
        {
          id: "a1",
          role: "assistant",
          parts: [
            {
              type: "tool-bash",
              toolCallId: "tc1",
              state: "output-available",
              input: { command: "ls" },
              output: {
                success: true,
                exitCode: 0,
                stdout: "file.txt",
                stderr: "",
              },
            },
            {
              type: "text",
              text: "Something went wrong while generating a response. Please try again -- if this keeps happening, try switching models.",
            },
          ],
        },
      ],
      "hard",
    );
    expect(action).toBe("regenerate");
  });
});

describe("getDeadTurnRetryAction (soft strategy / auto recovery)", () => {
  const partialWorkMessages: WebAgentUIMessage[] = [
    { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
    {
      id: "a1",
      role: "assistant",
      parts: [
        {
          type: "tool-bash",
          toolCallId: "tc1",
          state: "output-available",
          input: { command: "ls" },
          output: { success: true, exitCode: 0, stdout: "f", stderr: "" },
        },
      ],
    },
  ];

  test("soft recovery leaves a dead turn with partial work untouched", () => {
    expect(getDeadTurnRetryAction(partialWorkMessages, "soft")).toBe("none");
  });

  test("manual retry regenerates a dead turn cleanly without synthetic prompt injection", () => {
    expect(getDeadTurnRetryAction(partialWorkMessages, "hard")).toBe(
      "regenerate",
    );
  });

  test("does nothing when the dead turn has no partial work", () => {
    expect(
      getDeadTurnRetryAction(
        [
          { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
          { id: "a1", role: "assistant", parts: [] },
        ],
        "soft",
      ),
    ).toBe("none");
  });

  test("does nothing when the last message is the friendly error notice", () => {
    expect(
      getDeadTurnRetryAction(
        [
          { id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] },
          {
            id: "a1",
            role: "assistant",
            parts: [
              {
                type: "text",
                text: "Something went wrong while generating a response. Please try again -- if this keeps happening, try switching models.",
              },
            ],
          },
        ],
        "soft",
      ),
    ).toBe("none");
  });

  test("never auto-regenerates a turn with no output at all", () => {
    expect(
      getDeadTurnRetryAction(
        [{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }],
        "soft",
      ),
    ).toBe("none");
  });
});

describe("getDeadTurnRetryAction (stacking guard)", () => {
  const messagesAfterFailedContinue: WebAgentUIMessage[] = [
    { id: "u1", role: "user", parts: [{ type: "text", text: "build it" }] },
    {
      id: "a1",
      role: "assistant",
      parts: [{ type: "text", text: "I have started building." }],
    },
    {
      id: "u2",
      role: "user",
      parts: [{ type: "text", text: CONTINUE_AFTER_ERROR_PROMPT }],
    },
  ];

  test("soft does not stack a second continuation prompt", () => {
    expect(getDeadTurnRetryAction(messagesAfterFailedContinue, "soft")).toBe(
      "none",
    );
  });

  test("hard resubmits the existing prompt instead of stacking", () => {
    expect(getDeadTurnRetryAction(messagesAfterFailedContinue, "hard")).toBe(
      "regenerate",
    );
  });

  test("a user message that merely looks similar is not treated as the prompt", () => {
    expect(
      getDeadTurnRetryAction(
        [
          {
            id: "u1",
            role: "user",
            parts: [{ type: "text", text: "build it" }],
          },
          {
            id: "a1",
            role: "assistant",
            parts: [{ type: "text", text: "I have started building." }],
          },
          {
            id: "u2",
            role: "user",
            parts: [
              {
                type: "text",
                text: "Continue from exactly where you left off, but also add tests",
              },
            ],
          },
        ],
        "soft",
      ),
    ).toBe("none");
  });
});

describe("CONTINUE_AFTER_ERROR_PROMPT", () => {
  test("is empty so no synthetic generic continuation prompt is ever injected", () => {
    expect(CONTINUE_AFTER_ERROR_PROMPT).toBe("");
  });
});

describe("automatic dead-turn recovery", () => {
  test("never regenerates or sends a new prompt even if a hard strategy was requested", () => {
    expect(getDeadTurnRetryAction([], "hard", true)).toBe("none");
    expect(getDeadTurnRetryAction([], "soft", true)).toBe("none");
    expect(getDeadTurnRetryAction([], "hard", false)).toBe("regenerate");
  });
});

describe("mixed deployment checkpoint progress", () => {
  const active = {
    id: "chat",
    isStreaming: true,
    activeStreamId: "current",
    assistantCheckpointRevision: 0,
  };
  const identity = {
    workflowRunId: "current",
    assistantMessageId: "assistant",
  };
  test("pinned writer without marker or with prior-run marker uses legacy progress", () => {
    expect(getEffectiveAssistantCheckpointRevision(active)).toBeUndefined();
    expect(
      getEffectiveAssistantCheckpointRevision({
        ...active,
        activeAssistantIdentity: null,
      }),
    ).toBeUndefined();
    expect(
      getEffectiveAssistantCheckpointRevision({
        ...active,
        activeAssistantIdentity: { ...identity, workflowRunId: "prior" },
      }),
    ).toBeUndefined();
  });
  test("matching current-run marker and inactive states retain revision semantics", () => {
    expect(
      getEffectiveAssistantCheckpointRevision({
        ...active,
        activeAssistantIdentity: identity,
      }),
    ).toBe(0);
    expect(
      getEffectiveAssistantCheckpointRevision({
        ...active,
        activeAssistantIdentity: identity,
        assistantCheckpointRevision: null,
      }),
    ).toBeNull();
    expect(
      getEffectiveAssistantCheckpointRevision({
        ...active,
        isStreaming: false,
        activeStreamId: null,
      }),
    ).toBe(0);
    expect(
      getEffectiveAssistantCheckpointRevision({
        ...active,
        activeStreamId: null,
      }),
    ).toBe(0);
  });
  test("old live writer with frozen revision reconnects from two real legacy advances", () => {
    const tracker = new StreamDivergenceTracker();
    const probe = (now: number) =>
      tracker.evaluate({
        now,
        serverUpdatedAt: new Date(now).toISOString(),
        serverAssistantCheckpointRevision:
          getEffectiveAssistantCheckpointRevision(active),
        serverActiveStreamId: "current",
        clientActiveWorkflowRunId: "current",
        clientLastUiChunkAt: 99000,
        clientLastTransportByteAt: now,
        inFlightStartedAt: 90000,
        isVisibilityRecovery: false,
      });
    expect(probe(100000)).toEqual({ kind: "none" });
    expect(probe(102500)).toEqual({ kind: "none" });
    expect(probe(105000)).toEqual({
      kind: "reconnect",
      reason: "server-ahead-of-stream",
    });
  });
  test("new live writer with same revision ignores timestamp-only heartbeats", () => {
    const tracker = new StreamDivergenceTracker();
    for (let now = 100000; now < 125000; now += 2500) {
      expect(
        tracker.evaluate({
          now,
          serverUpdatedAt: new Date(now).toISOString(),
          serverAssistantCheckpointRevision:
            getEffectiveAssistantCheckpointRevision({
              ...active,
              activeAssistantIdentity: identity,
            }),
          serverActiveStreamId: "current",
          clientActiveWorkflowRunId: "current",
          clientLastUiChunkAt: 99000,
          clientLastTransportByteAt: now,
          inFlightStartedAt: 90000,
          isVisibilityRecovery: false,
        }),
      ).toEqual({ kind: "none" });
    }
  });
});

describe("passive terminal snapshot receipt retries", () => {
  const pending = { chatId: "c1", stamp: "terminal:rev2", attemptedAt: 1000 };
  test("stable checkpoint retry starts only after cooldown", () => {
    for (let elapsed = 0; elapsed < TERMINAL_SNAPSHOT_RETRY_MS; elapsed += 100)
      expect(
        shouldRetryPassiveSnapshot({
          pending,
          chatId: "c1",
          stamp: pending.stamp,
          now: 1000 + elapsed,
        }),
      ).toBe(false);
    expect(
      shouldRetryPassiveSnapshot({
        pending,
        chatId: "c1",
        stamp: pending.stamp,
        now: 1000 + TERMINAL_SNAPSHOT_RETRY_MS,
      }),
    ).toBe(true);
  });
  test("applied, other chat or superseded checkpoint cannot trigger pending retry", () => {
    expect(
      shouldRetryPassiveSnapshot({
        pending: null,
        chatId: "c1",
        stamp: pending.stamp,
        now: 50000,
      }),
    ).toBe(false);
    expect(
      shouldRetryPassiveSnapshot({
        pending,
        chatId: "c2",
        stamp: pending.stamp,
        now: 50000,
      }),
    ).toBe(false);
    expect(
      shouldRetryPassiveSnapshot({
        pending,
        chatId: "c1",
        stamp: "terminal:rev3",
        now: 50000,
      }),
    ).toBe(false);
  });
});

describe("terminal snapshot expectation", () => {
  const observed = {
    id: "c1",
    isStreaming: false,
    status: "completed",
    assistantCheckpointRevision: 22,
    activeStreamId: null,
    lastSettledStreamId: "settled-22",
  };
  const expected = getTerminalSnapshotExpectation(observed)!;
  const settled = {
    isStreaming: false,
    status: "completed",
    chat: {
      assistantCheckpointRevision: 22,
      activeStreamId: null,
      lastSettledStreamId: "settled-22",
    },
  };
  test("only matching settled current checkpoint can acknowledge terminal probe", () => {
    expect(expected).toEqual({
      status: "completed",
      minimumRevision: 22,
      activeStreamId: null,
      lastSettledStreamId: "settled-22",
    });
    expect(matchesTerminalSnapshotExpectation(settled, expected)).toBe(true);
    expect(
      matchesTerminalSnapshotExpectation(
        { ...settled, isStreaming: true },
        expected,
      ),
    ).toBe(false);
    expect(
      matchesTerminalSnapshotExpectation(
        { ...settled, status: "failed" },
        expected,
      ),
    ).toBe(false);
    expect(
      matchesTerminalSnapshotExpectation(
        {
          ...settled,
          chat: { ...settled.chat, assistantCheckpointRevision: 21 },
        },
        expected,
      ),
    ).toBe(false);
    expect(
      matchesTerminalSnapshotExpectation(
        { ...settled, chat: { ...settled.chat, activeStreamId: "unexpected" } },
        expected,
      ),
    ).toBe(false);
    expect(
      matchesTerminalSnapshotExpectation(
        {
          ...settled,
          chat: { ...settled.chat, assistantCheckpointRevision: 23 },
        },
        expected,
      ),
    ).toBe(true);
    expect(
      matchesTerminalSnapshotExpectation(
        {
          ...settled,
          chat: { ...settled.chat, lastSettledStreamId: "new-owner" },
        },
        expected,
      ),
    ).toBe(false);
    expect(
      getTerminalSnapshotExpectation({ ...observed, isStreaming: true }),
    ).toBeUndefined();
    expect(
      getTerminalSnapshotExpectation({ ...observed, status: "idle" }),
    ).toBeUndefined();
  });
});

import { describe, expect, test } from "bun:test";
import {
  DEAD_SOCKET_FOREGROUND_MS,
  DEAD_SOCKET_VISIBILITY_MS,
  StreamDivergenceTracker,
} from "./stream-divergence-tracker";
import { DEFAULT_SSE_HEARTBEAT_INTERVAL_MS } from "./sse-heartbeat";

describe("StreamDivergenceTracker", () => {
  test("visibility dead-socket threshold is strictly greater than server SSE keepalive interval", () => {
    expect(DEAD_SOCKET_VISIBILITY_MS).toBeGreaterThan(
      DEFAULT_SSE_HEARTBEAT_INTERVAL_MS,
    );
    expect(DEAD_SOCKET_FOREGROUND_MS).toBeGreaterThanOrEqual(
      DEFAULT_SSE_HEARTBEAT_INTERVAL_MS * 4,
    );
  });

  test("never false-triggers during healthy 60s silent reasoning/tool execution with keepalives", () => {
    const tracker = new StreamDivergenceTracker();
    const serverUpdatedAt = "2026-11-25T10:00:00.000Z";
    const lastUiChunkAt = 100_000;
    let now = 100_000;

    // 60s of polling every 2.5s with 5s keepalive refreshes and steady DB timestamp
    for (let i = 0; i < 24; i += 1) {
      now += 2_500;
      const lastTransportByteAt = now - (i % 2) * 2_500;
      const action = tracker.evaluate({
        now,
        serverUpdatedAt,
        serverActiveStreamId: "wrun_1",
        clientActiveWorkflowRunId: "wrun_1",
        clientLastUiChunkAt: lastUiChunkAt,
        clientLastTransportByteAt: lastTransportByteAt,
        inFlightStartedAt: 95_000,
        isVisibilityRecovery: false,
      });
      expect(action).toEqual({ kind: "none" });
    }
  });

  test("heartbeat or title timestamp changes do not imply transcript progress", () => {
    const tracker = new StreamDivergenceTracker();
    for (let i = 0; i < 25; i += 1) {
      const now = 100_000 + i * 2500;
      expect(
        tracker.evaluate({
          now,
          serverUpdatedAt: new Date(now).toISOString(),
          serverAssistantCheckpointRevision: 7,
          serverActiveStreamId: "run-1",
          clientActiveWorkflowRunId: "run-1",
          clientLastUiChunkAt: 99_000,
          clientLastTransportByteAt: now,
          inFlightStartedAt: 90_000,
          isVisibilityRecovery: i === 5,
        }),
      ).toEqual({ kind: "none" });
    }
  });
  test("real checkpoint updates are detected even if last general timestamp is unchanged", () => {
    const tracker = new StreamDivergenceTracker();
    const probe = (now: number, revision: number | null) =>
      tracker.evaluate({
        now,
        serverUpdatedAt: "2026-12-26T10:00:00.000Z",
        serverAssistantCheckpointRevision: revision,
        serverActiveStreamId: "run-1",
        clientActiveWorkflowRunId: "run-1",
        clientLastUiChunkAt: 99_000,
        clientLastTransportByteAt: now,
        inFlightStartedAt: 90_000,
        isVisibilityRecovery: false,
      });
    expect(probe(100_000, 7)).toEqual({ kind: "none" });
    expect(probe(102_500, 8)).toEqual({ kind: "none" });
    expect(probe(105_000, 7)).toEqual({ kind: "none" });
    expect(probe(105_001, 9)).toEqual({
      kind: "reconnect",
      reason: "server-ahead-of-stream",
    });
  });
  test("explicit null revision cannot trigger legacy timestamp false positives", () => {
    const tracker = new StreamDivergenceTracker();
    for (let i = 0; i < 6; i += 1) {
      const now = 100_000 + i * 2500;
      expect(
        tracker.evaluate({
          now,
          serverUpdatedAt: new Date(now).toISOString(),
          serverAssistantCheckpointRevision: null,
          serverActiveStreamId: "run-1",
          clientActiveWorkflowRunId: "run-1",
          clientLastUiChunkAt: 99_000,
          clientLastTransportByteAt: now,
          inFlightStartedAt: 90_000,
          isVisibilityRecovery: false,
        }),
      ).toEqual({ kind: "none" });
    }
  });
  test("detects server-ahead-of-stream even when SSE keepalives keep transport bytes fresh", () => {
    const tracker = new StreamDivergenceTracker();
    const frozenUiChunkAt = 100_000;

    // Baseline poll establishes serverUpdatedAt T0
    expect(
      tracker.evaluate({
        now: 102_500,
        serverUpdatedAt: "2026-11-25T10:00:00.000Z",
        serverActiveStreamId: "wrun_1",
        clientActiveWorkflowRunId: "wrun_1",
        clientLastUiChunkAt: frozenUiChunkAt,
        clientLastTransportByteAt: 102_000,
        inFlightStartedAt: 95_000,
        isVisibilityRecovery: false,
      }),
    ).toEqual({ kind: "none" });

    // Server writes DB checkpoint #1 while UI stream stays frozen
    expect(
      tracker.evaluate({
        now: 105_000,
        serverUpdatedAt: "2026-11-25T10:00:02.000Z",
        serverActiveStreamId: "wrun_1",
        clientActiveWorkflowRunId: "wrun_1",
        clientLastUiChunkAt: frozenUiChunkAt,
        clientLastTransportByteAt: 104_800,
        inFlightStartedAt: 95_000,
        isVisibilityRecovery: false,
      }),
    ).toEqual({ kind: "none" });

    // Server writes DB checkpoint #2 while UI stream is STILL frozen -> auto-heal immediately!
    expect(
      tracker.evaluate({
        now: 107_500,
        serverUpdatedAt: "2026-11-25T10:00:04.500Z",
        serverActiveStreamId: "wrun_1",
        clientActiveWorkflowRunId: "wrun_1",
        clientLastUiChunkAt: frozenUiChunkAt,
        clientLastTransportByteAt: 107_400,
        inFlightStartedAt: 95_000,
        isVisibilityRecovery: false,
      }),
    ).toEqual({ kind: "reconnect", reason: "server-ahead-of-stream" });
  });

  test("triggers server-ahead-of-stream immediately on tab visibility return after a single unseen server advance", () => {
    const tracker = new StreamDivergenceTracker();
    const frozenUiChunkAt = 100_000;

    // Baseline before leaving tab
    expect(
      tracker.evaluate({
        now: 102_500,
        serverUpdatedAt: "2026-12-17T10:00:00.000Z",
        serverActiveStreamId: "wrun_1",
        clientActiveWorkflowRunId: "wrun_1",
        clientLastUiChunkAt: frozenUiChunkAt,
        clientLastTransportByteAt: 102_000,
        inFlightStartedAt: 95_000,
        isVisibilityRecovery: false,
      }),
    ).toEqual({ kind: "none" });

    // User leaves tab for 8s; server advances once; keepalive arrives on wakeup
    // so dead-socket does NOT fire, yet UI is stale -> must recover immediately!
    expect(
      tracker.evaluate({
        now: 110_500,
        serverUpdatedAt: "2026-12-17T10:00:07.000Z",
        serverActiveStreamId: "wrun_1",
        clientActiveWorkflowRunId: "wrun_1",
        clientLastUiChunkAt: frozenUiChunkAt,
        clientLastTransportByteAt: 110_200,
        inFlightStartedAt: 95_000,
        isVisibilityRecovery: true,
      }),
    ).toEqual({ kind: "reconnect", reason: "server-ahead-of-stream" });
  });

  test("triggers server-ahead-of-stream after 6s when server advanced once and UI remains frozen", () => {
    const tracker = new StreamDivergenceTracker();
    const frozenUiChunkAt = 100_000;

    // Baseline
    tracker.evaluate({
      now: 102_500,
      serverUpdatedAt: "2026-11-25T10:00:00.000Z",
      serverActiveStreamId: "wrun_1",
      clientActiveWorkflowRunId: "wrun_1",
      clientLastUiChunkAt: frozenUiChunkAt,
      clientLastTransportByteAt: 102_000,
      inFlightStartedAt: 95_000,
      isVisibilityRecovery: false,
    });

    // Advance once at 105_000
    expect(
      tracker.evaluate({
        now: 105_000,
        serverUpdatedAt: "2026-11-25T10:00:02.000Z",
        serverActiveStreamId: "wrun_1",
        clientActiveWorkflowRunId: "wrun_1",
        clientLastUiChunkAt: frozenUiChunkAt,
        clientLastTransportByteAt: 104_500,
        inFlightStartedAt: 95_000,
        isVisibilityRecovery: false,
      }),
    ).toEqual({ kind: "none" });

    // 6 seconds later with no UI chunks -> triggers even without a second DB write
    expect(
      tracker.evaluate({
        now: 111_000,
        serverUpdatedAt: "2026-11-25T10:00:02.000Z",
        serverActiveStreamId: "wrun_1",
        clientActiveWorkflowRunId: "wrun_1",
        clientLastUiChunkAt: frozenUiChunkAt,
        clientLastTransportByteAt: 110_500,
        inFlightStartedAt: 95_000,
        isVisibilityRecovery: false,
      }),
    ).toEqual({ kind: "reconnect", reason: "server-ahead-of-stream" });
  });

  test("never false-triggers when real UI chunks are advancing alongside server DB checkpoints", () => {
    const tracker = new StreamDivergenceTracker();
    let now = 100_000;

    for (let i = 0; i < 100; i += 1) {
      now += 2_500;
      const action = tracker.evaluate({
        now,
        serverUpdatedAt: new Date(4_000_000_000_000 + i * 2_500).toISOString(),
        serverActiveStreamId: "wrun_1",
        clientActiveWorkflowRunId: "wrun_1",
        clientLastUiChunkAt: now - 100,
        clientLastTransportByteAt: now - 100,
        inFlightStartedAt: 95_000,
        isVisibilityRecovery: false,
      });
      expect(action).toEqual({ kind: "none" });
    }
  });

  test("immediately triggers run-id-changed when server hands off to a continuation segment", () => {
    const tracker = new StreamDivergenceTracker();

    const action = tracker.evaluate({
      now: 105_000,
      serverUpdatedAt: "2026-11-25T10:00:05.000Z",
      serverActiveStreamId: "wrun_seg_2",
      clientActiveWorkflowRunId: "wrun_seg_1",
      clientLastUiChunkAt: 104_900,
      clientLastTransportByteAt: 104_900,
      inFlightStartedAt: 95_000,
      isVisibilityRecovery: false,
    });

    expect(action).toEqual({ kind: "reconnect", reason: "run-id-changed" });
  });

  test("does NOT false-trigger dead-socket on healthy visibility return between 3s and 5s keepalive interval", () => {
    const tracker = new StreamDivergenceTracker();
    // Reproduces production chats 11NxpSqOWoNE9vEi8hKGC (3342ms) and ta9M8zjred6j28YkqiasF (3426ms)
    for (const ageMs of [3_100, 3_342, 3_426, 4_500, 5_000, 5_400]) {
      tracker.reset();
      expect(
        tracker.evaluate({
          now: 100_000 + ageMs,
          serverUpdatedAt: "2026-12-17T10:00:00.000Z",
          serverActiveStreamId: "wrun_1",
          clientActiveWorkflowRunId: "wrun_1",
          clientLastUiChunkAt: 100_000,
          clientLastTransportByteAt: 100_000,
          inFlightStartedAt: 95_000,
          isVisibilityRecovery: true,
        }),
      ).toEqual({ kind: "none" });
    }
  });

  test("does NOT false-trigger dead-socket when live UI chunks arrived recently even if transport byte timestamp reset", () => {
    const tracker = new StreamDivergenceTracker();
    // Reproduces production chat qGQ1SXAQ_1Hw8V0sp9wVO: lastUiChunkAgeMs = 889ms while lastChunkAt was 0 / stale
    expect(
      tracker.evaluate({
        now: 120_000,
        serverUpdatedAt: "2026-12-17T10:00:00.000Z",
        serverActiveStreamId: "wrun_1",
        clientActiveWorkflowRunId: "wrun_1",
        clientLastUiChunkAt: 120_000 - 889,
        clientLastTransportByteAt: 0,
        inFlightStartedAt: 90_000,
        isVisibilityRecovery: true,
      }),
    ).toEqual({ kind: "none" });
  });

  test("does NOT trigger dead-socket when serverActiveStreamId is null or empty", () => {
    const tracker = new StreamDivergenceTracker();
    expect(
      tracker.evaluate({
        now: 200_000,
        serverUpdatedAt: "2026-12-17T10:00:00.000Z",
        serverActiveStreamId: null,
        clientActiveWorkflowRunId: null,
        clientLastUiChunkAt: 100_000,
        clientLastTransportByteAt: 100_000,
        inFlightStartedAt: 100_000,
        isVisibilityRecovery: true,
      }),
    ).toEqual({ kind: "none" });
  });

  test("triggers dead-socket when transport bytes stop arriving past 20s foreground or 15s visibility return", () => {
    const tracker = new StreamDivergenceTracker();

    expect(
      tracker.evaluate({
        now: 126_000,
        serverUpdatedAt: "2026-11-25T10:00:00.000Z",
        serverActiveStreamId: "wrun_1",
        clientActiveWorkflowRunId: "wrun_1",
        clientLastUiChunkAt: 100_000,
        clientLastTransportByteAt: 100_000,
        inFlightStartedAt: 95_000,
        isVisibilityRecovery: false,
      }),
    ).toEqual({ kind: "reconnect", reason: "dead-socket" });

    // Fresh tracker: the visibility case must stand on its own, not inherit
    // state from the foreground case above.
    const visibilityTracker = new StreamDivergenceTracker();

    expect(
      visibilityTracker.evaluate({
        now: 116_000,
        serverUpdatedAt: "2026-11-25T10:00:00.000Z",
        serverActiveStreamId: "wrun_1",
        clientActiveWorkflowRunId: "wrun_1",
        clientLastUiChunkAt: 100_000,
        clientLastTransportByteAt: 100_000,
        inFlightStartedAt: 95_000,
        isVisibilityRecovery: true,
      }),
    ).toEqual({ kind: "reconnect", reason: "dead-socket" });
  });

  test("never triggers dead-socket from a stale prior-turn byte timestamp right after starting a new turn", () => {
    const tracker = new StreamDivergenceTracker();
    const priorTurnLastByteAt = 1_000_000;
    const newTurnStartedAt = 8_000_000;
    const pollNow = newTurnStartedAt + 1_500;

    expect(
      tracker.evaluate({
        now: pollNow,
        serverUpdatedAt: "2026-11-26T21:41:54.362Z",
        serverActiveStreamId: "wrun_new",
        clientActiveWorkflowRunId: null,
        clientLastUiChunkAt: priorTurnLastByteAt,
        clientLastTransportByteAt: priorTurnLastByteAt,
        inFlightStartedAt: newTurnStartedAt,
        isVisibilityRecovery: false,
      }),
    ).toEqual({ kind: "none" });
  });

  test("first probe on a fresh mount (no baseline) does not trigger visibility reconnect", () => {
    const tracker = new StreamDivergenceTracker();
    expect(
      tracker.evaluate({
        now: 102_500,
        serverUpdatedAt: "2026-12-17T10:00:00.000Z",
        serverActiveStreamId: "wrun_1",
        clientActiveWorkflowRunId: "wrun_1",
        clientLastUiChunkAt: 0,
        clientLastTransportByteAt: 102_000,
        inFlightStartedAt: 95_000,
        isVisibilityRecovery: true,
      }),
    ).toEqual({ kind: "none" });
  });
});

describe("same-run divergence regressions", () => {
  test("unseen progress from an old run cannot trigger reconnect on a newly matched run", () => {
    const tracker = new StreamDivergenceTracker();
    const probe = (now: number, run: string, revision: number) =>
      tracker.evaluate({
        now,
        serverUpdatedAt: new Date(now).toISOString(),
        serverAssistantCheckpointRevision: revision,
        serverActiveStreamId: run,
        clientActiveWorkflowRunId: run,
        clientLastUiChunkAt: 99_000,
        clientLastTransportByteAt: now,
        inFlightStartedAt: 90_000,
        isVisibilityRecovery: false,
      });
    expect(probe(100_000, "wrun_old", 7)).toEqual({ kind: "none" });
    expect(probe(102_500, "wrun_old", 8)).toEqual({ kind: "none" });
    // A continuation updates both transport and server run identity before the poll.
    expect(probe(105_000, "wrun_new", 9)).toEqual({ kind: "none" });
    expect(probe(110_000, "wrun_new", 9)).toEqual({ kind: "none" });
    // Real progress on the new run remains detectable.
    expect(probe(112_500, "wrun_new", 10)).toEqual({ kind: "none" });
    expect(probe(115_000, "wrun_new", 11)).toEqual({
      kind: "reconnect",
      reason: "server-ahead-of-stream",
    });
  });

  test("out-of-order legacy timestamps do not count as unseen progress", () => {
    const tracker = new StreamDivergenceTracker();
    const probe = (now: number, serverUpdatedAt: string) =>
      tracker.evaluate({
        now,
        serverUpdatedAt,
        serverActiveStreamId: "wrun_same",
        clientActiveWorkflowRunId: "wrun_same",
        clientLastUiChunkAt: 99_000,
        clientLastTransportByteAt: now,
        inFlightStartedAt: 90_000,
        isVisibilityRecovery: false,
      });
    expect(probe(100_000, "2026-12-29T00:00:02.000Z")).toEqual({
      kind: "none",
    });
    expect(probe(102_500, "2026-12-29T00:00:01.000Z")).toEqual({
      kind: "none",
    });
    expect(probe(105_000, "2026-12-29T00:00:02.000Z")).toEqual({
      kind: "none",
    });
    expect(probe(110_000, "2026-12-29T00:00:02.000Z")).toEqual({
      kind: "none",
    });
    expect(probe(112_500, "2026-12-29T00:00:03.000Z")).toEqual({
      kind: "none",
    });
    expect(probe(115_000, "2026-12-29T00:00:04.000Z")).toEqual({
      kind: "reconnect",
      reason: "server-ahead-of-stream",
    });
  });
});

export type StreamDivergenceReason =
  | "run-id-changed"
  | "server-ahead-of-stream"
  | "dead-socket";

export type StreamDivergenceAction =
  | { kind: "none" }
  | { kind: "reconnect"; reason: StreamDivergenceReason };

export type StreamDivergenceCheckInput = {
  now: number;
  serverUpdatedAt: string | null | undefined;
  serverActiveStreamId: string | null | undefined;
  clientActiveWorkflowRunId: string | null | undefined;
  clientLastUiChunkAt: number;
  clientLastTransportByteAt: number;
  inFlightStartedAt: number | null;
  isVisibilityRecovery: boolean;
};

const RUN_ID_MISMATCH_COOLDOWN_MS = 3_000;
const SERVER_AHEAD_RECONNECT_COOLDOWN_MS = 10_000;
const SERVER_AHEAD_MAX_STALE_MS = 4_000;
const SERVER_AHEAD_ADVANCE_THRESHOLD = 2;
// Server SSE heartbeat emits `: keepalive\n\n` every 5_000ms, but the
// heartbeat's elapsed-time check only runs on a 2.5s timer tick and browser
// timers are clamped while a tab is hidden -- so the observed gap between
// bytes can be far longer than 5s. The visibility threshold is therefore 3x
// the heartbeat interval: healthy tabs are never falsely killed just because
// they were hidden across a couple of ticks.
export const DEAD_SOCKET_FOREGROUND_MS = 20_000;
export const DEAD_SOCKET_VISIBILITY_MS = 15_000;
const DEAD_SOCKET_COOLDOWN_MS = 8_000;

/**
 * Clock-skew-immune detector for silent live-stream stalls.
 *
 * Distinguishes three states with zero false positives:
 * 1. Healthy long reasoning / long `bash` command:
 *    - Server keeps emitting 5s SSE keepalives (`clientLastTransportByteAt` stays fresh).
 *    - Server is NOT writing new DB checkpoints (`serverUpdatedAt` stays constant).
 *    -> Returns `{ kind: "none" }`. Never interrupts healthy silent work.
 * 2. Live stream desynced from active server work (upstream `getReadable()` stall,
 *    dropped framing, stale `startIndex`, backgrounded tab freeze, or segment handoff):
 *    - Either `serverActiveStreamId !== clientActiveWorkflowRunId` (run handoff), OR
 *    - `serverUpdatedAt` advances in Postgres while `clientLastUiChunkAt` (real parsed
 *      `UIMessageChunk`s, NOT `: keepalive\n\n` bytes) remains frozen.
 *    - On tab visibility return (`isVisibilityRecovery: true`), a single unseen server
 *      advance immediately triggers recovery so returning users never stare at a frozen UI.
 *    -> Immediately returns `{ kind: "reconnect" }` so the client reconciles the
 *       DB snapshot and re-attaches without requiring a page reload.
 * 3. Half-open / dead TCP socket:
 *    - Only evaluated while the server reports an active stream (`serverActiveStreamId`).
 *    - Both transport bytes (`clientLastTransportByteAt`) AND parsed UI chunks
 *      (`clientLastUiChunkAt`) stop arriving (> 20s foreground or > 15s (3x heartbeat) after
 *      returning to the tab — strictly above the 5s server keepalive interval).
 *    -> Returns `{ kind: "reconnect", reason: "dead-socket" }`.
 */
export class StreamDivergenceTracker {
  private lastSeenServerUpdatedAt: string | null = null;
  private lastSeenClientUiChunkAt = 0;
  private unseenServerAdvanceCount = 0;
  private firstUnseenAdvanceLocalAt: number | null = null;
  private lastReconnectAt = 0;

  reset(): void {
    this.lastSeenServerUpdatedAt = null;
    this.lastSeenClientUiChunkAt = 0;
    this.unseenServerAdvanceCount = 0;
    this.firstUnseenAdvanceLocalAt = null;
    this.lastReconnectAt = 0;
  }

  evaluate(input: StreamDivergenceCheckInput): StreamDivergenceAction {
    const {
      now,
      serverUpdatedAt,
      serverActiveStreamId,
      clientActiveWorkflowRunId,
      clientLastUiChunkAt,
      clientLastTransportByteAt,
      inFlightStartedAt,
      isVisibilityRecovery,
    } = input;

    const hasActiveServerStream =
      typeof serverActiveStreamId === "string" &&
      serverActiveStreamId.length > 0;

    // 1. Authoritative run handoff mismatch: server moved to a new workflow run
    //    (e.g. segment continuation) while the browser is still reading an older run.
    if (
      hasActiveServerStream &&
      typeof clientActiveWorkflowRunId === "string" &&
      clientActiveWorkflowRunId.length > 0 &&
      serverActiveStreamId !== clientActiveWorkflowRunId
    ) {
      if (now - this.lastReconnectAt >= RUN_ID_MISMATCH_COOLDOWN_MS) {
        this.lastReconnectAt = now;
        this.unseenServerAdvanceCount = 0;
        this.firstUnseenAdvanceLocalAt = null;
        return { kind: "reconnect", reason: "run-id-changed" };
      }
      return { kind: "none" };
    }

    // 2. Server-ahead-of-stream check (strictly immune to client/server clock skew).
    //    Whenever real UI chunks arrive, clear any accumulated divergence signal.
    const normalizedServerUpdatedAt =
      typeof serverUpdatedAt === "string" && serverUpdatedAt.length > 0
        ? serverUpdatedAt
        : null;

    if (clientLastUiChunkAt > this.lastSeenClientUiChunkAt) {
      this.lastSeenClientUiChunkAt = clientLastUiChunkAt;
      this.unseenServerAdvanceCount = 0;
      this.firstUnseenAdvanceLocalAt = null;
      if (normalizedServerUpdatedAt !== null) {
        this.lastSeenServerUpdatedAt = normalizedServerUpdatedAt;
      }
    } else if (
      normalizedServerUpdatedAt !== null &&
      normalizedServerUpdatedAt !== this.lastSeenServerUpdatedAt
    ) {
      // Require a baseline: a missing baseline on a fresh mount/first probe
      // must NOT be treated as an unseen advance, or a healthy streaming chat
      // would reconnect immediately. The mount probe records the baseline
      // before any visibility-return recovery can run.
      if (this.lastSeenServerUpdatedAt !== null) {
        this.unseenServerAdvanceCount += 1;
        if (this.firstUnseenAdvanceLocalAt === null) {
          this.firstUnseenAdvanceLocalAt = now;
        }
      }
      this.lastSeenServerUpdatedAt = normalizedServerUpdatedAt;
    }

    const advanceThreshold = isVisibilityRecovery
      ? 1
      : SERVER_AHEAD_ADVANCE_THRESHOLD;
    const serverAheadTriggered =
      this.unseenServerAdvanceCount >= advanceThreshold ||
      (this.firstUnseenAdvanceLocalAt !== null &&
        now - this.firstUnseenAdvanceLocalAt >= SERVER_AHEAD_MAX_STALE_MS);

    if (
      serverAheadTriggered &&
      now - this.lastReconnectAt >= SERVER_AHEAD_RECONNECT_COOLDOWN_MS
    ) {
      this.lastReconnectAt = now;
      this.unseenServerAdvanceCount = 0;
      this.firstUnseenAdvanceLocalAt = null;
      return { kind: "reconnect", reason: "server-ahead-of-stream" };
    }

    // 3. Transport-level dead-socket watchdog (heartbeat-backed).
    //    - Only applies when the server actually has an active stream ID.
    //    - Anchors against `clientLastUiChunkAt` as well as `clientLastTransportByteAt`
    //      and `inFlightStartedAt`, so a healthy stream delivering live parsed UI chunks
    //      (even if transport byte timestamps reset during reconnect) is never killed.
    if (!hasActiveServerStream) {
      return { kind: "none" };
    }

    const staleThresholdMs = isVisibilityRecovery
      ? DEAD_SOCKET_VISIBILITY_MS
      : DEAD_SOCKET_FOREGROUND_MS;
    const referenceByteAt = Math.max(
      clientLastTransportByteAt,
      clientLastUiChunkAt,
      inFlightStartedAt ?? 0,
    );
    const quietMs = referenceByteAt > 0 ? now - referenceByteAt : 0;

    if (
      referenceByteAt > 0 &&
      quietMs > staleThresholdMs &&
      now - this.lastReconnectAt >= DEAD_SOCKET_COOLDOWN_MS
    ) {
      this.lastReconnectAt = now;
      return { kind: "reconnect", reason: "dead-socket" };
    }

    return { kind: "none" };
  }
}

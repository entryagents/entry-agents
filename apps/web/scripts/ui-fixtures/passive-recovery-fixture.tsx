import React, { useState, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { matchesTerminalSnapshotExpectation } from "@/app/sessions/[sessionId]/chats/[chatId]/stream-recovery-policy";
import { useStreamRecovery } from "@/app/sessions/[sessionId]/chats/[chatId]/hooks/use-stream-recovery";
const cases = new URLSearchParams(location.search);
const mode = cases.get("mode") ?? "scope";
let now = 10000;
Date.now = () => now;
const timers = new Map<number, () => void>();
let id = 0;
window.setInterval = ((fn: () => void, ms?: number) => {
  if (ms === 2500) {
    timers.set(++id, fn);
    return id;
  }
  return -1;
}) as typeof window.setInterval;
window.clearInterval = ((id: number) => {
  timers.delete(id);
}) as typeof window.clearInterval;
const calls: string[] = [];
const applied: string[] = [];
const attempts: string[] = [];
let activeRun: string | null = null;
let revision = 1;
let settled = "settled-A";
let defer = false;
let resolveDeferred: (() => void) | null = null;
window.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), location.origin);
    if (init?.method && init.method !== "GET")
      throw new Error("mutation blocked");
    calls.push(url.pathname);
    const session = url.pathname.split("/")[3];
    const chat = session === "session-B" ? "B" : "A";
    const observed = revision;
    if (defer) {
      defer = false;
      await new Promise<void>((resolve) => {
        resolveDeferred = resolve;
      });
    }
    return Response.json({
      chats: [
        {
          id: chat,
          isStreaming: false,
          status: "completed",
          activeStreamId: null,
          lastSettledStreamId: settled,
          assistantCheckpointRevision: observed,
          lastAssistantMessageAt: "fixture",
        },
      ],
    });
  },
  { preconnect() {} },
);
const tick = (delta: number) => {
  now += delta;
  for (const callback of timers.values()) callback();
};
function Probe() {
  const [scope, setScope] = useState("A");
  const [session, setSession] = useState("session-A");
  const modeError = mode === "error" || mode === "owner";
  useStreamRecovery({
    sessionId: session,
    chatId: scope,
    status: modeError ? "error" : "ready",
    isChatInFlight: false,
    hasAssistantRenderableContent: true,
    hasPendingTurn: false,
    retryChatStream: () => false,
    getActiveWorkflowRunId: () => activeRun,
    hasActiveSendMessages: () => false,
    isStreamOperationActive: () => false,
    onReconcileSnapshot: async (expected) => {
      attempts.push(scope + ":" + revision);
      if (
        attempts.length === 1 &&
        ["http", "guard", "reject", "stale", "streaming"].includes(mode)
      ) {
        if (mode === "reject") throw new Error("synthetic network rejection");
        if (mode === "http" || mode === "guard") return false;
        if (!expected) throw new Error("terminal expectation required");
        return matchesTerminalSnapshotExpectation(
          {
            isStreaming: mode === "streaming",
            status: mode === "streaming" ? "running" : "completed",
            chat: {
              assistantCheckpointRevision: revision - 1,
              activeStreamId: null,
            },
          },
          expected,
        );
      }
      applied.push(scope + ":" + revision);
      return true;
    },
  });
  useEffect(() => {
    Object.assign(window, {
      fixture: {
        tick,
        calls,
        attempts,
        applied,
        rev: (n: number) => {
          revision = n;
        },
        hold: () => {
          defer = true;
        },
        held: () => !!resolveDeferred,
        release: () => {
          resolveDeferred?.();
          resolveDeferred = null;
        },
        scope: () => {
          setScope("B");
          setSession("session-B");
        },
        session: () => setSession("session-B"),
        back: () => {
          setScope("A");
          setSession("session-A");
        },
        settle: () => {
          settled = "settled-B";
        },
        run: () => {
          activeRun = "new-run";
        },
      },
    });
  }, []);
  return (
    <>
      <p id="scope">{scope}</p>
      <p id="scope-session">{session}</p>
    </>
  );
}
createRoot(document.querySelector("#root")!).render(<Probe />);

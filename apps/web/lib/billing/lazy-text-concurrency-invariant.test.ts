import { describe, expect, test } from "bun:test";
import {
  evaluateTurnConcurrency,
  MAX_CONCURRENT_TURNS_PER_SANDBOX,
} from "./turn-concurrency";

/** The same logical chat-run ceiling is preserved without treating a
 * text-only run as a physical sandbox allocation. */
describe("text-only concurrency boundary", () => {
  const now = 1_767_225_600_000;
  const rows = Array.from(
    { length: MAX_CONCURRENT_TURNS_PER_SANDBOX },
    (_, i) => ({
      chatId: "text-" + i,
      sessionId: "text-session-" + i,
      workflowRunId: "fixture-" + i,
      status: "running",
      runStatusUpdatedAt: new Date(now),
      sandboxState: null,
    }),
  );
  const targetSession = { id: "incoming-text", sandboxState: null };
  const input = {
    planId: "sprint_monthly",
    targetChatId: "incoming",
    targetSession,
    nowMs: now,
  };

  test("five simultaneous text turns are admitted without any physical VM", () => {
    expect(
      evaluateTurnConcurrency({ ...input, activeRuns: rows.slice(1) }).allowed,
    ).toBe(true);
  });

  test("six text-only turns reach the unchanged Sprint chat-run cap, zero VM references", () => {
    const result = evaluateTurnConcurrency({ ...input, activeRuns: rows });
    expect(result).toMatchObject({
      allowed: false,
      code: "CHAT_RUN_CONCURRENCY_REACHED",
      targetSlotKey: "shared-vm",
      activeDistinctSandboxes: 0,
      sameSandboxActiveTurns: 0,
      sameChatGroupActiveTurns: 6,
    });
  });

  test("six confirmed same-VM chat runs retain the logical group limit", () => {
    const state = {
      type: "boxd" as const,
      machineId: "fixture-vm",
      machineName: "fixture-vm",
    };
    expect(
      evaluateTurnConcurrency({
        ...input,
        targetSession: { ...targetSession, sandboxState: state },
        activeRuns: rows.map((r) => ({ ...r, sandboxState: state })),
      }),
    ).toMatchObject({ allowed: false, code: "CHAT_RUN_CONCURRENCY_REACHED" });
  });
  test("mixed text and active same-VM runs do not inflate physical counts", () => {
    const state = {
      type: "boxd" as const,
      machineId: "fixture-vm",
      machineName: "fixture-vm",
    };
    const active = rows.map((r, i) =>
      i < 2 ? { ...r, sandboxState: state, lifecycleState: "active" } : r,
    );
    expect(
      evaluateTurnConcurrency({
        ...input,
        targetSession: {
          ...targetSession,
          sandboxState: state,
          lifecycleState: "active",
        },
        activeRuns: active,
      }),
    ).toMatchObject({
      allowed: false,
      code: "CHAT_RUN_CONCURRENCY_REACHED",
      activeDistinctSandboxes: 1,
      sameSandboxActiveTurns: 2,
      sameChatGroupActiveTurns: 6,
    });
  });
  test("retained and stale workspace states are not active physical VM evidence", () => {
    const state = {
      type: "boxd" as const,
      machineId: "fixture-vm",
      machineName: "fixture-vm",
    };
    const retained = rows.map((r) => ({
      ...r,
      sandboxState: state,
      lifecycleState: "hibernated",
    }));
    expect(
      evaluateTurnConcurrency({ ...input, activeRuns: retained }),
    ).toMatchObject({
      allowed: false,
      code: "CHAT_RUN_CONCURRENCY_REACHED",
      activeDistinctSandboxes: 0,
    });
    expect(
      evaluateTurnConcurrency({
        ...input,
        activeRuns: retained.map((r) => ({
          ...r,
          runStatusUpdatedAt: new Date(now - 20 * 60_000),
        })),
      }),
    ).toMatchObject({ allowed: true, activeDistinctSandboxes: 0 });
  });
  test("different verified-active VM refs are counted independently; standalone text can still start", () => {
    const activeRuns = rows.slice(0, 3).map((r, i) => ({
      ...r,
      sandboxState: {
        type: "boxd" as const,
        machineId: "vm-" + i,
        machineName: "vm-" + i,
      },
      lifecycleState: "active",
    }));
    expect(
      evaluateTurnConcurrency({
        ...input,
        planId: "builder_monthly",
        activeRuns,
      }),
    ).toMatchObject({
      allowed: true,
      activeDistinctSandboxes: 3,
      sameSandboxActiveTurns: 0,
    });
    expect(
      evaluateTurnConcurrency({
        ...input,
        planId: "builder_monthly",
        targetSession: { ...targetSession, projectId: "new-project" },
        activeRuns,
      }),
    ).toMatchObject({
      allowed: false,
      code: "SANDBOX_LIMIT_REACHED",
      activeDistinctSandboxes: 3,
    });
  });
  test("higher logical groups and admin retain existing chat-run thresholds", () => {
    const group = rows.map((r) => ({ ...r, projectId: "same" }));
    const groupInput = {
      ...input,
      planId: "builder_monthly",
      targetSession: { ...targetSession, projectId: "same" },
      activeRuns: group,
    };
    expect(evaluateTurnConcurrency(groupInput)).toMatchObject({
      allowed: false,
      code: "CHAT_RUN_CONCURRENCY_REACHED",
      activeDistinctSandboxes: 0,
    });
    expect(
      evaluateTurnConcurrency({ ...groupInput, isAdmin: true }),
    ).toMatchObject({ allowed: true });
    expect(
      evaluateTurnConcurrency({
        ...groupInput,
        isAdmin: true,
        activeRuns: [
          ...group,
          ...group.map((r) => ({
            ...r,
            chatId: r.chatId + "-2",
            workflowRunId: r.workflowRunId + "-2",
          })),
        ],
      }),
    ).toMatchObject({
      allowed: false,
      code: "CHAT_RUN_CONCURRENCY_REACHED",
      sameChatGroupActiveTurns: 12,
    });
  });
});

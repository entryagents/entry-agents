import { describe, expect, test } from "bun:test";
import type { SandboxState } from "@entry-agents/sandbox";
import { planUpgradeSandboxReconciliation } from "./upgrade-reconcile-plan";

function makeState(machineId: string): SandboxState {
  return {
    type: "boxd",
    machineId,
    status: "active",
  } as unknown as SandboxState;
}

describe("planUpgradeSandboxReconciliation", () => {
  test("detaches older/archived siblings sharing the same sandbox and keeps most recent active session", () => {
    const now = new Date("2026-11-18T12:00:00Z");
    const plan = planUpgradeSandboxReconciliation(
      [
        {
          id: "s-archived",
          status: "archived",
          sandboxState: makeState("m-1"),
          lastActivityAt: new Date("2026-11-18T11:59:00Z"),
        },
        {
          id: "s-older",
          status: "active",
          sandboxState: makeState("m-1"),
          lastActivityAt: new Date("2026-11-18T11:30:00Z"),
        },
        {
          id: "s-winner",
          status: "active",
          sandboxState: makeState("m-1"),
          lastActivityAt: new Date("2026-11-18T11:55:00Z"),
          hibernateAfter: new Date(now.getTime() + 5 * 60 * 1000),
        },
      ],
      now.getTime(),
    );

    expect(plan.detachSessionIds).toEqual(["s-older", "s-archived"]);
    expect(plan.refreshTimeoutSessionIds).toEqual(["s-winner"]);
  });

  test("retired provider references are not detached or refreshed on plan upgrade", () => {
    const now = Date.now();
    const legacyStates: SandboxState[] = [
      { type: "novita", sandboxId: "retained-id" },
      { type: "modal", sandboxId: "modal-id", volumeName: "retained-volume" },
      { type: "modal", volumeName: "volume-only" },
    ];
    const rows = legacyStates.flatMap((sandboxState, i) => [
      {
        id: "old-" + i,
        status: "active",
        sandboxState,
        projectId: "a",
        hibernateAfter: new Date(now + 1000),
      },
      {
        id: "new-" + i,
        status: "active",
        sandboxState,
        projectId: "b",
        hibernateAfter: new Date(now + 1000),
      },
    ]);
    expect(planUpgradeSandboxReconciliation(rows, now)).toEqual({
      detachSessionIds: [],
      refreshTimeoutSessionIds: [],
    });
  });
  test("no-ops when each session already has a dedicated sandbox with paid timeouts", () => {
    const now = new Date("2026-11-18T12:00:00Z");
    const plan = planUpgradeSandboxReconciliation(
      [
        {
          id: "s-1",
          status: "active",
          sandboxState: makeState("m-1"),
          hibernateAfter: new Date(now.getTime() + 45 * 60 * 1000),
        },
        {
          id: "s-2",
          status: "active",
          sandboxState: makeState("m-2"),
          hibernateAfter: new Date(now.getTime() + 45 * 60 * 1000),
        },
      ],
      now.getTime(),
    );

    expect(plan.detachSessionIds).toEqual([]);
    expect(plan.refreshTimeoutSessionIds).toEqual([]);
  });
  test("same project and branch aliases remain attached after paid resume", () => {
    const state = makeState("shared");
    const plan = planUpgradeSandboxReconciliation([
      {
        id: "old",
        status: "active",
        sandboxState: state,
        repoOwner: "owner",
        repoName: "repo",
        branch: "main",
      },
      {
        id: "new",
        status: "active",
        sandboxState: state,
        repoOwner: "owner",
        repoName: "repo",
        branch: "main",
      },
    ]);
    expect(plan.detachSessionIds).toEqual([]);
  });

  test("a busy older workspace can never be detached in favor of the new chat", () => {
    const state = makeState("shared");
    const sessions = [
      {
        id: "old",
        status: "active",
        sandboxState: state,
        lastActivityAt: new Date(0),
        projectId: "A",
      },
      {
        id: "new",
        status: "active",
        sandboxState: state,
        lastActivityAt: new Date(1000),
        projectId: "B",
      },
    ];
    expect(
      planUpgradeSandboxReconciliation(sessions, 2000, new Set(["old"]))
        .detachSessionIds,
    ).toEqual([]);
    expect(
      planUpgradeSandboxReconciliation(
        [
          { ...sessions[0]!, activeSandboxCommand: { id: "writer" } },
          sessions[1]!,
        ],
        2000,
      ).detachSessionIds,
    ).toEqual([]);
    expect(
      planUpgradeSandboxReconciliation(sessions, 2000).detachSessionIds,
    ).toEqual(["old"]);
  });
});

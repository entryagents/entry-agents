import { describe, expect, test } from "bun:test";
import {
  createWorkspaceDemandGate,
  WorkspaceDemandCapacityError,
  isVerifiedDemandWorkspace,
} from "./workspace-demand-gate";
import type { SandboxState } from "@entry-agents/sandbox";

const live: SandboxState = {
  type: "boxd",
  machineId: "existing",
  machineName: "existing",
};
function fixture() {
  let now = 0;
  const state = {
    row: {
      status: "running",
      lifecycleState: null as string | null,
      lifecycleError: null as string | null,
      lifecycleRunId: null as string | null,
      sandboxProvisioningRunId: null as string | null,
      sandboxState: null as SandboxState | null,
    },
    admission: null as { status: string } | null,
    kicked: 0,
    touched: 0,
    sleeps: 0,
    capacityStops: 0,
    recoveryStops: 0,
    cancelled: false,
    onRead: () => {},
    onAdmissionRead: () => {},
    onTouch: () => {},
    onKick: () => {},
    kickResult: { status: "started", reason: undefined as string | undefined },
    onSleep: () => {},
  };
  const before = createWorkspaceDemandGate({
    read: async () => {
      state.onRead();
      return state.row;
    },
    kick: async () => {
      state.kicked++;
      state.onKick();
      return state.kickResult;
    },
    readAdmission: async () => {
      state.onAdmissionRead();
      return state.admission;
    },
    touch: async () => {
      state.touched++;
      state.onTouch();
    },
    sleep: async (ms) => {
      now += ms;
      state.sleeps++;
      state.onSleep();
    },
    now: () => now,
    checkCancelled: () => {
      if (state.cancelled) throw new Error("cancelled");
    },
    onRetainedWorkspaceBlocked: () => {
      state.recoveryStops++;
    },
    onCapacityBlocked: () => {
      state.capacityStops++;
    },
  });
  return { state, before };
}

describe("first real sandbox-tool demand", () => {
  test("reserved personal roots never touch, kick or connect through the legacy demand gate", async () => {
    for (const marker of [
      null,
      false,
      {},
      { ownerId: "other", scope: { kind: "project", id: "other" } },
    ]) {
      for (const lifecycleState of [
        "active",
        "hibernated",
        "migrating",
        "provisioning",
      ]) {
        const { state, before } = fixture();
        state.row.lifecycleState = lifecycleState;
        state.row.sandboxState = {
          ...live,
          personalWorkspace: marker,
        } as SandboxState;
        expect(isVerifiedDemandWorkspace(state.row)).toBe(false);
        await expect(before()).rejects.toThrow(
          "Personal workspace requires scoped recovery",
        );
        await expect(before.checkRetainedControl()).rejects.toThrow(
          "Personal workspace requires scoped recovery",
        );
        expect(state.kicked).toBe(0);
        expect(state.touched).toBe(0);
        expect(state.sleeps).toBe(0);
        expect(state.recoveryStops).toBe(1);
      }
    }
  });

  test("a marked state published while observing a kick never connects", async () => {
    const { state, before } = fixture();
    state.kickResult = { status: "skipped", reason: undefined };
    state.onKick = () => {
      state.row.sandboxState = {
        ...live,
        personalWorkspace: null,
      } as SandboxState;
      state.row.lifecycleState = "active";
    };
    await expect(before()).rejects.toThrow(
      "Personal workspace requires scoped recovery",
    );
    expect(state.kicked).toBe(1);
    expect(state.touched).toBe(0);
    expect(state.recoveryStops).toBe(1);
  });

  test("an existing claim with no admission gets one observation and uses only verified active state", async () => {
    const { state, before } = fixture();
    state.row.sandboxProvisioningRunId = "old-terminal-run";
    state.row.lifecycleState = "provisioning";
    state.onKick = () => {
      state.row.sandboxProvisioningRunId = null;
      state.row.sandboxState = live;
      state.row.lifecycleState = "active";
    };
    expect((await before()).sandboxState).toEqual(live);
    expect(state.kicked).toBe(1);
    expect(state.sleeps).toBe(0);
  });

  test("unknown/retained existing setup stops the turn once and does not wait or restart", async () => {
    for (const reason of [
      "provisioning-status-unknown",
      "provisioning-recovery-required",
    ]) {
      const { state, before } = fixture();
      state.row.sandboxProvisioningRunId = "old-run";
      state.row.lifecycleState = "provisioning";
      state.kickResult = { status: "skipped", reason };
      const result = await Promise.allSettled([before(), before()]);
      expect(
        result.every(
          (r) =>
            r.status === "rejected" &&
            r.reason.name === "WorkspaceDemandRecoveryError",
        ),
      ).toBe(true);
      await expect(before()).rejects.toThrow(
        "No replacement workspace was started",
      );
      expect(state.kicked).toBe(1);
      expect(state.sleeps).toBe(0);
      expect(state.recoveryStops).toBe(1);
      expect(state.row.sandboxProvisioningRunId).toBe("old-run");
    }
  });

  test("a published active workspace can win a stale terminal observation", async () => {
    const { state, before } = fixture();
    state.row.sandboxProvisioningRunId = "old-run";
    state.row.lifecycleState = "provisioning";
    state.kickResult = {
      status: "skipped",
      reason: "provisioning-recovery-required",
    };
    state.onKick = () => {
      state.row.sandboxProvisioningRunId = null;
      state.row.sandboxState = live;
      state.row.lifecycleState = "active";
    };
    expect((await before()).sandboxState).toEqual(live);
    expect(state.kicked).toBe(1);
    expect(state.touched).toBe(1);
    expect(state.recoveryStops).toBe(0);
  });

  test("confirmed live setup times out once with existing workflow retained and stop signal", async () => {
    const { state, before } = fixture();
    state.row.sandboxProvisioningRunId = "live-run";
    state.row.lifecycleState = "provisioning";
    state.kickResult = { status: "existing", reason: undefined };
    await expect(before()).rejects.toThrow("Workspace did not finish starting");
    expect(state.kicked).toBe(1);
    expect(state.sleeps).toBe(240);
    expect(state.recoveryStops).toBe(1);
    await expect(before()).rejects.toThrow("Workspace did not finish starting");
    expect(state.sleeps).toBe(240);
    expect(state.row.sandboxProvisioningRunId).toBe("live-run");
  });

  test("parallel first tools share one owned kick and wait for persisted active state", async () => {
    const { state, before } = fixture();
    state.onKick = () => {
      state.row.sandboxProvisioningRunId = "claim";
      state.row.lifecycleState = "provisioning";
    };
    state.onSleep = () => {
      state.row.sandboxState = live;
      state.row.lifecycleState = "active";
      state.row.sandboxProvisioningRunId = null;
    };
    const results = await Promise.all([before(), before(), before()]);
    expect(results.map((r) => r.sandboxState)).toEqual([live, live, live]);
    expect(state.kicked).toBe(1);
    expect(state.touched).toBe(1);
  });
  test("never connects retained handle while backup is hibernating", async () => {
    const { state, before } = fixture();
    state.row.lifecycleState = "hibernating";
    state.row.sandboxState = live;
    state.onSleep = () => {
      expect(state.kicked).toBe(0);
      expect(state.touched).toBe(0);
      state.row.lifecycleState = "hibernated";
    };
    state.onKick = () => {
      state.row.lifecycleState = "active";
    };
    expect((await before()).sandboxState).toEqual(live);
    expect(state.sleeps).toBe(1);
    expect(state.kicked).toBe(1);
  });
  test("existing explicit waiting request is not stolen or retried by parallel tools", async () => {
    const { state, before } = fixture();
    state.row.lifecycleState = "provisioning";
    state.row.sandboxProvisioningRunId = "explicit-owner";
    state.admission = { status: "waiting" };
    const results = await Promise.allSettled([before(), before()]);
    expect(
      results.every(
        (r) =>
          r.status === "rejected" &&
          r.reason instanceof WorkspaceDemandCapacityError,
      ),
    ).toBe(true);
    await expect(before()).rejects.toBeInstanceOf(WorkspaceDemandCapacityError);
    expect(state.kicked).toBe(0);
    expect(state.touched).toBe(0);
    expect(state.capacityStops).toBe(1);
  });
  test("actual capacity refusal stops tool attempts once rather than looping", async () => {
    const { state, before } = fixture();
    state.onKick = () => {
      state.row.lifecycleState = "failed";
      state.row.lifecycleError =
        "SANDBOX_CONCURRENCY_LIMIT_REACHED: all slots occupied";
    };
    await expect(before()).rejects.toBeInstanceOf(WorkspaceDemandCapacityError);
    await expect(before()).rejects.toBeInstanceOf(WorkspaceDemandCapacityError);
    expect(state.kicked).toBe(1);
    expect(state.touched).toBe(0);
    expect(state.capacityStops).toBe(1);
  });
  test("retired Modal volume is preserved and blocked without a kick or repeated notice", async () => {
    for (const expiresAt of [undefined, Date.now() + 600_000]) {
      const { state, before } = fixture();
      const retained = {
        type: "modal" as const,
        volumeName: "legacy-volume",
        expiresAt,
      };
      state.row.sandboxState = retained;
      state.row.lifecycleState = "active";
      expect(isVerifiedDemandWorkspace(state.row)).toBe(false);
      const result = await Promise.allSettled([before(), before(), before()]);
      expect(
        result.every(
          (r) =>
            r.status === "rejected" &&
            r.reason.name === "WorkspaceDemandRecoveryError",
        ),
      ).toBe(true);
      await expect(before()).rejects.toThrow("Retained legacy workspace");
      expect(state.kicked).toBe(0);
      expect(state.touched).toBe(0);
      expect(state.recoveryStops).toBe(1);
      expect(state.capacityStops).toBe(0);
      expect(state.row.sandboxState).toEqual(retained);
    }
  });
  test("explicit lifecycle control shares the retained recovery latch without provisioning a new workspace", async () => {
    const { state, before } = fixture();
    state.row.sandboxState = { type: "novita", sandboxId: "retired-id" };
    await expect(before.checkRetainedControl()).rejects.toThrow(
      "Retained legacy workspace",
    );
    await expect(before()).rejects.toThrow("Retained legacy workspace");
    expect(state.kicked).toBe(0);
    expect(state.recoveryStops).toBe(1);
    expect(state.capacityStops).toBe(0);
  });
  test("explicit lifecycle control for an empty workspace never implicitly provisions", async () => {
    const { state, before } = fixture();
    await before.checkRetainedControl();
    expect(state.kicked).toBe(0);
    expect(state.recoveryStops).toBe(0);
  });
  test("cancellation during the workspace read never kicks or touches", async () => {
    for (const sandboxState of [null, live]) {
      const { state, before } = fixture();
      state.row.sandboxState = sandboxState;
      state.row.lifecycleState = "active";
      state.onRead = () => {
        state.cancelled = true;
      };
      await expect(before()).rejects.toThrow("cancelled");
      expect(state.kicked).toBe(0);
      expect(state.touched).toBe(0);
      expect(state.recoveryStops).toBe(0);
    }
  });

  test("cancellation during admission lookup cannot dispatch a new kick", async () => {
    const { state, before } = fixture();
    state.row.sandboxProvisioningRunId = "observed-run";
    state.row.lifecycleState = "provisioning";
    state.onAdmissionRead = () => {
      state.cancelled = true;
    };
    await expect(before()).rejects.toThrow("cancelled");
    expect(state.kicked).toBe(0);
    expect(state.touched).toBe(0);
    expect(state.capacityStops).toBe(0);
  });

  test("cancellation during touch never returns a ready handle to parallel callers", async () => {
    const { state, before } = fixture();
    state.row.sandboxState = live;
    state.row.lifecycleState = "active";
    state.onTouch = () => {
      state.cancelled = true;
    };
    const results = await Promise.allSettled([before(), before(), before()]);
    expect(
      results.every(
        (result) =>
          result.status === "rejected" && result.reason.message === "cancelled",
      ),
    ).toBe(true);
    expect(state.touched).toBe(1);
    expect(state.kicked).toBe(0);
    expect(state.recoveryStops).toBe(0);
  });

  test("cancellation while an already-dispatched kick resolves does not observe or latch a false recovery", async () => {
    const { state, before } = fixture();
    state.kickResult = {
      status: "skipped",
      reason: "provisioning-status-unknown",
    };
    state.onKick = () => {
      state.cancelled = true;
    };
    await expect(before()).rejects.toThrow("cancelled");
    expect(state.kicked).toBe(1);
    expect(state.recoveryStops).toBe(0);
    expect(state.touched).toBe(0);
  });

  test("cancellation during the post-kick read does not latch a false recovery", async () => {
    const { state, before } = fixture();
    state.kickResult = {
      status: "skipped",
      reason: "provisioning-status-unknown",
    };
    let reads = 0;
    state.onRead = () => {
      if (++reads === 2) state.cancelled = true;
    };
    await expect(before()).rejects.toThrow("cancelled");
    expect(state.kicked).toBe(1);
    expect(state.recoveryStops).toBe(0);
    expect(state.touched).toBe(0);
  });

  test("cancellation during retained-control observation does not authorize the next action", async () => {
    const { state, before } = fixture();
    let controlled = false;
    state.onRead = () => {
      state.cancelled = true;
    };
    await expect(
      (async () => {
        await before.checkRetainedControl();
        controlled = true;
      })(),
    ).rejects.toThrow("cancelled");
    expect(controlled).toBe(false);
    expect(state.touched).toBe(0);
    expect(state.kicked).toBe(0);
  });

  test("cancellation during start prevents any further attempt", async () => {
    const { state, before } = fixture();
    state.onKick = () => {
      state.row.sandboxProvisioningRunId = "claim";
      state.row.lifecycleState = "provisioning";
    };
    state.onSleep = () => {
      state.cancelled = true;
    };
    await expect(before()).rejects.toThrow("cancelled");
    expect(state.kicked).toBe(1);
    expect(state.touched).toBe(0);
  });
});

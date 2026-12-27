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
    onKick: () => {},
    onSleep: () => {},
  };
  const before = createWorkspaceDemandGate({
    read: async () => state.row,
    kick: async () => {
      state.kicked++;
      state.onKick();
      return { status: "started" };
    },
    readAdmission: async () => state.admission,
    touch: async () => {
      state.touched++;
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

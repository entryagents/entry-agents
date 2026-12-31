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
      lifecycleVersion: undefined as number | undefined,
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
    kickResult: { status: "started", reason: undefined as string | undefined },
    onSleep: () => {},
  };
  const before = createWorkspaceDemandGate({
    read: async () => state.row,
    kick: async () => {
      state.kicked++;
      state.onKick();
      return state.kickResult;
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
  test("only the exact non-host canary handle carries machine eligibility", async () => {
    const keys = [
      "ENTRY_ENABLE_VERIFIED_BOXD_DELETE",
      "ENTRY_VERIFIED_BOXD_DELETE_CANARY_MACHINE_ID",
      "ENTRY_HOSTING_BOXD_MACHINE_ID",
    ] as const;
    const old = keys.map((key) => process.env[key]);
    try {
      const { state, before } = fixture();
      state.row.lifecycleState = "active";
      state.row.lifecycleVersion = 7;
      state.row.sandboxState = live;
      delete process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE;
      expect((await before()).sharedTerminalMachineEligible).toBeUndefined();
      process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE = "isolated-canary";
      process.env.ENTRY_VERIFIED_BOXD_DELETE_CANARY_MACHINE_ID = "different";
      expect((await before()).sharedTerminalMachineEligible).toBeUndefined();
      process.env.ENTRY_VERIFIED_BOXD_DELETE_CANARY_MACHINE_ID = live.machineId;
      delete process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
      expect((await before()).sharedTerminalMachineEligible).toBe(true);
      process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = live.machineId;
      expect((await before()).sharedTerminalMachineEligible).toBeUndefined();
    } finally {
      keys.forEach((key, i) => {
        if (old[i] === undefined) delete process.env[key];
        else process.env[key] = old[i];
      });
    }
  });

  test("returns the exact sandbox generation observed with the tool-demand handle", async () => {
    const { state, before } = fixture();
    state.row.lifecycleState = "active";
    state.row.lifecycleVersion = 7;
    state.row.sandboxState = live;
    expect(await before()).toEqual({
      sandboxState: live,
      sandboxLifecycleVersion: 7,
    });
    state.row.lifecycleVersion = 8;
    expect(await before()).toEqual({
      sandboxState: live,
      sandboxLifecycleVersion: 8,
    });
    state.row.lifecycleVersion = undefined;
    expect(await before()).toEqual({ sandboxState: live });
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

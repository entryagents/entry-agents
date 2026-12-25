import { describe, expect, test } from "bun:test";
import {
  ensureBoxdMachineAgentReady,
  isBoxdAgentUnreachableError,
  type RecoverableBoxdMachine,
} from "./recovery";

describe("isBoxdAgentUnreachableError", () => {
  test("detects real Boxd VM agent transport and timeout errors", () => {
    expect(
      isBoxdAgentUnreachableError(
        new Error(
          "cannot connect to VM agent: agent at 10.31.11.229:57073 did not answer within 15s (last error: transport error). The command did not start; it is safe to retry",
        ),
      ),
    ).toBe(true);
    expect(
      isBoxdAgentUnreachableError(new Error("exec timed out after 12000ms")),
    ).toBe(true);
    expect(
      isBoxdAgentUnreachableError(new Error("permission denied on /workspace")),
    ).toBe(false);
  });
});

describe("ensureBoxdMachineAgentReady", () => {
  const baseMachine: RecoverableBoxdMachine = {
    id: "vm-old",
    name: "entry-session-1",
    status: "running",
  };

  test("returns immediately when initial probe succeeds", async () => {
    const calls: string[] = [];
    const res = await ensureBoxdMachineAgentReady(baseMachine, {
      execProbe: async (id) => {
        calls.push(`probe:${id}`);
      },
      reboot: async () => {
        calls.push("reboot");
      },
      stop: async () => {
        calls.push("stop");
      },
      start: async () => {
        calls.push("start");
      },
      waitUntilReady: async () => {
        calls.push("wait");
      },
      deleteMachine: async () => {
        calls.push("delete");
      },
      createReplacement: async () => ({
        id: "vm-new",
        name: baseMachine.name,
      }),
    });

    expect(res.recoveredBy).toBe("none");
    expect(res.reprovisioned).toBe(false);
    expect(calls).toEqual(["probe:vm-old"]);
  });

  test("recovers in-place via reboot when VM agent is temporarily wedged", async () => {
    let attempts = 0;
    const calls: string[] = [];
    const res = await ensureBoxdMachineAgentReady(baseMachine, {
      execProbe: async (id) => {
        calls.push(`probe:${id}`);
        attempts += 1;
        if (attempts === 1) {
          throw new Error(
            "cannot connect to VM agent: agent at 10.31.11.229:57073 did not answer within 15s (last error: transport error)",
          );
        }
      },
      reboot: async (id) => {
        calls.push(`reboot:${id}`);
      },
      stop: async () => {
        calls.push("stop");
      },
      start: async () => {
        calls.push("start");
      },
      waitUntilReady: async (id) => {
        calls.push(`wait:${id}`);
      },
      deleteMachine: async () => {
        calls.push("delete");
      },
      createReplacement: async () => ({
        id: "vm-new",
        name: baseMachine.name,
      }),
    });

    expect(res.recoveredBy).toBe("reboot");
    expect(res.reprovisioned).toBe(false);
    expect(res.machine.id).toBe("vm-old");
    expect(calls).toEqual([
      "probe:vm-old",
      "reboot:vm-old",
      "wait:vm-old",
      "probe:vm-old",
    ]);
  });

  test("escalates from failed reboot to stop+start and preserves VM disk", async () => {
    let attempts = 0;
    const calls: string[] = [];
    const res = await ensureBoxdMachineAgentReady(baseMachine, {
      execProbe: async (id) => {
        calls.push(`probe:${id}`);
        attempts += 1;
        if (attempts === 1) {
          throw new Error("exec timed out after 12000ms");
        }
      },
      reboot: async () => {
        calls.push("reboot");
        throw new Error("couldn't reboot that machine");
      },
      stop: async (id) => {
        calls.push(`stop:${id}`);
      },
      start: async (id) => {
        calls.push(`start:${id}`);
      },
      waitUntilReady: async (id) => {
        calls.push(`wait:${id}`);
      },
      deleteMachine: async () => {
        calls.push("delete");
      },
      createReplacement: async () => ({
        id: "vm-new",
        name: baseMachine.name,
      }),
    });

    expect(res.recoveredBy).toBe("stop_start");
    expect(res.reprovisioned).toBe(false);
    expect(res.machine.id).toBe("vm-old");
    expect(calls).toEqual([
      "probe:vm-old",
      "reboot",
      "stop:vm-old",
      "start:vm-old",
      "wait:vm-old",
      "probe:vm-old",
    ]);
  });

  test("preserveDisk retains the VM when both in-place recovery attempts fail", async () => {
    const calls: string[] = [];
    const original = new Error("exec timed out after 12000ms");
    await expect(
      ensureBoxdMachineAgentReady(baseMachine, {
        preserveDisk: true,
        execProbe: async () => {
          throw original;
        },
        reboot: async () => {
          throw new Error("reboot failed");
        },
        stop: async () => {
          throw new Error("stop failed");
        },
        start: async () => {},
        waitUntilReady: async () => {},
        deleteMachine: async () => {
          calls.push("delete");
        },
        createReplacement: async () => {
          calls.push("replace");
          return baseMachine;
        },
      }),
    ).rejects.toThrow("machine retained");
    expect(calls).toEqual([]);
  });

  test("reprovisions a fresh VM when reboot and stop both fail on a zombie node", async () => {
    const calls: string[] = [];
    const res = await ensureBoxdMachineAgentReady(baseMachine, {
      execProbe: async (id) => {
        calls.push(`probe:${id}`);
        if (id === "vm-old") {
          throw new Error(
            "cannot connect to VM agent: agent at 10.31.11.229:57073 did not answer within 15s (last error: transport error)",
          );
        }
      },
      reboot: async () => {
        calls.push("reboot");
        throw new Error("couldn't reboot that machine");
      },
      stop: async () => {
        calls.push("stop");
        throw new Error("couldn't stop that machine");
      },
      start: async () => {
        calls.push("start");
      },
      waitUntilReady: async (id) => {
        calls.push(`wait:${id}`);
      },
      deleteMachine: async (id) => {
        calls.push(`delete:${id}`);
      },
      createReplacement: async ({ deleteSucceeded }) => {
        calls.push(`create:deleted=${deleteSucceeded}`);
        return { id: "vm-fresh", name: baseMachine.name, status: "running" };
      },
    });

    expect(res.recoveredBy).toBe("reprovision");
    expect(res.reprovisioned).toBe(true);
    expect(res.machine.id).toBe("vm-fresh");
    expect(calls).toEqual([
      "probe:vm-old",
      "reboot",
      "stop",
      "delete:vm-old",
      "create:deleted=true",
      "wait:vm-fresh",
      "probe:vm-fresh",
    ]);
  });

  test("signals deleteSucceeded: false when deleteMachine also fails on a zombie Boxd node", async () => {
    const seenDeleteFlags: boolean[] = [];
    const res = await ensureBoxdMachineAgentReady(baseMachine, {
      execProbe: async (id) => {
        if (id === "vm-old") {
          throw new Error("cannot connect to VM agent: transport error");
        }
      },
      reboot: async () => {
        throw new Error("couldn't reboot that machine");
      },
      stop: async () => {
        throw new Error("couldn't stop that machine");
      },
      start: async () => {},
      waitUntilReady: async () => {},
      deleteMachine: async () => {
        throw new Error("couldn't destroy that machine");
      },
      createReplacement: async ({ deleteSucceeded }) => {
        seenDeleteFlags.push(deleteSucceeded);
        return {
          id: "vm-fresh-r1",
          name: "entry-session-1-r1",
          status: "running",
        };
      },
    });

    expect(seenDeleteFlags).toEqual([false]);
    expect(res.reprovisioned).toBe(true);
    expect(res.machine.id).toBe("vm-fresh-r1");
  });

  test("does not evict or reboot on non-transport errors", async () => {
    await expect(
      ensureBoxdMachineAgentReady(baseMachine, {
        execProbe: async () => {
          throw new Error("ENOSPC: no space left on device");
        },
        reboot: async () => {
          throw new Error("should not reboot");
        },
        stop: async () => {
          throw new Error("should not stop");
        },
        start: async () => {
          throw new Error("should not start");
        },
        waitUntilReady: async () => {},
        deleteMachine: async () => {
          throw new Error("should not delete");
        },
        createReplacement: async () => baseMachine,
      }),
    ).rejects.toThrow("ENOSPC");
  });
});

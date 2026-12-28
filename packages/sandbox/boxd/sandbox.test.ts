import { describe, expect, test } from "bun:test";
import type { Boxd } from "@boxd-sh/sdk";
import { BoxdSandbox } from "./sandbox.ts";

function createFakeBoxdClient() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let checkpointListStatus: "pending" | "ready" | "failed" = "ready";

  const client = {
    snapshots: {
      create: async (machineId: string, name: string) => {
        calls.push({ method: "snapshots.create", args: [machineId, name] });
        return { id: "snap_1", name };
      },
      get: async (name: string) => {
        calls.push({ method: "snapshots.get", args: [name] });
        return { id: "snap_1", name, status: "ready" };
      },
      delete: async (name: string) => {
        calls.push({ method: "snapshots.delete", args: [name] });
      },
    },
    machines: {
      get: async (machineId: string) => {
        calls.push({ method: "machines.get", args: [machineId] });
        return {
          id: machineId,
          name: "entry-test",
          status: "running",
          resources: {
            vcpu: 4,
            memoryBytes: 8 * 1024 * 1024 * 1024,
            diskBytes: 100 * 1024 * 1024 * 1024,
          },
          access: {
            url: "https://entry-test.boxd.sh",
            desktopUrl: "https://app.boxd.sh/desktop/entry-test",
            sshPort: 2222,
          },
          egressAllow: ["api.github.com"],
          bootTimeMs: 420,
        };
      },
      waitUntilReady: async (machineId: string) => {
        calls.push({ method: "machines.waitUntilReady", args: [machineId] });
      },
      resize: async (
        machineId: string,
        params: { vcpu?: number; memory?: string },
      ) => {
        calls.push({ method: "machines.resize", args: [machineId, params] });
        return {
          vcpu: params.vcpu ?? 4,
          memoryBytes: 16 * 1024 * 1024 * 1024,
          rebooted: true,
        };
      },
      fork: async (
        machineId: string,
        params: { name?: string; isolated?: boolean },
      ) => {
        calls.push({ method: "machines.fork", args: [machineId, params] });
        return {
          id: "vm_fork_1",
          name: params.name ?? "entry-fork",
          access: { url: "https://entry-fork.boxd.sh" },
        };
      },
      setEgressAllow: async (machineId: string, entries: string[]) => {
        calls.push({
          method: "machines.setEgressAllow",
          args: [machineId, entries],
        });
        return entries;
      },
      logs: async function* (machineId: string, params: { follow: boolean }) {
        calls.push({ method: "machines.logs", args: [machineId, params] });
        const encoder = new TextEncoder();
        yield encoder.encode("boot line 1\n");
        yield encoder.encode("boot line 2\n");
      },
      checkpoints: {
        create: async (machineId: string, name: string) => {
          calls.push({ method: "checkpoints.create", args: [machineId, name] });
          return { id: "cp_1", name, status: "pending" };
        },
        list: async (machineId: string) => {
          calls.push({ method: "checkpoints.list", args: [machineId] });
          return [
            {
              id: "cp_1",
              name: "before-refactor",
              status: checkpointListStatus,
              sizeBytes: 2048,
              createdAt: new Date("2026-11-18T00:00:00.000Z"),
              available: checkpointListStatus === "ready",
            },
          ];
        },
        restore: async (machineId: string, name: string) => {
          calls.push({
            method: "checkpoints.restore",
            args: [machineId, name],
          });
        },
        delete: async (machineId: string, name: string) => {
          calls.push({ method: "checkpoints.delete", args: [machineId, name] });
        },
      },
      ports: {
        expose: async (
          machineId: string,
          port: number,
          params?: { protocol?: "tcp" | "udp" | "both" },
        ) => {
          calls.push({
            method: "ports.expose",
            args: [machineId, port, params],
          });
          return {
            machinePort: port,
            publicPort: 40001,
            protocol: params?.protocol ?? "tcp",
            dns: "proxy.boxd.sh",
          };
        },
        unexpose: async (machineId: string, port: number) => {
          calls.push({ method: "ports.unexpose", args: [machineId, port] });
          return {
            machinePort: port,
            publicPort: 40001,
            protocol: "tcp",
            dns: "proxy.boxd.sh",
          };
        },
        list: async (machineId: string) => {
          calls.push({ method: "ports.list", args: [machineId] });
          return [
            {
              machinePort: 5432,
              publicPort: 40001,
              protocol: "tcp",
              dns: "proxy.boxd.sh",
            },
          ];
        },
      },
      proxies: {
        list: async (machineId: string) => {
          calls.push({ method: "proxies.list", args: [machineId] });
          return [
            {
              name: "api",
              domain: "api.entry-test.boxd.sh",
              port: 4000,
              portMode: "locked",
              isDefault: false,
            },
          ];
        },
        create: async (machineId: string, name: string, port: number) => {
          calls.push({
            method: "proxies.create",
            args: [machineId, name, port],
          });
          return { name, port };
        },
        setPort: async (
          machineId: string,
          port: number | "auto",
          params?: { name?: string },
        ) => {
          calls.push({
            method: "proxies.setPort",
            args: [machineId, port, params],
          });
        },
      },
      files: {
        mkdir: async (machineId: string, path: string) => {
          calls.push({ method: "files.mkdir", args: [machineId, path] });
        },
      },
      exec: async (machineId: string, params: unknown) => {
        calls.push({ method: "machines.exec", args: [machineId, params] });
        return { stdout: "", stderr: "", exitCode: 0, success: true };
      },
    },
    close: async () => {
      calls.push({ method: "close", args: [] });
    },
  };

  return {
    client: client as unknown as Boxd,
    calls,
    setCheckpointStatus: (status: "pending" | "ready" | "failed") => {
      checkpointListStatus = status;
    },
  };
}

test("passive Boxd inspection never creates a PID file, workspace directory, proxy, or wakes a VM after attach", async () => {
  const { client, calls } = createFakeBoxdClient();
  const sandbox = new BoxdSandbox(
    client,
    "vm_1",
    "entry-test",
    { lightweight: true, resume: false },
    "boxd.sh",
    new Set(),
    false,
    new Map([[3000, "p3000.entry-test.boxd.sh"]]),
  );
  expect(sandbox.domain(3000)).toBe("https://p3000.entry-test.boxd.sh");
  expect(() => sandbox.domain(9999)).toThrow("No existing proxy route");
  await sandbox.exec("kill -0 42", sandbox.workingDirectory, 5000);
  expect(calls.map((call) => call.method)).toEqual(["machines.exec"]);
  expect(calls[0]?.args[1]).toMatchObject({
    command: ["bash", "-c", "kill -0 42"],
  });

  // The machine can suspend after connect's initial status check.
  calls.length = 0;
  const failingClient = {
    machines: {
      exec: async () => {
        throw new Error("machine is suspended");
      },
      get: async () => {
        throw new Error("unexpected wake/recovery check");
      },
    },
  };
  const raced = new BoxdSandbox(
    failingClient as unknown as Boxd,
    "vm_1",
    "entry-test",
    { lightweight: true, resume: false },
  );
  await expect(
    raced.exec("ss -tln", raced.workingDirectory, 5000),
  ).rejects.toThrow("machine is suspended");
  expect(calls).toHaveLength(0);
});

describe("BoxdSandbox capabilities", () => {
  test("creates native snapshots and checkpoints, and waits for readiness on restore", async () => {
    const { client, calls } = createFakeBoxdClient();
    const sandbox = new BoxdSandbox(client, "vm_1", "entry-test");

    const snap = await sandbox.snapshot();
    expect(snap.snapshotId).toBe("snap-entry-test");

    const cp = await sandbox.createCheckpoint("Before Refactor!");
    expect(cp).toMatchObject({
      id: "cp_1",
      name: "before-refactor",
      status: "ready",
    });

    await sandbox.restoreCheckpoint("before-refactor");
    await sandbox.deleteCheckpoint("before-refactor");

    expect(calls.map((c) => c.method)).toContain("snapshots.create");
    expect(calls.map((c) => c.method)).toContain("checkpoints.restore");
    expect(calls.map((c) => c.method)).toContain("machines.waitUntilReady");
    expect(calls.map((c) => c.method)).toContain("checkpoints.delete");
  });

  test("manages raw TCP/UDP ports and HTTPS proxy routes including auto mode", async () => {
    const { client, calls } = createFakeBoxdClient();
    const sandbox = new BoxdSandbox(client, "vm_1", "entry-test");

    const raw = await sandbox.exposePort(5432, "tcp");
    expect(raw).toEqual({
      machinePort: 5432,
      publicPort: 40001,
      protocol: "tcp",
      dns: "proxy.boxd.sh",
    });

    const autoRoute = await sandbox.exposeProxy("auto");
    expect(autoRoute).toEqual({
      url: "https://entry-test.boxd.sh",
      port: "auto",
    });

    const namedRoute = await sandbox.exposeProxy(8080, "docs");
    expect(namedRoute).toEqual({
      url: "https://docs.entry-test.boxd.sh",
      port: 8080,
      name: "docs",
    });
    expect(sandbox.domain(8080)).toBe("https://p8080.entry-test.boxd.sh");

    await sandbox.unexposePort(5432);
    const rawList = await sandbox.listExposedPorts();
    const proxyList = await sandbox.listProxies();
    expect(rawList).toHaveLength(1);
    expect(proxyList).toHaveLength(1);
    expect(calls.map((c) => c.method)).toContain("proxies.create");
  });

  test("enforces isolated: true when forking, caps logs, resizes cleanly, and updates egress allowlist", async () => {
    const { client, calls } = createFakeBoxdClient();
    const sandbox = new BoxdSandbox(client, "vm_1", "entry-test");

    const logs = await sandbox.getLogs(10);
    expect(logs).toBe("ot line 2\n");

    const resized = await sandbox.resize({ vcpu: 8, memory: "16G" });
    expect(resized).toMatchObject({ vcpu: 8, rebooted: true });
    expect(calls.map((c) => c.method)).toContain("machines.waitUntilReady");

    const forked = await sandbox.fork("My Fork Test!");
    expect(forked).toEqual({
      machineId: "vm_fork_1",
      machineName: "my-fork-test",
      url: "https://entry-fork.boxd.sh",
    });
    const forkCall = calls.find((c) => c.method === "machines.fork");
    expect(forkCall?.args[1]).toEqual({ name: "my-fork-test", isolated: true });

    const allow = await sandbox.setEgressAllow(["api.github.com"]);
    expect(allow).toEqual(["api.github.com"]);

    const info = await sandbox.getInfo();
    expect(info).toMatchObject({
      status: "running",
      vcpu: 4,
      url: "https://entry-test.boxd.sh",
      sshPort: 2222,
    });
  });

  test("rejects checkpoint restore when checkpoint failed", async () => {
    const { client, setCheckpointStatus } = createFakeBoxdClient();
    setCheckpointStatus("failed");
    const sandbox = new BoxdSandbox(client, "vm_1", "entry-test");

    await expect(sandbox.restoreCheckpoint("before-refactor")).rejects.toThrow(
      "failed",
    );
  });

  test("execDetached spawns on persistent VMs and fails fast on legacy ubuntu container images", async () => {
    const { client } = createFakeBoxdClient();
    const vmSandbox = new BoxdSandbox(
      client,
      "vm_1",
      "entry-test",
      undefined,
      "boxd.sh",
      new Set(),
      false,
    );
    const spawned = await vmSandbox.execDetached("npm run dev", "/tmp");
    expect(spawned.commandId).toStartWith("cmd_");

    const legacySandbox = new BoxdSandbox(
      client,
      "vm_legacy",
      "entry-legacy",
      undefined,
      "boxd.sh",
      new Set(),
      true,
    );
    await expect(
      legacySandbox.execDetached("npm run dev", "/tmp"),
    ).rejects.toThrow(/legacy container image/i);
  });

  test("exec streams live stdout/stderr via streamExec and preserves partial output on timeout", async () => {
    const encoder = new TextEncoder();
    const calls: Array<{ method: string; args: unknown[] }> = [];

    const streamClient = {
      machines: {
        streamExec: (machineId: string, params: unknown) => {
          calls.push({
            method: "machines.streamExec",
            args: [machineId, params],
          });
          const stdoutChunks = [
            encoder.encode("step 1\n"),
            encoder.encode("step 2\n"),
          ];
          const stderrChunks = [encoder.encode("warn 1\n")];
          return {
            stdout: (async function* () {
              for (const chunk of stdoutChunks) {
                yield chunk;
                await new Promise((resolve) => setTimeout(resolve, 15));
              }
            })(),
            stderr: (async function* () {
              for (const chunk of stderrChunks) {
                yield chunk;
              }
            })(),
            wait: async () => {
              await new Promise((resolve) => setTimeout(resolve, 40));
              return 0;
            },
            close: () => {
              calls.push({ method: "stream.close", args: [] });
            },
            [Symbol.asyncIterator]() {
              return this.stdout[Symbol.asyncIterator]();
            },
          };
        },
        exec: async (machineId: string, params: unknown) => {
          calls.push({ method: "machines.exec", args: [machineId, params] });
          return { stdout: "", stderr: "", exitCode: 0, success: true };
        },
      },
    } as unknown as Boxd;

    const sandbox = new BoxdSandbox(streamClient, "vm_1", "entry-test");
    const updates: Array<{ stdout: string; stderr: string }> = [];
    const okResult = await sandbox.exec("echo hi", "/tmp", 2_000, {
      onOutput: (u) => updates.push({ stdout: u.stdout, stderr: u.stderr }),
    });

    expect(okResult.success).toBe(true);
    expect(okResult.stdout).toBe("step 1\nstep 2\n");
    expect(okResult.stderr).toBe("warn 1\n");
    expect(updates.length).toBeGreaterThan(0);

    // Timeout case: preserves partial stdout already streamed before deadline
    const hangingClient = {
      machines: {
        streamExec: (machineId: string, params: unknown) => {
          calls.push({
            method: "machines.streamExec",
            args: [machineId, params],
          });
          return {
            stdout: (async function* () {
              yield encoder.encode("installing deps...\n");
              await new Promise((resolve) => setTimeout(resolve, 500));
            })(),
            stderr: (async function* () {
              await new Promise((resolve) => setTimeout(resolve, 500));
              yield new Uint8Array(0);
            })(),
            wait: async () => {
              await new Promise((resolve) => setTimeout(resolve, 500));
              return 0;
            },
            close: () => {
              calls.push({ method: "stream.close.timeout", args: [] });
            },
          };
        },
        exec: async (machineId: string, params: unknown) => {
          calls.push({
            method: "machines.exec.kill",
            args: [machineId, params],
          });
          return { stdout: "", stderr: "", exitCode: 0, success: true };
        },
      },
    } as unknown as Boxd;

    const timeoutSandbox = new BoxdSandbox(hangingClient, "vm_1", "entry-test");
    const timedOutResult = await timeoutSandbox.exec("bun i", "/tmp", 60);
    expect(timedOutResult.success).toBe(false);
    expect(timedOutResult.timedOut).toBe(true);
    expect(timedOutResult.stdout).toContain("installing deps...");
    expect(timedOutResult.stderr).toContain("Command timed out");
  });
});

test("Boxd terminal stop writes a cancellation sentinel and targets only exact command ID", async () => {
  const { client, calls } = createFakeBoxdClient();
  const sandbox = new BoxdSandbox(client, "vm_1", "entry-test");
  await sandbox.killCommand("boxd_123_abc");
  const call = calls.find((c) => c.method === "machines.exec");
  expect(JSON.stringify(call?.args)).toContain(
    "touch /tmp/.entry_cancel_boxd_123_abc",
  );
  expect(JSON.stringify(call?.args)).toContain("/tmp/.entry_pid_boxd_123_abc");
});

test("configured host cannot construct or use a stale sandbox handle, including hooks", async () => {
  const old = process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
  const { client, calls } = createFakeBoxdClient();
  let hooks = 0;
  try {
    // Simulates a stale local object constructed before deployment config.
    delete process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
    const stale = new BoxdSandbox(client, "fixture-host", "host-name", {
      hooks: {
        beforeStop: async () => {
          hooks++;
        },
      },
    });
    process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = "fixture-host";
    expect(() => new BoxdSandbox(client, "fixture-host", "host-name")).toThrow(
      "Hosting machine is protected",
    );
    expect(() => stale.domain(3000)).toThrow("Hosting machine is protected");
    expect(() => stale.getState()).toThrow("Hosting machine is protected");
    for (const action of [
      () => stale.stop(),
      () => stale.destroy(),
      () => stale.pause(),
      () => stale.exec("fixture command", "/tmp", 1000),
      () => stale.execDetached("fixture command", "/tmp"),
      () => stale.stat("/tmp"),
      () => stale.access("/tmp"),
      () => stale.readdir("/tmp", { withFileTypes: true }),
      () => stale.readFile("/tmp/test", "utf-8"),
      () => stale.writeFile("/tmp/test", "fixture", "utf-8"),
      () => stale.killCommand("boxd_123_abc"),
      () => stale.getInfo(),
      () => stale.snapshot(),
      () => stale.resize({ vcpu: 4 }),
      () => stale.listProxies(),
      () => stale.fork(),
    ])
      await expect(action()).rejects.toThrow("Hosting machine is protected");
    expect(calls).toEqual([]);
    expect(hooks).toBe(0);
  } finally {
    if (old === undefined) delete process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
    else process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = old;
  }
});

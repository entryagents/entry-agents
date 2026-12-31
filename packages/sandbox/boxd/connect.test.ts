import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

const calls: Array<{ method: string; args: unknown[] }> = [];
const clientOptions: unknown[] = [];
const clientCalls: Array<{ method: string; maxRetries: number | undefined }> =
  [];
let machineStatus: string = "running";
let waitUntilReadyError: Error | null = null;
let originalBoxdApiKey: string | undefined;

const fakeClient = {
  machines: {
    get: async (idOrName: string) => {
      calls.push({ method: "machines.get", args: [idOrName] });
      return {
        id: "vm_1",
        name: "entry-test",
        status: machineStatus,
        resources: {
          vcpu: 1,
          memoryBytes: 2 * 1024 ** 3,
          diskBytes: 20 * 1024 ** 3,
        },
      };
    },
    list: async () => {
      calls.push({ method: "machines.list", args: [] });
      return [];
    },
    create: async (params: unknown) => {
      calls.push({ method: "machines.create", args: [params] });
      return { id: "vm_2", name: "entry-test", status: "running" };
    },
    delete: async (id: string) => {
      calls.push({ method: "machines.delete", args: [id] });
    },
    start: async (id: string) => {
      calls.push({ method: "machines.start", args: [id] });
    },
    wake: async (id: string) => {
      calls.push({ method: "machines.wake", args: [id] });
    },
    resume: async (id: string) => {
      calls.push({ method: "machines.resume", args: [id] });
    },
    setAutoSuspendTimeout: async (id: string, seconds: number) => {
      calls.push({
        method: "machines.setAutoSuspendTimeout",
        args: [id, seconds],
      });
    },
    setAutoHibernateTimeout: async (id: string, seconds: number) => {
      calls.push({
        method: "machines.setAutoHibernateTimeout",
        args: [id, seconds],
      });
    },
    setBotProtection: async (id: string, enabled: boolean) => {
      calls.push({ method: "machines.setBotProtection", args: [id, enabled] });
    },
    resize: async (id: string, params: { vcpu?: number; memory?: string }) => {
      calls.push({ method: "machines.resize", args: [id, params] });
      return {
        vcpu: params.vcpu ?? 1,
        memoryBytes: (params.vcpu ?? 1) * 4 * 1024 ** 3,
        rebooted: true,
      };
    },
    waitUntilReady: async (id: string, opts?: unknown) => {
      calls.push({ method: "machines.waitUntilReady", args: [id, opts] });
      if (waitUntilReadyError) {
        throw waitUntilReadyError;
      }
      return { id, name: "entry-test", status: machineStatus };
    },
    proxies: {
      list: async (
        id: string,
      ): Promise<Array<{ name: string; port: number; domain: string }>> => {
        calls.push({ method: "proxies.list", args: [id] });
        return [];
      },
      create: async (id: string, name: string, port: number) => {
        calls.push({ method: "proxies.create", args: [id, name, port] });
      },
      setPort: async (id: string, port: number, params?: unknown) => {
        calls.push({ method: "proxies.setPort", args: [id, port, params] });
      },
    },
    exec: async (id: string, params: unknown) => {
      calls.push({ method: "machines.exec", args: [id, params] });
      return { stdout: "", stderr: "", exitCode: 0, success: true };
    },
  },
};

mock.module("@boxd-sh/sdk", () => ({
  Boxd: class MockBoxd {
    machines: typeof fakeClient.machines;
    constructor(options?: { maxRetries?: number }) {
      clientOptions.push(options);
      // Resolve methods dynamically so individual tests can replace fixture
      // methods even after a pooled SDK client was constructed.
      this.machines = new Proxy(fakeClient.machines, {
        get(target, key, receiver) {
          const value: unknown = Reflect.get(target, key, receiver);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            clientCalls.push({
              method: String(key),
              maxRetries: options?.maxRetries,
            });
            return Reflect.apply(value, target, args);
          };
        },
      });
    }
  },
}));

const { connectBoxd } = await import("./connect.ts");

describe("connectBoxd stability", () => {
  beforeEach(() => {
    calls.length = 0;
    machineStatus = "running";
    waitUntilReadyError = null;
    originalBoxdApiKey = process.env.BOXD_API_KEY;
    process.env.BOXD_API_KEY = "test-boxd-key";
  });

  afterEach(() => {
    if (originalBoxdApiKey === undefined) {
      delete process.env.BOXD_API_KEY;
    } else {
      process.env.BOXD_API_KEY = originalBoxdApiKey;
    }
  });

  test("lightweight connect on a running VM skips waitUntilReady, timeout updates, proxies, and bootstrap", async () => {
    const sandbox = await connectBoxd(
      { machineId: "vm_1", machineName: "entry-test" },
      { lightweight: true, ports: [3000] },
    );

    expect(sandbox.type).toBe("cloud");
    const methods = calls.map((c) => c.method);
    expect(methods).toContain("machines.get");
    expect(methods).not.toContain("machines.waitUntilReady");
    expect(methods).not.toContain("machines.setAutoSuspendTimeout");
    expect(methods).not.toContain("machines.setAutoHibernateTimeout");
    expect(methods).not.toContain("machines.setBotProtection");
    expect(methods).not.toContain("proxies.list");
    expect(methods).not.toContain("machines.exec");
  });

  test("admitted existing identity is checked before any paid wake or provider mutation", async () => {
    const exact = {
      machineId: "vm_1",
      machineName: "entry-test",
      allocatedVcpus: 1,
    };
    const state = { machineId: "vm_1", machineName: "entry-test" };
    const originalGet = fakeClient.machines.get;
    machineStatus = "hibernated";
    let checks = 0;
    const beforeWake = async () => {
      checks++;
    };
    for (const changed of [
      { id: "wrong" },
      { name: "wrong" },
      {
        resources: {
          vcpu: 2,
          memoryBytes: 4 * 1024 ** 3,
          diskBytes: 20 * 1024 ** 3,
        },
      },
    ]) {
      fakeClient.machines.get = async (id) => ({
        ...(await originalGet(id)),
        ...changed,
      });
      calls.length = 0;
      await expect(
        connectBoxd(state, {
          lightweight: true,
          boxdExistingIdentity: exact,
          boxdBeforeExistingWake: beforeWake,
        }),
      ).rejects.toThrow("identity or allocated size changed");
      expect(calls.map((c) => c.method)).toEqual(["machines.get"]);
      expect(checks).toBe(0);
    }
    fakeClient.machines.get = originalGet;
    calls.length = 0;
    await expect(
      connectBoxd(state, { lightweight: true, boxdExistingIdentity: exact }),
    ).rejects.toThrow("no fresh admission check");
    expect(calls.map((c) => c.method)).toEqual(["machines.get"]);
    await expect(
      connectBoxd(state, {
        lightweight: true,
        boxdExistingIdentity: exact,
        boxdBeforeExistingWake: async () => {
          throw new Error("admission revoked");
        },
      }),
    ).rejects.toThrow("admission revoked");
    expect(calls.map((c) => c.method)).toEqual([
      "machines.get",
      "machines.get",
    ]);
    for (const [status, method] of [
      ["stopped", "machines.start"],
      ["hibernated", "machines.wake"],
      ["suspended", "machines.resume"],
    ] as const) {
      calls.length = 0;
      machineStatus = status;
      await connectBoxd(state, {
        lightweight: true,
        boxdExistingIdentity: exact,
        boxdBeforeExistingWake: async (observed) => {
          expect(observed).toEqual(exact);
          expect(calls.map((c) => c.method)).toEqual(["machines.get"]);
          calls.push({ method: "admission.rechecked", args: [] });
        },
      });
      expect(calls.map((c) => c.method)).toEqual([
        "machines.get",
        "admission.rechecked",
        method,
        "machines.waitUntilReady",
      ]);
    }
    calls.length = 0;
    machineStatus = "running";
    await connectBoxd(state, {
      lightweight: true,
      boxdExistingIdentity: exact,
      boxdBeforeExistingWake: beforeWake,
    });
    expect(calls.map((c) => c.method)).toEqual(["machines.get"]);
    expect(checks).toBe(0);
    calls.length = 0;
    machineStatus = "hibernated";
    // Higher-tier aliases also recheck, in case entitlement changed while
    // the provider lookup was in flight, without imposing a fixed vCPU size.
    await expect(
      connectBoxd(state, {
        lightweight: true,
        boxdBeforeExistingWake: async (observed) => {
          expect(observed).toEqual(exact);
          throw new Error("plan changed");
        },
      }),
    ).rejects.toThrow("plan changed");
    expect(calls.map((c) => c.method)).toEqual(["machines.get"]);
  });

  test("full connect warns on failed idle setting; next full connect retries only unapplied setting", async () => {
    const originalGet = fakeClient.machines.get;
    const originalSuspend = fakeClient.machines.setAutoSuspendTimeout;
    const originalHibernate = fakeClient.machines.setAutoHibernateTimeout;
    const observed = { suspendAfter: 0, hibernateAfter: 240, destroyAfter: 0 };
    let hibernateCalls = 0;
    fakeClient.machines.get = async (id) => ({
      ...(await originalGet(id)),
      idle: { ...observed },
    });
    fakeClient.machines.setAutoSuspendTimeout = async (id, seconds) => {
      await originalSuspend(id, seconds);
      observed.suspendAfter = seconds;
    };
    fakeClient.machines.setAutoHibernateTimeout = async (id, seconds) => {
      await originalHibernate(id, seconds);
      if (++hibernateCalls === 1) throw new Error("fixture provider failure");
      observed.hibernateAfter = seconds;
    };
    try {
      const workspace = await connectBoxd(
        { machineId: "vm_1", machineName: "entry-test" },
        {
          autoSuspendSeconds: 120,
          autoHibernateSeconds: 180,
          autoDestroySeconds: 90,
        },
      );
      expect(workspace.type).toBe("cloud");
      expect(observed).toEqual({
        suspendAfter: 120,
        hibernateAfter: 240,
        destroyAfter: 0,
      });
      // No second provider round on startup. A later full connect observes
      // machine state and can apply only the timer that is still different.
      expect(
        calls.filter((call) => call.method === "machines.get"),
      ).toHaveLength(1);
      expect(hibernateCalls).toBe(1);
      await connectBoxd(
        { machineId: "vm_1", machineName: "entry-test" },
        {
          autoSuspendSeconds: 120,
          autoHibernateSeconds: 180,
          autoDestroySeconds: 90,
        },
      );
      expect(observed).toEqual({
        suspendAfter: 120,
        hibernateAfter: 180,
        destroyAfter: 0,
      });
      expect(
        calls.filter(
          (call) => call.method === "machines.setAutoSuspendTimeout",
        ),
      ).toHaveLength(1);
      expect(
        calls.filter(
          (call) => call.method === "machines.setAutoHibernateTimeout",
        ),
      ).toHaveLength(2);
      expect(calls.some((call) => call.method === "machines.delete")).toBe(
        false,
      );
    } finally {
      fakeClient.machines.get = originalGet;
      fakeClient.machines.setAutoSuspendTimeout = originalSuspend;
      fakeClient.machines.setAutoHibernateTimeout = originalHibernate;
    }
  });

  test("non-resuming lightweight status attach does not wake or create inactive VM", async () => {
    for (const status of ["stopped", "suspended", "hibernated"]) {
      calls.length = 0;
      machineStatus = status;
      await expect(
        connectBoxd(
          { machineId: "vm_1", machineName: "entry-test" },
          { lightweight: true, resume: false, createIfMissing: false },
        ),
      ).rejects.toThrow("not running");
      expect(calls.map((call) => call.method)).toEqual(["machines.get"]);
    }
  });

  test("passive lightweight attach reads existing proxy routes without mutating them", async () => {
    const originalList = fakeClient.machines.proxies.list;
    fakeClient.machines.proxies.list = async (id) => {
      calls.push({ method: "proxies.list", args: [id] });
      return [
        { name: "p3000", port: 3000, domain: "p3000.entry-test.boxd.sh" },
      ];
    };
    try {
      const sandbox = await connectBoxd(
        { machineId: "vm_1", machineName: "entry-test" },
        { lightweight: true, resume: false, createIfMissing: false },
      );
      expect(sandbox.domain?.(3000)).toBe("https://p3000.entry-test.boxd.sh");
      expect(calls.map((call) => call.method)).toEqual([
        "machines.get",
        "proxies.list",
      ]);
    } finally {
      fakeClient.machines.proxies.list = originalList;
    }
  });

  test("does not delete a running VM when waitUntilReady exec probe times out under load", async () => {
    let getCount = 0;
    const origGet = fakeClient.machines.get;
    fakeClient.machines.get = async (idOrName: string) => {
      getCount += 1;
      machineStatus = getCount === 1 ? "suspended" : "running";
      return origGet(idOrName);
    };
    waitUntilReadyError = new Error(
      "machine vm_1 reached 'running' but exec did not succeed within 90000ms",
    );

    try {
      await expect(
        connectBoxd({ machineId: "vm_1", machineName: "entry-test" }, {}),
      ).rejects.toThrow(/exec did not succeed/);

      const methods = calls.map((c) => c.method);
      expect(methods).toContain("machines.resume");
      expect(methods).toContain("machines.waitUntilReady");
      expect(methods).not.toContain("machines.delete");
      expect(methods).not.toContain("machines.create");
    } finally {
      fakeClient.machines.get = origGet;
    }
  });

  test("verifies booted VM size and auto-resizes when snapshot/existing VM size differs from requested 4x16", async () => {
    let resized = false;
    const origGet = fakeClient.machines.get;
    const origResize = fakeClient.machines.resize;
    fakeClient.machines.get = async (idOrName: string) => {
      calls.push({ method: "machines.get", args: [idOrName] });
      return {
        id: "vm_1",
        name: "entry-test",
        status: "running",
        resources: resized
          ? { vcpu: 4, memoryBytes: 16 * 1024 ** 3, diskBytes: 100 * 1024 ** 3 }
          : { vcpu: 1, memoryBytes: 4 * 1024 ** 3, diskBytes: 100 * 1024 ** 3 },
      };
    };
    fakeClient.machines.resize = async (
      id: string,
      params: { vcpu?: number; memory?: string },
    ) => {
      resized = true;
      return origResize(id, params);
    };

    try {
      const sandbox = await connectBoxd(
        { machineId: "vm_1", machineName: "entry-test" },
        { boxdSize: "4x16" },
      );
      expect(sandbox.type).toBe("cloud");
      const resizeCall = calls.find((c) => c.method === "machines.resize");
      expect(resizeCall?.args[1]).toEqual({ vcpu: 4, memory: "16G" });
      expect(calls.map((c) => c.method)).toContain("machines.waitUntilReady");
    } finally {
      fakeClient.machines.get = origGet;
      fakeClient.machines.resize = origResize;
    }
  });

  test("throws BoxdSizeVerificationError if VM still mismatches requested size after resize", async () => {
    const origGet = fakeClient.machines.get;
    fakeClient.machines.get = async (idOrName: string) => {
      calls.push({ method: "machines.get", args: [idOrName] });
      return {
        id: "vm_1",
        name: "entry-test",
        status: "running",
        resources: {
          vcpu: 1,
          memoryBytes: 4 * 1024 ** 3,
          diskBytes: 100 * 1024 ** 3,
        },
      };
    };

    try {
      await expect(
        connectBoxd(
          { machineId: "vm_1", machineName: "entry-test" },
          { boxdSize: "4x16" },
        ),
      ).rejects.toThrow(/instead of requested 4x16/);
    } finally {
      fakeClient.machines.get = origGet;
    }
  });
});

describe("admitted Boxd dispatch receipt ordering", () => {
  test("actual create receipt precedes all setup; failed recording prevents provider mutation", async () => {
    calls.length = 0;
    const get = fakeClient.machines.get;
    const oldKey = process.env.BOXD_API_KEY;
    process.env.BOXD_API_KEY = "fixture-only";
    fakeClient.machines.get = async () => {
      throw { grpcCode: 5 };
    };
    try {
      await expect(
        connectBoxd(
          { machineName: "entry-test" },
          {
            createIfMissing: true,
            boxdAllocationEvidence: {
              beforeCreate: async () => {
                calls.push({ method: "receipt.dispatch", args: [] });
              },
              afterCreate: async (candidate) => {
                calls.push({
                  method: "receipt.candidate",
                  args: [candidate.machineId],
                });
                throw new Error("local receipt failure");
              },
            },
          },
        ),
      ).rejects.toThrow("local receipt failure");
      expect(calls.map((c) => c.method)).toEqual([
        "receipt.dispatch",
        "machines.create",
        "receipt.candidate",
      ]);
    } finally {
      fakeClient.machines.get = get;
      if (oldKey === undefined) delete process.env.BOXD_API_KEY;
      else process.env.BOXD_API_KEY = oldKey;
    }
  });
  test("dispatch receipt failure prevents actual create", async () => {
    calls.length = 0;
    const get = fakeClient.machines.get;
    const oldKey = process.env.BOXD_API_KEY;
    process.env.BOXD_API_KEY = "fixture-only";
    fakeClient.machines.get = async () => {
      throw { grpcCode: 5 };
    };
    try {
      await expect(
        connectBoxd(
          { machineName: "entry-test" },
          {
            createIfMissing: true,
            boxdAllocationEvidence: {
              beforeCreate: async () => {
                throw new Error("receipt lost");
              },
              afterCreate: async () => {
                throw new Error("must not run");
              },
            },
          },
        ),
      ).rejects.toThrow("receipt lost");
      expect(calls).toEqual([]);
    } finally {
      fakeClient.machines.get = get;
      if (oldKey === undefined) delete process.env.BOXD_API_KEY;
      else process.env.BOXD_API_KEY = oldKey;
    }
  });
  test("ambiguous or already-taken create cannot attach by name as a candidate", async () => {
    calls.length = 0;
    const create = fakeClient.machines.create,
      get = fakeClient.machines.get;
    const oldKey = process.env.BOXD_API_KEY;
    process.env.BOXD_API_KEY = "fixture-only";
    fakeClient.machines.get = async () => {
      throw { grpcCode: 5 };
    };
    fakeClient.machines.create = async () => {
      calls.push({ method: "create.timeout", args: [] });
      throw new Error("already taken");
    };
    try {
      await expect(
        connectBoxd(
          { machineName: "entry-test" },
          {
            createIfMissing: true,
            boxdAllocationEvidence: {
              beforeCreate: async () => {
                calls.push({ method: "receipt.dispatch", args: [] });
              },
              afterCreate: async () => {
                throw new Error("must not run");
              },
            },
          },
        ),
      ).rejects.toThrow("already taken");
      expect(calls.map((c) => c.method)).toEqual([
        "receipt.dispatch",
        "create.timeout",
      ]);
    } finally {
      fakeClient.machines.get = get;
      fakeClient.machines.create = create;
      if (oldKey === undefined) delete process.env.BOXD_API_KEY;
      else process.env.BOXD_API_KEY = oldKey;
    }
  });
});

test("admitted native-snapshot create cannot enter legacy fresh-create fallback", async () => {
  calls.length = 0;
  const create = fakeClient.machines.create;
  const get = fakeClient.machines.get;
  const oldKey = process.env.BOXD_API_KEY;
  process.env.BOXD_API_KEY = "fixture-only";
  fakeClient.machines.get = async () => {
    throw { grpcCode: 5 };
  };
  fakeClient.machines.create = async () => {
    calls.push({ method: "create.snapshot-timeout", args: [] });
    throw new Error("provider timeout");
  };
  try {
    await expect(
      connectBoxd(
        { machineName: "entry-test" },
        {
          createIfMissing: true,
          fromSnapshot: "fixture-snapshot",
          boxdAllocationEvidence: {
            beforeCreate: async () => {
              calls.push({ method: "receipt.dispatch", args: [] });
            },
            afterCreate: async () => {
              throw new Error("must not run");
            },
          },
        },
      ),
    ).rejects.toThrow("Admitted Boxd snapshot create is not supported");
    expect(calls).toEqual([]);
  } finally {
    fakeClient.machines.get = get;
    fakeClient.machines.create = create;
    if (oldKey === undefined) delete process.env.BOXD_API_KEY;
    else process.env.BOXD_API_KEY = oldKey;
  }
});

test("admitted regular create timeout dispatches once without fallback", async () => {
  calls.length = 0;
  clientOptions.length = 0;
  const create = fakeClient.machines.create;
  const get = fakeClient.machines.get;
  const oldKey = process.env.BOXD_API_KEY;
  process.env.BOXD_API_KEY = "fixture-single-dispatch";
  fakeClient.machines.get = async () => {
    throw { grpcCode: 5 };
  };
  fakeClient.machines.create = async () => {
    calls.push({ method: "create.timeout", args: [] });
    throw new Error("provider timeout");
  };
  try {
    await expect(
      connectBoxd(
        { machineName: "entry-test" },
        {
          createIfMissing: true,
          boxdAllocationEvidence: {
            beforeCreate: async () => {
              calls.push({ method: "receipt.dispatch", args: [] });
            },
            afterCreate: async () => {
              throw new Error("must not run");
            },
          },
        },
      ),
    ).rejects.toThrow("provider timeout");
    expect(clientOptions).toEqual([undefined, { maxRetries: 0 }]);
    expect(calls.map((c) => c.method)).toEqual([
      "receipt.dispatch",
      "create.timeout",
    ]);
  } finally {
    fakeClient.machines.get = get;
    fakeClient.machines.create = create;
    if (oldKey === undefined) delete process.env.BOXD_API_KEY;
    else process.env.BOXD_API_KEY = oldKey;
  }
});

test("durable admitted name-only lookup never starts or adopts preexisting VM", async () => {
  calls.length = 0;
  const oldKey = process.env.BOXD_API_KEY;
  process.env.BOXD_API_KEY = "fixture-preexisting-dispatch";
  machineStatus = "stopped";
  try {
    await expect(
      connectBoxd(
        { machineName: "entry-test" },
        {
          createIfMissing: true,
          boxdAllocationEvidence: {
            beforeCreate: async () => {
              calls.push({ method: "receipt.dispatch", args: [] });
            },
            afterCreate: async () => {
              calls.push({ method: "receipt.candidate", args: [] });
            },
          },
        },
      ),
    ).rejects.toThrow("verified recovery");
    expect(calls.map((c) => c.method)).toEqual(["machines.get"]);
  } finally {
    machineStatus = "running";
    if (oldKey === undefined) delete process.env.BOXD_API_KEY;
    else process.env.BOXD_API_KEY = oldKey;
  }
});

test("new actual candidate receipt succeeds; separate persisted-ID reconnect remains legitimate", async () => {
  calls.length = 0;
  clientCalls.length = 0;
  const get = fakeClient.machines.get;
  const oldKey = process.env.BOXD_API_KEY;
  process.env.BOXD_API_KEY = "fixture-new-candidate";
  machineStatus = "running";
  fakeClient.machines.get = async () => {
    throw { grpcCode: 5 };
  };
  try {
    const created = await connectBoxd(
      { machineName: "entry-test" },
      {
        createIfMissing: true,
        boxdAllocationEvidence: {
          beforeCreate: async () => {
            calls.push({ method: "receipt.dispatch", args: [] });
          },
          afterCreate: async (c) => {
            calls.push({ method: "receipt.candidate", args: [c.machineId] });
          },
        },
      },
    );
    expect(created.getState?.()).toMatchObject({
      machineId: "vm_2",
      machineName: "entry-test",
    });
    expect(calls.slice(0, 3).map((c) => c.method)).toEqual([
      "receipt.dispatch",
      "machines.create",
      "receipt.candidate",
    ]);
    expect(calls.slice(3).some((c) => c.method === "machines.exec")).toBe(true);
    expect(clientCalls.filter((call) => call.method === "create")).toEqual([
      { method: "create", maxRetries: 0 },
    ]);
    expect(clientCalls.some((call) => call.method === "get")).toBe(true);
    expect(clientCalls.some((call) => call.method === "exec")).toBe(true);
    expect(
      clientCalls
        .filter((call) => call.method !== "create")
        .every((call) => call.maxRetries === undefined),
    ).toBe(true);
    fakeClient.machines.get = get;
    calls.length = 0;
    machineStatus = "stopped";
    const reconnected = await connectBoxd(
      { machineId: "vm_1", machineName: "entry-test" },
      { lightweight: true },
    );
    expect(reconnected.getState?.()).toMatchObject({ machineId: "vm_1" });
    expect(calls.map((c) => c.method)).toContain("machines.start");
    expect(calls.map((c) => c.method)).not.toContain("machines.create");
  } finally {
    fakeClient.machines.get = get;
    machineStatus = "running";
    if (oldKey === undefined) delete process.env.BOXD_API_KEY;
    else process.env.BOXD_API_KEY = oldKey;
  }
});

describe("configured production hosting VM is never a workspace", () => {
  let priorHost: string | undefined;
  let priorKey: string | undefined;
  beforeEach(() => {
    calls.length = 0;
    priorHost = process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
    priorKey = process.env.BOXD_API_KEY;
    process.env.BOXD_API_KEY = "fixture-host-protection";
    process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = "vm_1";
    machineStatus = "running";
  });
  afterEach(() => {
    if (priorHost === undefined)
      delete process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
    else process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = priorHost;
    if (priorKey === undefined) delete process.env.BOXD_API_KEY;
    else process.env.BOXD_API_KEY = priorKey;
  });

  test("exact hosting ID denied before even a provider lookup", async () => {
    await expect(
      connectBoxd(
        { machineId: "vm_1", machineName: "entry-test" },
        { lightweight: true },
      ),
    ).rejects.toThrow("Hosting machine is protected");
    expect(calls).toEqual([]);
  });

  test.each(["running", "stopped", "hibernated", "suspended"])(
    "legacy alias cannot attach or wake hosting VM in %s",
    async (status) => {
      machineStatus = status;
      for (const options of [
        { lightweight: true },
        { lightweight: true, resume: false },
        { boxdSize: "4x16" as const },
      ]) {
        calls.length = 0;
        await expect(
          connectBoxd({ machineName: "entry-test" }, options),
        ).rejects.toThrow("Hosting machine is protected");
        expect(calls).toEqual([
          { method: "machines.get", args: ["entry-test"] },
        ]);
      }
    },
  );

  test("create response resolving to configured host never publishes candidate receipt or runs setup", async () => {
    const get = fakeClient.machines.get;
    process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = "vm_2";
    fakeClient.machines.get = async () => {
      throw { grpcCode: 5 };
    };
    try {
      await expect(
        connectBoxd(
          { machineName: "entry-test" },
          {
            createIfMissing: true,
            boxdAllocationEvidence: {
              beforeCreate: async () => {
                calls.push({ method: "receipt.dispatch", args: [] });
              },
              afterCreate: async () => {
                calls.push({ method: "receipt.candidate", args: [] });
              },
            },
          },
        ),
      ).rejects.toThrow("Hosting machine is protected");
      expect(calls.map((c) => c.method)).toEqual([
        "receipt.dispatch",
        "machines.create",
      ]);
    } finally {
      fakeClient.machines.get = get;
    }
  });

  for (const fallback of ["get", "list"]) {
    test(
      "legacy create collision " + fallback + " fallback cannot attach to host",
      async () => {
        const { get, create, list } = fakeClient.machines;
        let lookup = 0;
        fakeClient.machines.get = async (name) => {
          calls.push({ method: "machines.get", args: [name] });
          if (++lookup === 1 || fallback === "list") throw { grpcCode: 5 };
          // Existing fixture's provider result represents immutable host ID.
          return {
            id: "vm_1",
            name: "entry-test",
            status: "hibernated",
            resources: {
              vcpu: 1,
              memoryBytes: 1024 ** 3,
              diskBytes: 20 * 1024 ** 3,
            },
          };
        };
        fakeClient.machines.create = async () => {
          calls.push({ method: "machines.create", args: [] });
          throw new Error("already taken");
        };
        fakeClient.machines.list = async () => {
          calls.push({ method: "machines.list", args: [] });
          return [
            { id: "vm_1", name: "entry-test", status: "hibernated" },
          ] as never[];
        };
        try {
          await expect(
            connectBoxd(
              { machineName: "entry-test" },
              { createIfMissing: true },
            ),
          ).rejects.toThrow("Hosting machine is protected");
          expect(calls.map((c) => c.method)).toEqual([
            "machines.get",
            "machines.create",
            "machines.get",
            ...(fallback === "list" ? ["machines.list"] : []),
          ]);
        } finally {
          fakeClient.machines.get = get;
          fakeClient.machines.create = create;
          fakeClient.machines.list = list;
        }
      },
    );
  }

  test("ordinary exact non-host lightweight connection remains unchanged", async () => {
    process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = "other-host";
    const sandbox = await connectBoxd(
      { machineId: "vm_1", machineName: "entry-test" },
      { lightweight: true },
    );
    expect(sandbox.getState?.()).toMatchObject({ machineId: "vm_1" });
    expect(calls).toEqual([{ method: "machines.get", args: ["vm_1"] }]);
  });
});

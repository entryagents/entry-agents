import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  decodeVerifiedDeleteReceipt,
  encodeVerifiedDeleteReceipt,
  proveVerifiedDeleteReceipt,
} from "../../../../packages/sandbox/boxd/delete-receipt";
import {
  BOXD_SIZE_SPECS,
  normalizeBoxdSizeId,
} from "../../../../packages/sandbox/boxd/config";
import { SandboxCapacityQueuedError } from "../sandbox/admission-errors";

/** Dependency-isolated test of the actual admission entry point. The
 * in-memory SQL-expression adapter is deliberately narrow; not a Drizzle
 * serializer or PostgreSQL lock-semantics test. Run this fixture alone. */
type Row = Record<string, unknown>;
type Table = { tableName: string };
type Pred = (row: Row) => boolean;
type Column = { name: string };
function table(name: string): Table {
  return new Proxy(
    { tableName: name },
    {
      get(target, key) {
        return key === "tableName" ? target[key] : { name: String(key) };
      },
    },
  );
}
const projects = table("projects");
const sandboxAdmissions = table("sandboxAdmissions");
const sessions = table("sessions");
const users = table("users");
mock.module("server-only", () => ({}));
mock.module("@entry-agents/sandbox", () => ({
  decodeVerifiedDeleteReceipt,
  BOXD_SIZE_SPECS,
  normalizeBoxdSizeId,
}));
mock.module("drizzle-orm", () => ({
  // Raw SQL is exercised by the native PostgreSQL publication fixtures.
  // This narrow admission adapter must fail if that path is ever used here.
  sql: () => {
    throw new Error("Raw SQL is outside the admission receipt fixture");
  },
  eq:
    (column: Column, arg: unknown): Pred =>
    (r) =>
      r[column.name] === arg,
  gt:
    (column: Column, arg: number): Pred =>
    (r) => {
      const value = r[column.name];
      if (typeof value !== "number")
        throw new Error("Expected numeric predicate");
      return value > arg;
    },
  lte:
    (column: Column, arg: Date): Pred =>
    (r) => {
      const value = r[column.name];
      if (!(value instanceof Date)) throw new Error("Expected date predicate");
      return value <= arg;
    },
  inArray:
    (column: Column, arg: unknown[]): Pred =>
    (r) =>
      arg.includes(r[column.name]),
  and:
    (...predicates: Pred[]): Pred =>
    (r) =>
      predicates.every((p) => p(r)),
}));
mock.module("./schema", () => ({
  users,
  sessions,
  projects,
  sandboxAdmissions,
}));
const rows: Record<string, Row[]> = {};
let transactionOpen = false;
let transactionCount = 0;
let sequence = 0;
const project = (r: Row, fields?: Record<string, Column>) =>
  fields
    ? Object.fromEntries(Object.entries(fields).map(([k, c]) => [k, r[c.name]]))
    : { ...r };
const defer = (get: () => Row[]) => ({
  // Drizzle's production query builder is a lazy thenable.
  // eslint-disable-next-line unicorn/no-thenable
  then: (resolve: (value: Row[]) => unknown) =>
    Promise.resolve(get()).then(resolve),
  returning: async (fields?: Record<string, Column>) =>
    get().map((r) => project(r, fields)),
});
const adapter = {
  select: (fields?: Record<string, Column>) => ({
    from: (t: Table) => ({
      where: (p: Pred) => {
        const get = () =>
          rows[t.tableName]!.filter(p).map((r) => project(r, fields));
        return { ...defer(get), for: async () => get() };
      },
    }),
  }),
  insert: (t: Table) => ({
    values: async (r: Row) =>
      rows[t.tableName]!.push({
        ...r,
        sequence: ++sequence,
        updatedAt: new Date(),
      }),
  }),
  delete: (t: Table) => ({
    where: (p: Pred) =>
      defer(() => {
        const removed = rows[t.tableName]!.filter(p);
        rows[t.tableName] = rows[t.tableName]!.filter((r) => !p(r));
        return removed;
      }),
  }),
  update: (t: Table) => ({
    set: (patch: Row) => ({
      where: (p: Pred) =>
        defer(() =>
          rows[t.tableName]!.filter(p).map((r) => Object.assign(r, patch)),
        ),
    }),
  }),
};
mock.module("./client", () => ({
  db: {
    transaction: async (work: (tx: typeof adapter) => Promise<unknown>) => {
      expect(transactionOpen).toBe(false);
      transactionOpen = true;
      transactionCount++;
      try {
        return await work(adapter);
      } finally {
        transactionOpen = false;
      }
    },
  },
}));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const endpoint = "https://fixture.boxd.invalid";
const now = Date.now();
const machine = "deleted-machine";
const receipt = encodeVerifiedDeleteReceipt(
  {
    endpoint: sha(endpoint),
    account: sha("account"),
    zone: sha("zone"),
    org: sha("org"),
    machine: sha(machine),
    owner: sha("owner"),
    name: sha(machine),
  },
  { snapshotUrl: "r2:archive", bytes: 42 },
  now - 26 * 60_000,
);
let positive = false;
let archiveVerified = false;
let mutateAfterProof = false;
let settleCalls = 0;
const usage = {
  machineId: machine,
  ownerId: "owner",
  name: machine,
  status: "deleted",
  complete: true,
  period: { start: new Date(now - 86400000), end: new Date(now) },
};
const mockProvider = {
  account: {
    get: async () => ({ userId: "account" }),
    config: async () => ({ zone: "zone" }),
  },
  orgs: {
    list: async () => [{ id: "org", isAdmin: true }],
    usage: async () => ({
      orgId: "org",
      period: usage.period,
      machines: positive ? [usage] : [],
    }),
  },
  machines: {
    usage: async () => ({ ...usage, complete: positive }),
    get: async () => {
      throw { grpcCode: 5 };
    },
  },
} as unknown as Parameters<typeof proveVerifiedDeleteReceipt>[0];
mock.module("@/lib/sandbox/verified-boxd-cleanup", () => ({
  cleanupBoxdWorkspace: async (
    id: string,
    opts: {
      expectedMachineId: string;
      settleOnly: {
        userId: string;
        marker: string;
        machineName: string;
        group: readonly { id: string; lifecycleVersion: number }[];
      };
    },
  ) => {
    settleCalls++;
    expect(transactionOpen).toBe(false);
    expect(opts).toEqual({
      expectedMachineId: machine,
      settleOnly: {
        userId: "a",
        marker: receipt,
        machineName: machine,
        group: [{ id: "old", lifecycleVersion: 0 }],
      },
    });
    expect(id).toBe("old");
    if (
      !(await proveVerifiedDeleteReceipt(
        mockProvider,
        endpoint,
        opts.settleOnly.marker,
        machine,
        now,
      )) ||
      !archiveVerified
    )
      return false;
    // Model the committed result of verified cleanup; actual cleanup DB
    // fencing is not exercised by this dependency-isolated fixture.
    const old = rows.sessions!.find((r) => r.id === "old")!;
    Object.assign(old, {
      sandboxState: { type: "boxd" },
      lifecycleRunId: null,
      lifecycleState: "hibernated",
    });
    if (mutateAfterProof)
      rows.sessions!.push({
        id: "competitor",
        userId: "a",
        status: "running",
        lifecycleVersion: 0,
        sandboxState: {
          type: "boxd",
          machineId: "competitor",
          allocatedVcpus: 1,
        },
      });
    return true;
  },
}));
const { requestSandboxAdmission } = await import("./sandbox-admissions");
const fresh = () => ({
  id: "new",
  userId: "a",
  status: "active",
  lifecycleVersion: 0,
  sandboxState: null,
});
function reset() {
  rows.users = [{ id: "a", plan: "free", isAdmin: false }];
  rows.sessions = [
    fresh(),
    {
      id: "old",
      userId: "a",
      status: "archived",
      lifecycleVersion: 0,
      lifecycleState: "hibernating",
      lifecycleRunId: receipt,
      snapshotUrl: "r2:archive",
      snapshotSizeBytes: 42,
      sandboxState: {
        type: "boxd",
        machineId: machine,
        machineName: machine,
        allocatedVcpus: 1,
      },
    },
  ];
  rows.projects = [];
  rows.sandboxAdmissions = [];
  sequence = 0;
  transactionCount = 0;
  settleCalls = 0;
  positive = false;
  archiveVerified = false;
  mutateAfterProof = false;
}
function request(
  extra: Partial<Parameters<typeof requestSandboxAdmission>[0]> = {},
) {
  return requestSandboxAdmission({
    userId: "a",
    sessionId: "new",
    requestedVcpus: 1,
    machineName: "new-machine",
    expectedLifecycleVersion: 0,
    expectedRuntimeHandle: null,
    ...extra,
  });
}
test("actual admission reads committed occupancy, no provider IO inline", async () => {
  const prior = process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
  process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = "fixture-host";
  try {
    reset();
    await expect(request({ queueOnCapacity: false })).rejects.toThrow(
      "unconfirmed previous workspace",
    );
    expect(settleCalls).toBe(0);
    expect(rows.sandboxAdmissions).toEqual([]);
    positive = true;
    archiveVerified = true;
    // Existing background settlement has committed before the explicit retry.
    Object.assign(rows.sessions![1]!, {
      sandboxState: { type: "boxd" },
      lifecycleRunId: null,
      lifecycleState: "hibernated",
    });
    const reservation = await request({ queueOnCapacity: false });
    expect(reservation.sessionId).toBe("new");
    expect(rows.sessions![1]!.snapshotUrl).toBe("r2:archive");
    expect(rows.sessions![1]!.sandboxState).toEqual({ type: "boxd" });
    expect(rows.sandboxAdmissions![0]!.status).toBe("reserved");
    expect(settleCalls).toBe(0);
    expect(transactionCount).toBe(2);

    reset();
    Object.assign(rows.sessions![1]!, {
      sandboxState: { type: "boxd" },
      lifecycleRunId: null,
      lifecycleState: "hibernated",
    });
    rows.sessions!.push({
      id: "competitor",
      userId: "a",
      status: "running",
      lifecycleVersion: 0,
      sandboxState: {
        type: "boxd",
        machineId: "competitor",
        allocatedVcpus: 1,
      },
    });
    await expect(request({ queueOnCapacity: false })).rejects.toThrow(
      "unconfirmed previous workspace",
    );
    expect(transactionCount).toBe(1);
    expect(rows.sandboxAdmissions).toEqual([]);

    reset();
    let queued: SandboxCapacityQueuedError | undefined;
    try {
      await request();
    } catch (e) {
      if (e instanceof SandboxCapacityQueuedError) queued = e;
      else throw e;
    }
    expect(queued).toBeDefined();
    expect(settleCalls).toBe(0);
    positive = true;
    archiveVerified = true;
    await expect(
      request({ expectedQueueId: queued!.queueId }),
    ).rejects.toBeInstanceOf(SandboxCapacityQueuedError);
    expect(settleCalls).toBe(0); // background poll does not probe
    expect(rows.sandboxAdmissions![0]!.id).toBe(queued!.queueId);

    reset();
    rows.sessions![1]!.lifecycleRunId = null;
    await expect(request({ queueOnCapacity: false })).rejects.toThrow(
      "unconfirmed previous workspace",
    );
    expect(settleCalls).toBe(0);
    expect(rows.sessions![1]!.sandboxState).not.toBeNull();
  } finally {
    if (prior === undefined) delete process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
    else process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = prior;
  }
});

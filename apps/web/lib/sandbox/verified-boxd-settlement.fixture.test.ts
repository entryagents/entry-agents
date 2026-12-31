import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  decodeVerifiedDeleteReceipt,
  encodeVerifiedDeleteReceipt,
  matchesVerifiedDeleteArchive,
  proveVerifiedDeleteReceipt,
} from "../../../../packages/sandbox/boxd/delete-receipt";

type Row = Record<string, unknown>;
type Col = { key: string };
type Pred = (row: Row) => boolean;
function table(name: string): Row {
  return new Proxy({ name } as Row, {
    get: (target, key) => (key === "name" ? target[key] : { key: String(key) }),
  });
}
const sessions = table("sessions");
const users = table("users");
const chats = table("chats");
const sandboxAdmissions = table("sandboxAdmissions");
mock.module("server-only", () => ({}));
mock.module("@/lib/db/schema", () => ({
  sessions,
  users,
  chats,
  sandboxAdmissions,
}));
// Predicate interpreter is intentionally restricted to the actual query shape.
// Unexpected columns or SQL expressions fail the test rather than silently
// simulating success. It does not establish real PostgreSQL locking semantics.
mock.module("drizzle-orm", () => ({
  eq:
    (c: Col, v: unknown): Pred =>
    (r) =>
      r[c.key] === v,
  ne:
    (c: Col, v: unknown): Pred =>
    (r) =>
      r[c.key] !== v,
  inArray:
    (c: Col, v: unknown[]): Pred =>
    (r) =>
      v.includes(r[c.key]),
  and:
    (...p: Pred[]): Pred =>
    (r) =>
      p.every((f) => f(r)),
  or:
    (...p: Pred[]): Pred =>
    (r) =>
      p.some((f) => f(r)),
  sql: (parts: TemplateStringsArray, c?: Col, v?: unknown) => {
    if (parts.join("") === "true") return { key: "conflict" };
    if (c?.key !== "sandboxState") throw new Error("unknown SQL");
    const match =
      /^->>'(type|machineId|machineName|sandboxId)' (=|IS DISTINCT FROM) (?:'boxd')?$/.exec(
        parts[1] ?? "",
      );
    if (!match) throw new Error("unknown SQL predicate");
    const rhs = match[1] === "type" ? "boxd" : v;
    return (r: Row) => {
      const state = r.sandboxState as Row | undefined;
      return match[2] === "="
        ? state?.[match[1]!] === rhs
        : state?.[match[1]!] !== rhs;
    };
  },
}));
let data: Record<string, Row[]> = {};
let locks: string[] = [];
let updates = 0;
let proofCalls = 0;
let archiveCalls = 0;
let providerPositive = false;
let providerAbsent = true;
let archivePositive = false;
let onReadback: (() => void) | undefined;
let destructive = 0;
let settlementSuppressedId: string | undefined;
const sha = (x: string) => createHash("sha256").update(x).digest("hex");
const endpoint = "https://fixture.boxd.invalid";
const machine = "fixture-vm";
const now = Date.now();
const archive = {
  snapshotUrl:
    "r2:workspaces/user/sessions/one/verified/fixture-vm/current.tar.gz#sha256=" +
    sha("archive"),
  bytes: 42,
};
const createdAt = new Date(now - 26 * 60_000);
const marker = encodeVerifiedDeleteReceipt(
  {
    endpoint: sha(endpoint),
    account: sha("account"),
    zone: sha("zone"),
    org: sha("org"),
    machine: sha(machine),
    owner: sha("provider-owner"),
    name: sha(machine),
  },
  archive,
  createdAt.getTime(),
);
const usage = {
  machineId: machine,
  ownerId: "provider-owner",
  name: machine,
  status: "deleted",
  complete: true,
  period: { start: new Date(now - 86400000), end: new Date(now) },
};
const client = {
  account: {
    get: async () => ({ userId: "account" }),
    config: async () => ({ zone: "zone" }),
  },
  orgs: {
    list: async () => [{ id: "org", isAdmin: true }],
    usage: async () => ({
      orgId: "org",
      period: usage.period,
      machines: providerPositive ? [usage] : [],
    }),
  },
  machines: {
    usage: async () => ({ ...usage, complete: providerPositive }),
    get: async () => {
      if (providerAbsent) throw { grpcCode: 5 };
      return { id: machine };
    },
  },
} as unknown as Parameters<typeof proveVerifiedDeleteReceipt>[0];
mock.module("@entry-agents/sandbox", () => ({
  encodeVerifiedDeleteReceipt,
  decodeVerifiedDeleteReceipt,
  matchesVerifiedDeleteArchive,
  confirmVerifiedExistingBoxdDeletion: async (receipt: string, id: string) => {
    proofCalls++;
    return proveVerifiedDeleteReceipt(client, endpoint, receipt, id, now);
  },
  connectSandbox: async () => {
    destructive++;
    throw new Error("forbidden");
  },
  inspectExistingBoxdMachine: async () => {
    destructive++;
    throw new Error("forbidden");
  },
  prepareVerifiedExistingBoxdDeletion: async () => {
    destructive++;
    throw new Error("forbidden");
  },
}));
mock.module("./r2-sandbox-io", () => ({
  saveVerifiedSandboxWorkspaceToR2: async () => {
    destructive++;
    throw new Error("forbidden");
  },
  verifyPreviousMachineArchive: async (input: Row) => {
    archiveCalls++;
    expect(input).toEqual({
      snapshotUrl: archive.snapshotUrl,
      bytes: 42,
      userId: "user",
      machineId: machine,
    });
    onReadback?.();
    return archivePositive;
  },
}));
mock.module("./utils", () => ({
  clearSandboxResumeState: () => ({ type: "boxd" }),
}));
mock.module("@/lib/db/sessions", () => ({
  getSessionById: async (id: string, options: unknown) => {
    expect(options).toEqual({ omitCachedDiff: true });
    return structuredClone(data.sessions!.find((r) => r.id === id));
  },
}));
const project = (row: Row, fields: Record<string, Col>) =>
  Object.fromEntries(
    Object.entries(fields).map(([k, c]) => [
      k,
      k === "conflict" ? true : structuredClone(row[c.key]),
    ]),
  );
const adapter = {
  select: (fields: Record<string, Col>) => ({
    from: (t: Row) => ({
      where: (p: Pred) => {
        if (!fields || "cachedDiff" in fields || "messages" in fields)
          throw new Error("unbounded projection");
        if (t === chats)
          expect(Object.keys(fields).sort()).toEqual([
            "activeStreamId",
            "status",
          ]);
        const get = () =>
          data[String(t.name)]!.filter(p).map((r) => project(r, fields));
        const lock = async () => {
          locks.push(String(t.name));
          return get();
        };
        return {
          // Drizzle's production query builder is a lazy thenable.
          // eslint-disable-next-line unicorn/no-thenable
          then: (resolve: (r: Row[]) => unknown) =>
            Promise.resolve(get()).then(resolve),
          orderBy: () => ({ for: lock }),
          for: lock,
          limit: async (n: number) => get().slice(0, n),
        };
      },
    }),
  }),
  update: (t: Row) => ({
    set: (patch: Row) => ({
      where: (p: Pred) => ({
        returning: async (fields: Record<string, Col>) => {
          expect(Object.keys(fields)).toEqual(["id"]);
          const updated = data[String(t.name)]!.filter(p);
          for (const row of updated) {
            updates++;
            Object.assign(row, patch);
          }
          return updated
            .filter((row) => row.id !== settlementSuppressedId)
            .map((row) => project(row, fields));
        },
      }),
    }),
  }),
};
mock.module("@/lib/db/client", () => ({
  db: {
    ...adapter,
    transaction: async (work: (tx: typeof adapter) => Promise<unknown>) => {
      const before = structuredClone(data);
      try {
        return await work(adapter);
      } catch (error) {
        data = before;
        throw error;
      }
    },
  },
}));
const { cleanupBoxdWorkspace } = await import("./verified-boxd-cleanup");
function reset() {
  data = {
    users: [{ id: "user" }],
    chats: [],
    sandboxAdmissions: [],
    sessions: [
      {
        id: "one",
        userId: "user",
        status: "archived",
        projectId: null,
        sandboxState: {
          type: "boxd",
          machineId: machine,
          machineName: machine,
        },
        lifecycleVersion: 3,
        lifecycleState: "hibernating",
        lifecycleRunId: marker,
        lastActivityAt: new Date(createdAt.getTime() - 1000),
        snapshotUrl: archive.snapshotUrl,
        snapshotSizeBytes: 42,
        snapshotCreatedAt: createdAt,
        activeSandboxCommand: null,
        sandboxProvisioningRunId: null,
        cachedDiff: "not selected",
      },
    ],
  };
  locks = [];
  updates = 0;
  proofCalls = 0;
  archiveCalls = 0;
  destructive = 0;
  providerPositive = false;
  archivePositive = false;
  providerAbsent = true;
  onReadback = undefined;
  settlementSuppressedId = undefined;
}
const settle = (group = [{ id: "one", lifecycleVersion: 3 }]) =>
  cleanupBoxdWorkspace("one", {
    expectedMachineId: machine,
    settleOnly: {
      userId: "user",
      marker,
      machineName: machine,
      group,
    },
  });
test("actual fenced cleanup, exact positive provider proof only; no destructive or unbounded data path", async () => {
  const previous = {
    host: process.env.ENTRY_HOSTING_BOXD_MACHINE_ID,
    enabled: process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE,
  };
  process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = "hosting";
  delete process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE;
  try {
    reset();
    await expect(cleanupBoxdWorkspace("one")).rejects.toThrow(
      "Verified VM deletion is disabled",
    );
    expect(proofCalls).toBe(0);
    expect(await settle()).toBe(false);
    expect(proofCalls).toBe(1);
    expect(archiveCalls).toBe(0);
    expect(updates).toBe(0);
    providerPositive = true;
    expect(await settle()).toBe(false);
    expect(archiveCalls).toBe(1);
    expect(updates).toBe(0);
    providerAbsent = false;
    archivePositive = true;
    expect(await settle()).toBe(false);
    expect(archiveCalls).toBe(1);
    expect(updates).toBe(0);
    providerAbsent = true;
    expect(await settle()).toBe(true);
    expect(updates).toBe(1);
    expect(data.sessions![0]!.sandboxState).toEqual({ type: "boxd" });
    expect(data.sessions![0]!.snapshotUrl).toBe(archive.snapshotUrl);
    expect(data.sessions![0]!.lifecycleRunId).toBeNull();
    expect(locks.slice(-4)).toEqual(["users", "sessions", "users", "sessions"]);
    expect(destructive).toBe(0);

    reset();
    data.sessions!.push({
      ...structuredClone(data.sessions![0]!),
      id: "two",
      lifecycleVersion: 7,
    });
    providerPositive = true;
    archivePositive = true;
    settlementSuppressedId = "two";
    const beforePartialSettlement = structuredClone(data.sessions);
    await expect(
      settle([
        { id: "one", lifecycleVersion: 3 },
        { id: "two", lifecycleVersion: 7 },
      ]),
    ).rejects.toThrow("Workspace cleanup write membership changed");
    expect(updates).toBe(2);
    expect(data.sessions).toEqual(beforePartialSettlement);
    expect(destructive).toBe(0);

    reset();
    data.sessions![0]!.lifecycleVersion = 4;
    expect(await settle()).toBe(false);
    expect(proofCalls).toBe(0);
    reset();
    data.sessions!.push({
      id: "foreign",
      userId: "other",
      sandboxState: { type: "boxd", sandboxId: machine, machineName: machine },
    });
    expect(await settle()).toBe(false);
    expect(proofCalls).toBe(0);
    reset();
    data.sandboxAdmissions!.push({ id: "reservation", sessionId: "one" });
    expect(await settle()).toBe(false);
    expect(proofCalls).toBe(0);
    reset();
    data.chats!.push({
      sessionId: "one",
      status: "running",
      activeStreamId: "stream",
    });
    expect(await settle()).toBe(false);
    expect(proofCalls).toBe(0);
    reset();
    providerPositive = true;
    archivePositive = true;
    onReadback = () => {
      data.sessions![0]!.lifecycleVersion = 4;
    };
    await expect(settle()).rejects.toThrow("claim changed");
    expect(updates).toBe(0);
    expect(data.sessions![0]!.lifecycleRunId).toBe(marker);
    reset();
    providerPositive = true;
    archivePositive = true;
    onReadback = () => {
      data.sandboxAdmissions!.push({ id: "late", sessionId: "one" });
    };
    await expect(settle()).rejects.toThrow("alias or admission changed");
    expect(updates).toBe(0);
    reset();
    process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = machine;
    await expect(settle()).rejects.toThrow("Verified VM deletion is disabled");
    expect(proofCalls).toBe(0);
    expect(destructive).toBe(0);
  } finally {
    if (previous.host === undefined)
      delete process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
    else process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = previous.host;
    if (previous.enabled === undefined)
      delete process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE;
    else process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE = previous.enabled;
  }
});

import { beforeEach, afterEach, expect, mock, test } from "bun:test";
import { proveLegacyDeletedBoxdReference } from "../../../../packages/sandbox/boxd/delete-receipt";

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
mock.module("@/lib/db/schema", () => ({
  sessions,
  users,
  chats,
  sandboxAdmissions,
}));
mock.module("drizzle-orm", () => ({
  eq:
    (c: Col, v: unknown): Pred =>
    (r) =>
      r[c.key] === v,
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
    if (c?.key === "updatedAt" && parts[1] === " + interval '1 millisecond'")
      return new Date(Date.now());
    if (c?.key === "userId" && parts[1] === " <> ")
      return (r: Row) => r.userId !== v;
    if (c?.key === "activeStreamId" && parts[1] === " IS NOT NULL")
      return (r: Row) => r.activeStreamId != null;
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
let writes = 0;
let proofCalls = 0;
let deletes = 0;
let proofPositive = true;
let machinePresent = false;
let rejectUpdateAt = 0;
let afterProof: (() => void) | undefined;
const now = Date.now();
const machine = "legacy-vm-id",
  name = "entry-fixture-name";
const archivedAt = new Date(now - 2 * 86400_000);
const snapshot = "r2:fixture/immutable-archive";
const client = {
  account: {
    get: async () => ({ userId: "account" }),
    config: async () => ({ zone: "fixture-zone" }),
  },
  orgs: {
    list: async () => [{ id: "org", isAdmin: true }],
    usage: async () => ({
      orgId: "org",
      period: { start: archivedAt, end: new Date() },
      machines: [usage()],
    }),
  },
  machines: {
    usage: async () => usage(),
    get: async () => {
      if (machinePresent) return { id: machine };
      throw { grpcCode: 5 };
    },
    delete: async () => {
      deletes++;
      throw new Error("forbidden DELETE");
    },
  },
} as unknown as Parameters<typeof proveLegacyDeletedBoxdReference>[0];
function usage() {
  return {
    machineId: machine,
    name,
    ownerId: "provider-owner",
    status: proofPositive ? "deleted" : "hibernated",
    complete: true,
    period: { start: archivedAt, end: new Date() },
  };
}
mock.module("@entry-agents/sandbox", () => ({
  confirmLegacyDeletedBoxdReference: async (
    exact: Parameters<typeof proveLegacyDeletedBoxdReference>[4],
  ) => {
    proofCalls++;
    const result = await proveLegacyDeletedBoxdReference(
      client,
      "https://fixture.invalid",
      "org",
      "host",
      exact,
    );
    afterProof?.();
    return result;
  },
}));
mock.module("./utils", () => ({
  clearSandboxResumeState: (state: Row) => ({
    type: "boxd",
    ...(state.source ? { source: state.source } : {}),
  }),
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
        const get = () =>
          data[String(t.name)]!.filter(p).map((r) => project(r, fields));
        const lock = async () => {
          locks.push(String(t.name));
          return get();
        };
        return {
          for: lock,
          orderBy: () => ({
            for: lock,
            limit: (n: number) => ({
              for: async () => {
                locks.push(String(t.name));
                return get().slice(0, n);
              },
            }),
          }),
          limit: async (n: number) => get().slice(0, n),
        };
      },
    }),
  }),
  update: (t: Row) => ({
    set: (patch: Row) => ({
      where: (p: Pred) => ({
        returning: async () => {
          writes++;
          if (rejectUpdateAt === writes) return [];
          const hits = data[String(t.name)]!.filter(p);
          for (const row of hits) Object.assign(row, patch);
          return hits.map((row) => ({ id: row.id }));
        },
      }),
    }),
  }),
};
mock.module("@/lib/db/client", () => ({
  db: {
    transaction: async (work: (tx: typeof adapter) => Promise<unknown>) => {
      const rollback = structuredClone(data);
      try {
        return await work(adapter);
      } catch (e) {
        data = rollback;
        throw e;
      }
    },
  },
}));
const { settleLegacyDeletedReference } =
  await import("./legacy-deleted-reference");
const savedHost = process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
const scheduled = {
  kind: "legacy-deleted-reference" as const,
  sessionId: "one",
  userId: "owner",
  machineId: machine,
  machineName: name,
  lifecycleVersion: 3,
};
function row(id: string, overrides: Row = {}) {
  return {
    id,
    userId: "owner",
    status: "archived",
    projectId: null,
    sandboxState: {
      type: "boxd",
      machineId: machine,
      machineName: name,
      source: { repo: "fixture" },
    },
    lifecycleState: "active",
    lifecycleVersion: 3,
    lifecycleRunId: null,
    activeSandboxCommand: null,
    sandboxProvisioningRunId: null,
    lastActivityAt: archivedAt,
    updatedAt: archivedAt,
    createdAt: archivedAt,
    snapshotUrl: snapshot,
    snapshotCreatedAt: archivedAt,
    snapshotSizeBytes: 42,
    ...overrides,
  };
}
beforeEach(() => {
  process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = "host";
  data = {
    users: [{ id: "owner" }],
    sessions: [
      row("one"),
      row("two", {
        status: "completed",
        snapshotUrl: null,
        snapshotCreatedAt: null,
        snapshotSizeBytes: null,
      }),
    ],
    chats: [],
    sandboxAdmissions: [],
  };
  writes = 0;
  proofCalls = 0;
  deletes = 0;
  locks = [];
  proofPositive = true;
  machinePresent = false;
  rejectUpdateAt = 0;
  afterProof = undefined;
});
afterEach(() => {
  if (savedHost === undefined) delete process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
  else process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = savedHost;
});
test("positive exact deletion clears both old handles, preserves existing and absent archives, owner locks twice", async () => {
  expect(await settleLegacyDeletedReference(scheduled)).toBe(true);
  expect(locks).toEqual(["users", "sessions", "users", "sessions"]);
  expect(proofCalls).toBe(1);
  expect(writes).toBe(2);
  expect(deletes).toBe(0);
  expect(data.sessions![0]).toMatchObject({
    sandboxState: { type: "boxd", source: { repo: "fixture" } },
    lifecycleVersion: 4,
    lifecycleState: "archived",
    snapshotUrl: snapshot,
    snapshotSizeBytes: 42,
  });
  expect(data.sessions![1]).toMatchObject({
    sandboxState: { type: "boxd", source: { repo: "fixture" } },
    lifecycleVersion: 4,
    lifecycleState: "hibernated",
    snapshotUrl: null,
    snapshotSizeBytes: null,
  });
});
test.each([
  "negative-proof",
  "live-machine",
  "changed-generation",
  "changed-archive",
  "new-active-chat",
  "new-admission",
  "added-alias",
  "recent",
  "claim",
  "other-owner",
  "name-alias",
  "host",
] as const)(
  "refuses %s without clearing the retained reference",
  async (mode) => {
    switch (mode) {
      case "negative-proof":
        proofPositive = false;
        break;
      case "live-machine":
        machinePresent = true;
        break;
      case "changed-generation":
        afterProof = () => {
          data.sessions![0]!.lifecycleVersion = 4;
        };
        break;
      case "changed-archive":
        afterProof = () => {
          data.sessions![0]!.snapshotUrl = "r2:another";
        };
        break;
      case "new-active-chat":
        afterProof = () => {
          data.chats!.push({
            id: "chat",
            sessionId: "one",
            status: "running",
            activeStreamId: "run",
          });
        };
        break;
      case "new-admission":
        afterProof = () => {
          data.sandboxAdmissions!.push({ id: "admission", sessionId: "two" });
        };
        break;
      case "added-alias":
        afterProof = () => {
          data.sessions!.push(row("three"));
        };
        break;
      case "recent":
        data.sessions![1]!.updatedAt = new Date();
        break;
      case "claim":
        data.sessions![0]!.lifecycleRunId = "run";
        break;
      case "other-owner":
        data.sessions!.push(row("foreign", { userId: "foreign-owner" }));
        break;
      case "name-alias":
        data.sessions!.push(
          row("name-only", {
            sandboxState: { type: "boxd", machineName: name },
          }),
        );
        break;
      case "host":
        process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = machine;
        break;
    }
    expect(await settleLegacyDeletedReference(scheduled)).toBe(false);
    expect(writes).toBe(0);
    expect(deletes).toBe(0);
    expect(data.sessions![0]!.sandboxState).toMatchObject({
      machineId: machine,
    });
  },
);
test("same machine with conflicting alias names refuses either representative", async () => {
  const renamed = "fixture-renamed-machine";
  data.sessions![1]!.sandboxState = {
    type: "boxd",
    machineId: machine,
    machineName: renamed,
  };
  expect(await settleLegacyDeletedReference(scheduled)).toBe(false);
  expect(
    await settleLegacyDeletedReference({
      ...scheduled,
      sessionId: "two",
      machineName: renamed,
    }),
  ).toBe(false);
  expect(writes).toBe(0);
  expect(deletes).toBe(0);
});
test("partial guarded update rolls back all rows", async () => {
  rejectUpdateAt = 2;
  await expect(settleLegacyDeletedReference(scheduled)).rejects.toThrow(
    "changed during reconciliation",
  );
  expect(data.sessions!.map((r) => r.lifecycleVersion)).toEqual([3, 3]);
  expect(
    data.sessions!.every((r) => (r.sandboxState as Row).machineId === machine),
  ).toBe(true);
  expect(deletes).toBe(0);
});

function retainedRunningHibernated() {
  data.sessions = [
    row("one", {
      status: "running",
      lifecycleState: "hibernated",
      snapshotSizeBytes: null,
    }),
  ];
  data.chats = [
    {
      id: "terminal",
      sessionId: "one",
      status: "completed",
      activeStreamId: null,
      lastSettledStreamId: "settled-run",
      runStatusUpdatedAt: archivedAt,
      assistantCheckpointRevision: 2,
    },
  ];
}

test("stale running aggregate with one exact hibernated reference and terminal chat may settle only positively deleted provider identity", async () => {
  retainedRunningHibernated();
  expect(await settleLegacyDeletedReference(scheduled)).toBe(true);
  expect(locks).toEqual([
    "users",
    "sessions",
    "chats",
    "users",
    "sessions",
    "chats",
  ]);
  expect(proofCalls).toBe(1);
  expect(writes).toBe(1);
  expect(deletes).toBe(0);
  expect(data.sessions![0]).toMatchObject({
    status: "running",
    lifecycleState: "hibernated",
    lifecycleVersion: 4,
    sandboxState: { type: "boxd", source: { repo: "fixture" } },
    snapshotUrl: snapshot,
    snapshotSizeBytes: null,
    snapshotCreatedAt: archivedAt,
  });
});

test.each([
  "active-lifecycle",
  "active-stream",
  "unknown-status",
  "idle-only",
  "no-chat",
  "too-many-chats",
  "claim",
  "missing-name",
  "alias",
  "negative-proof",
  "live-provider",
  "changed-terminal-receipt",
  "new-active-chat",
] as const)("retained running exception refuses %s", async (mode) => {
  retainedRunningHibernated();
  const session = data.sessions![0]!;
  const chat = data.chats![0]!;
  switch (mode) {
    case "active-lifecycle":
      session.lifecycleState = "active";
      break;
    case "active-stream":
      chat.activeStreamId = "active-run";
      break;
    case "unknown-status":
      chat.status = "unknown";
      break;
    case "idle-only":
      chat.status = "idle";
      break;
    case "no-chat":
      data.chats = [];
      break;
    case "too-many-chats":
      data.chats = Array.from({ length: 257 }, (_, i) => ({
        ...chat,
        id: `chat-${i}`,
      }));
      break;
    case "claim":
      session.sandboxProvisioningRunId = "claim";
      break;
    case "missing-name":
      delete (session.sandboxState as Row).machineName;
      break;
    case "alias":
      data.sessions!.push(row("alias", { status: "completed" }));
      break;
    case "negative-proof":
      proofPositive = false;
      break;
    case "live-provider":
      machinePresent = true;
      break;
    case "changed-terminal-receipt":
      afterProof = () => {
        chat.lastSettledStreamId = "new-run";
      };
      break;
    case "new-active-chat":
      afterProof = () => {
        data.chats!.push({
          id: "new",
          sessionId: "one",
          status: "running",
          activeStreamId: "new-run",
        });
      };
      break;
  }
  expect(await settleLegacyDeletedReference(scheduled)).toBe(false);
  expect(writes).toBe(0);
  expect(deletes).toBe(0);
  expect(data.sessions![0]!.sandboxState).toMatchObject({ machineId: machine });
});

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { getTableName, type SQL } from "drizzle-orm";
import { type PgTable, PgDialect } from "drizzle-orm/pg-core";
import {
  SandboxAdmissionCancelledError,
  SandboxAdmissionRecoveryRequiredError,
  SandboxCapacityQueuedError,
} from "../sandbox/admission-errors";

type Row = Record<string, unknown>;
const rows: Record<string, Row[]> = {};
const dialect = new PgDialect();
let sequence = 0;
let transactionTail: Promise<unknown> = Promise.resolve();
let lockLog: string[] = [];

// In-memory adapter for the actual production storage implementation. Only
// supports its SQL shape and fails closed on unexpected queries. This verifies
// SQL predicates, transaction placement and state transitions, not PostgreSQL
// concurrent locking semantics (requires a separate real DB run).
function matching(row: Row, clause: SQL) {
  const { sql, params } = dialect.sqlToQuery(clause);
  if (sql.includes(`->>'machineName'`) && sql.includes(`<>`)) {
    const state = row.sandboxState as Row | null;
    return (
      row.userId !== params[0] &&
      state?.type === "boxd" &&
      (state.machineId === params[1] ||
        state.sandboxId === params[2] ||
        state.machineName === params[3])
    );
  }
  const terms = sql.replaceAll(/[()]/g, "").split(" and ");
  return terms.every((term) => {
    const match = /^"\w+"\."(\w+)" (=|<=|>|in) (.+)$/.exec(term);
    if (!match) throw new Error(`Unsupported test SQL: ${term}`);
    const field = match[1].replaceAll(/_([a-z])/g, (_, c: string) =>
      c.toUpperCase(),
    );
    const actual = row[field];
    const bound = [...match[3].matchAll(/\$(\d+)/g)].map(
      (part) => params[Number(part[1]) - 1],
    );
    if (match[2] === "in") return bound.includes(actual);
    const [expected] = bound;
    if (
      match[2] === ">" &&
      typeof actual === "number" &&
      typeof expected === "number"
    ) {
      return actual > expected;
    }
    if (match[2] === "=") return actual === expected;
    if (actual instanceof Date) {
      return actual.getTime() <= new Date(String(expected)).getTime();
    }
    throw new Error(`Unexpected inequality: ${term}`);
  });
}
function tableRows(table: PgTable) {
  const result = rows[getTableName(table)];
  if (!result) throw new Error(`Unexpected table ${getTableName(table)}`);
  return result;
}
type Columns = Record<string, { name: string }>;
function projection(row: Row, columns?: Columns) {
  if (!columns) return { ...row };
  if (Object.keys(columns).join(",") === "conflict") return { conflict: true };
  return Object.fromEntries(
    Object.entries(columns).map(([key, column]) => [
      key,
      row[
        column.name.replaceAll(/_([a-z])/g, (_, c: string) => c.toUpperCase())
      ],
    ]),
  );
}
function deferred(result: () => Row[]) {
  return {
    // Drizzle query builders are lazy thenables that also expose returning().
    // eslint-disable-next-line unicorn/no-thenable
    then: (resolve: (value: Row[]) => unknown) =>
      Promise.resolve(result()).then(resolve),
    returning: async (columns?: Columns) =>
      result().map((row) => projection(row, columns)),
  };
}
const adapter = {
  select: (columns?: Columns) => ({
    from: (table: PgTable) => ({
      where: (where: SQL) => {
        const result = () =>
          tableRows(table)
            .filter((row) => matching(row, where))
            .map((row) => projection(row, columns));
        return {
          ...deferred(result),
          limit: (n: number) => Promise.resolve(result().slice(0, n)),
          orderBy: () => ({
            for: (type: string) => {
              expect(type).toBe("update");
              lockLog.push(getTableName(table));
              return Promise.resolve(result());
            },
          }),
          for: (type: string) => {
            expect(type).toBe("update");
            lockLog.push(getTableName(table));
            return Promise.resolve(result());
          },
        };
      },
    }),
  }),
  insert: (table: PgTable) => ({
    values: async (row: Row) => {
      const target = tableRows(table);
      if (target.some((other) => other.sessionId === row.sessionId)) {
        throw new Error("Unique session admission violated");
      }
      target.push({
        createdAt: new Date(),
        updatedAt: new Date(),
        ...row,
        sequence: ++sequence,
      });
    },
  }),
  delete: (table: PgTable) => ({
    where: (where: SQL) =>
      deferred(() => {
        const target = tableRows(table);
        const removed = target.filter((row) => matching(row, where));
        rows[getTableName(table)] = target.filter(
          (row) => !matching(row, where),
        );
        return removed;
      }),
  }),
  update: (table: PgTable) => ({
    set: (patch: Row) => ({
      where: (where: SQL) =>
        deferred(() =>
          tableRows(table)
            .filter((row) => matching(row, where))
            .map((row) => Object.assign(row, patch)),
        ),
    }),
  }),
};
mock.module("./client", () => ({
  db: {
    ...adapter,
    transaction: async <T>(work: (tx: typeof adapter) => Promise<T>) => {
      const previous = transactionTail;
      const next = Promise.withResolvers<undefined>();
      transactionTail = next.promise;
      await previous;
      try {
        return await work(adapter);
      } finally {
        next.resolve(undefined);
      }
    },
  },
}));
const {
  assertSandboxAdmissionOwner,
  beginSandboxAllocationDispatch,
  recordSandboxAllocationCandidate,
  cancelSandboxAdmission,
  publishSandboxAdmission,
  publishExistingSandbox,
  preflightExistingSandboxAlias,
  sandboxWorkspacePublicationFence,
  getSandboxAdmissionBySessionId,
  markSandboxAdmissionUncertain,
  releaseUndispatchedSandboxAdmission,
  requestSandboxAdmission,
} = await import("./sandbox-admissions");

function session(id: string, userId = "a", sandboxState: Row | null = null) {
  return {
    id,
    userId,
    status: "active",
    lifecycleVersion: 0,
    sandboxState,
  };
}
function request(
  sessionId: string,
  userId = "a",
  extra: Partial<Parameters<typeof requestSandboxAdmission>[0]> = {},
) {
  return requestSandboxAdmission({
    sessionId,
    userId,
    requestedVcpus: 1,
    machineName: `machine-${sessionId}`,
    expectedLifecycleVersion: 0,
    expectedRuntimeHandle: null,
    ...extra,
  });
}

async function waiting(sessionId: string) {
  try {
    await request(sessionId);
    throw new Error("Expected capacity wait");
  } catch (error) {
    if (!(error instanceof SandboxCapacityQueuedError)) throw error;
    return error;
  }
}
function occupy() {
  rows.sessions.push(
    session("running", "a", {
      type: "boxd",
      machineId: "running-machine",
    }),
  );
}
beforeEach(() => {
  sequence = 0;
  lockLog = [];
  transactionTail = Promise.resolve();
  rows.users = [
    { id: "a", plan: "free", isAdmin: false },
    { id: "b", plan: "free", isAdmin: false },
  ];
  rows.sessions = [
    session("a1"),
    session("a2"),
    session("a3"),
    session("b1", "b"),
  ];
  rows.projects = [];
  rows.sandbox_admissions = [];
});

describe("Entry actual queue storage API (SQL adapter)", () => {
  test("grant writes a durable reservation under user and session lock", async () => {
    const granted = await request("a1");
    expect(lockLog.slice(0, 2)).toEqual(["users", "sessions"]);
    expect(rows.sandbox_admissions).toMatchObject([
      { id: granted.id, status: "reserved", ownerToken: granted.token },
    ]);
    await assertSandboxAdmissionOwner(granted);
  });
  test("same-user competing requests cannot both reserve one slot", async () => {
    const results = await Promise.allSettled([request("a1"), request("a2")]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(rows.sandbox_admissions.map((r) => r.status)).toEqual([
      "reserved",
      "waiting",
    ]);
  });
  test("different tenants use independent capacity", async () => {
    const results = await Promise.all([request("a1"), request("b1", "b")]);
    expect(results.map((r) => r.userId)).toEqual(["a", "b"]);
    expect(rows.sandbox_admissions).toHaveLength(2);
  });
  test("wrong tenant cannot request a foreign session", async () => {
    await expect(request("b1")).rejects.toThrow("Workspace changed");
    expect(rows.sandbox_admissions).toHaveLength(0);
  });
  test("waiting retries preserve FIFO and leave existing machine untouched", async () => {
    occupy();
    const before = JSON.stringify(rows.sessions);
    const first = await waiting("a1");
    const second = await waiting("a2");
    const retry = await waiting("a1");
    expect(retry.queueId).toBe(first.queueId);
    expect(second.position).toBe(2);
    expect(JSON.stringify(rows.sessions)).toBe(before);
    expect(rows.sandbox_admissions).toHaveLength(2);
    expect(rows.sandbox_admissions.every((row) => !row.ownerToken)).toBe(true);
  });
  test("head cancellation promotes FIFO successor and stale retry is cancelled", async () => {
    occupy();
    const first = await waiting("a1");
    const second = await waiting("a2");
    expect(
      await cancelSandboxAdmission({
        userId: "b",
        sessionId: "a1",
        queueId: first.queueId,
      }),
    ).toBe(false);
    expect(
      await cancelSandboxAdmission({
        userId: "a",
        sessionId: "a1",
        queueId: first.queueId,
      }),
    ).toBe(true);
    rows.sessions = rows.sessions.filter((row) => row.id !== "running");
    await expect(
      request("a1", "a", { expectedQueueId: first.queueId }),
    ).rejects.toBeInstanceOf(SandboxAdmissionCancelledError);
    const next = await request("a2", "a", { expectedQueueId: second.queueId });
    expect(next.id).toBe(second.queueId);
  });
  test("reserved row cannot be cancelled or release with wrong token", async () => {
    const reservation = await request("a1");
    expect(
      await cancelSandboxAdmission({
        userId: "a",
        sessionId: "a1",
        queueId: reservation.id,
      }),
    ).toBe(false);
    await releaseUndispatchedSandboxAdmission({
      ...reservation,
      token: "wrong-token",
    });
    expect(rows.sandbox_admissions).toHaveLength(1);
    await expect(
      assertSandboxAdmissionOwner({ ...reservation, token: "wrong-token" }),
    ).rejects.toThrow("ownership or workspace changed");
  });
  test("verified pre-dispatch release is idempotent and admits waiter", async () => {
    const reservation = await request("a1");
    const pending = await waiting("a2");
    await releaseUndispatchedSandboxAdmission(reservation);
    await releaseUndispatchedSandboxAdmission(reservation);
    expect(
      (await request("a2", "a", { expectedQueueId: pending.queueId })).id,
    ).toBe(pending.queueId);
    expect(rows.sandbox_admissions).toHaveLength(1);
  });
  test("unknown provider result survives TTL and cannot be released", async () => {
    const reservation = await request("a1");
    await markSandboxAdmissionUncertain(reservation);
    rows.sandbox_admissions[0].expiresAt = new Date(0);
    await releaseUndispatchedSandboxAdmission(reservation);
    await expect(request("a1")).rejects.toBeInstanceOf(
      SandboxAdmissionRecoveryRequiredError,
    );
    expect((await waiting("a2")).position).toBe(1);
    expect(rows.sandbox_admissions[0].status).toBe("uncertain");
  });
  test("atomic publication requires matching provider identity and releases once", async () => {
    const reservation = await request("a1");
    await beginSandboxAllocationDispatch(reservation, dispatchScope);
    await recordSandboxAllocationCandidate(reservation, {
      ...candidate,
      machineId: "vm",
    });
    const data = {
      lifecycleVersion: 1,
      sandboxState: {
        type: "boxd" as const,
        machineId: "vm",
        machineName: reservation.machineName,
      },
    };
    expect(
      await publishSandboxAdmission(reservation, {
        ...data,
        sandboxState: { ...data.sandboxState, machineName: "wrong" },
      }),
    ).toBeUndefined();
    expect(await publishSandboxAdmission(reservation, data)).toMatchObject(
      data,
    );
    expect(await publishSandboxAdmission(reservation, data)).toBeUndefined();
    expect(await waiting("a2")).toBeInstanceOf(SandboxCapacityQueuedError);
  });
  test("publication refuses lifecycle version change and retains reservation", async () => {
    const reservation = await request("a1");
    await beginSandboxAllocationDispatch(reservation, dispatchScope);
    await recordSandboxAllocationCandidate(reservation, {
      ...candidate,
      machineId: "stale-vm",
    });
    rows.sessions[0].lifecycleVersion = 1;
    await expect(assertSandboxAdmissionOwner(reservation)).rejects.toThrow(
      "workspace changed",
    );
    expect(
      await publishSandboxAdmission(reservation, {
        lifecycleVersion: 1,
        sandboxState: {
          type: "boxd",
          machineId: "stale-vm",
          machineName: reservation.machineName,
        },
      }),
    ).toBeUndefined();
    expect(rows.sessions[0].sandboxState).toBeNull();
    expect(rows.sandbox_admissions[0].status).toBe("reserved");
  });
  test("fresh request refuses a provider name already owned by another session", async () => {
    rows.sessions[1].sandboxState = {
      type: "boxd",
      machineId: "existing-vm",
      machineName: "machine-a1",
    };
    await expect(request("a1")).rejects.toBeInstanceOf(
      SandboxAdmissionRecoveryRequiredError,
    );
    expect(rows.sandbox_admissions).toHaveLength(0);
  });
  test("pre-dispatch owner check rejects a newly bound provider name alias", async () => {
    const reservation = await request("a1");
    rows.sessions[1].sandboxState = {
      type: "boxd",
      machineId: "other-vm",
      machineName: reservation.machineName,
    };
    await expect(assertSandboxAdmissionOwner(reservation)).rejects.toThrow(
      "workspace changed",
    );
    expect(rows.sandbox_admissions[0].status).toBe("reserved");
  });
  test("publication refuses conflicting physical handle already bound to another chat", async () => {
    const reservation = await request("a1");
    await beginSandboxAllocationDispatch(reservation, dispatchScope);
    await recordSandboxAllocationCandidate(reservation, {
      ...candidate,
      machineId: "shared-vm",
    });
    rows.sessions[1].sandboxState = {
      type: "boxd",
      machineId: "shared-vm",
      machineName: "existing",
    };
    expect(
      await publishSandboxAdmission(reservation, {
        lifecycleVersion: 1,
        sandboxState: {
          type: "boxd",
          machineId: "shared-vm",
          machineName: reservation.machineName,
        },
      }),
    ).toBeUndefined();
    expect(rows.sessions[0].sandboxState).toBeNull();
    expect(rows.sandbox_admissions[0].status).toBe("reserved");
  });
  test("publication refuses branch change even without version increment", async () => {
    const reservation = await request("a1");
    await beginSandboxAllocationDispatch(reservation, dispatchScope);
    await recordSandboxAllocationCandidate(reservation, {
      ...candidate,
      machineId: "stale-vm",
    });
    rows.sessions[0].branch = "changed";
    expect(
      await publishSandboxAdmission(reservation, {
        lifecycleVersion: 1,
        sandboxState: {
          type: "boxd",
          machineId: "stale-vm",
          machineName: reservation.machineName,
        },
      }),
    ).toBeUndefined();
    expect(rows.sessions[0].branch).toBe("changed");
    expect(rows.sandbox_admissions[0].status).toBe("reserved");
  });
  test("locked effective plan rejects expired subscription before delivery", async () => {
    rows.users[0].plan = "scale_monthly";
    rows.users[0].billingCycleAnchor = new Date(0);
    await expect(request("a1", "a", { requestedVcpus: 4 })).rejects.toThrow(
      "plan capacity",
    );
    expect(rows.sandbox_admissions).toHaveLength(0);
  });
  test("existing reconnect publishes only matching runtime and increments version", async () => {
    rows.sessions[0].sandboxState = {
      type: "boxd",
      machineId: "old-vm",
      machineName: "old-name",
    };
    const target = sandboxWorkspacePublicationFence(
      rows.sessions[0] as Parameters<
        typeof sandboxWorkspacePublicationFence
      >[0],
    );
    const data = {
      lifecycleVersion: 1,
      sandboxState: {
        type: "boxd" as const,
        machineId: "old-vm",
        machineName: "old-name",
      },
    };
    expect(
      await publishExistingSandbox(target, {
        ...data,
        sandboxState: { ...data.sandboxState, machineId: "wrong" },
      }),
    ).toBeUndefined();
    expect(await publishExistingSandbox(target, data)).toMatchObject(data);
    expect(await publishExistingSandbox(target, data)).toBeUndefined();
  });
  test("existing reconnect rejects target branch and handle changes without touching state", async () => {
    rows.sessions[0].sandboxState = {
      type: "boxd",
      machineId: "old-vm",
      machineName: "old-name",
    };
    const target = sandboxWorkspacePublicationFence(
      rows.sessions[0] as Parameters<
        typeof sandboxWorkspacePublicationFence
      >[0],
    );
    const data = {
      lifecycleVersion: 1,
      sandboxState: {
        type: "boxd" as const,
        machineId: "old-vm",
        machineName: "old-name",
      },
    };
    rows.sessions[0].branch = "changed";
    expect(await publishExistingSandbox(target, data)).toBeUndefined();
    rows.sessions[0].branch = null;
    rows.sessions[0].sandboxState = {
      type: "boxd",
      machineId: "other",
      machineName: "other",
    };
    expect(await publishExistingSandbox(target, data)).toBeUndefined();
    expect(rows.sessions[0].sandboxState).toMatchObject({ machineId: "other" });
  });
  test("attach requires source ownership and unchanged source checkout", async () => {
    const sourceState = {
      type: "boxd" as const,
      machineId: "source-vm",
      machineName: "source-name",
      allocatedVcpus: 1,
    };
    rows.sessions[1].sandboxState = sourceState;
    const target = sandboxWorkspacePublicationFence(
      rows.sessions[0] as Parameters<
        typeof sandboxWorkspacePublicationFence
      >[0],
    );
    const source = sandboxWorkspacePublicationFence(
      rows.sessions[1] as Parameters<
        typeof sandboxWorkspacePublicationFence
      >[0],
    );
    const data = { lifecycleVersion: 1, sandboxState: sourceState };
    expect(
      await publishExistingSandbox(target, data, { ...source, userId: "b" }),
    ).toBeUndefined();
    rows.sessions[1].branch = "changed";
    expect(await publishExistingSandbox(target, data, source)).toBeUndefined();
    expect(rows.sessions[0].sandboxState).toBeNull();
    rows.sessions[1].branch = null;
    expect(await publishExistingSandbox(target, data, source)).toMatchObject(
      data,
    );
    expect(rows.sessions[1].sandboxState).toEqual(sourceState);
  });
  test("Free/Sprint aliases preserve one current physical lease, but distinct root remains isolated", async () => {
    for (const plan of ["free", "sprint_weekly", "sprint_monthly"]) {
      rows.users[0].plan = plan;
      const state = {
        type: "boxd" as const,
        machineId: "personal-vm",
        machineName: "personal-name",
        allocatedVcpus: 1,
      };
      rows.sessions = [
        { ...session("a-source", "a", state), projectId: "A" },
        { ...session("a-chat-1"), projectId: "A" },
        { ...session("b-chat"), projectId: "B" },
        { ...session("a-chat-2"), projectId: "A" },
        {
          ...session("local-session", "a", {
            type: "local",
            rootDir: "/tmp/fixture",
          }),
          activeSandboxCommand: { cmdId: "local-running" },
        },
        // A different account must not consume this owner's slot.
        session("foreign", "b", {
          ...state,
          machineId: "foreign-vm",
          machineName: "foreign-name",
        }),
      ];
      const fence = (id: string) =>
        sandboxWorkspacePublicationFence(
          rows.sessions.find((row) => row.id === id) as Parameters<
            typeof sandboxWorkspacePublicationFence
          >[0],
        );
      const source = fence("a-source");
      const data = { lifecycleVersion: 1, sandboxState: state };
      const foreign = rows.sessions.find((row) => row.id === "foreign")!;
      const originalForeign = foreign.sandboxState;
      for (const conflict of [
        { ...state, machineName: "other-name" },
        { ...state, machineId: "other-id" },
      ]) {
        foreign.sandboxState = conflict;
        expect(
          await publishExistingSandbox(fence("a-chat-1"), data, source),
        ).toBeUndefined();
      }
      foreign.sandboxState = originalForeign;
      expect(
        await publishExistingSandbox(fence("a-chat-1"), data, source),
      ).toMatchObject(data);
      expect(
        await publishExistingSandbox(fence("b-chat"), data, source),
      ).toBeUndefined();
      expect(
        await publishExistingSandbox(fence("a-chat-2"), data, source),
      ).toMatchObject(data);
      expect(
        rows.sessions.find((row) => row.id === "b-chat")?.sandboxState,
      ).toBeNull();
      expect(
        new Set(
          rows.sessions
            .filter(
              (row) =>
                row.userId === "a" &&
                (row.sandboxState as Row | null)?.type === "boxd",
            )
            .map((row) => (row.sandboxState as Row).machineId),
        ),
      ).toEqual(new Set(["personal-vm"]));
      // The adapter rejects tables outside this fixture; publication did
      // not allocate or write a billing transaction.
      expect(rows.sandbox_admissions).toHaveLength(0);
    }
  });

  test("passive alias preflight refuses ambiguity without mutating the destination or waiting grant", async () => {
    const state = {
      type: "boxd" as const,
      machineId: "personal-vm",
      machineName: "personal-name",
      allocatedVcpus: 1,
    };
    rows.sessions[1].sandboxState = state;
    const source = sandboxWorkspacePublicationFence(rows.sessions[1] as never);
    const target = sandboxWorkspacePublicationFence(rows.sessions[0] as never);
    expect(
      await preflightExistingSandboxAlias(target, state, source),
    ).toMatchObject({
      boxdIdentity: {
        machineId: state.machineId,
        machineName: state.machineName,
        allocatedVcpus: 1,
      },
    });
    // An exact legacy duplicate id is compatible; a contradictory id is not.
    rows.sessions[1].sandboxState = { ...state, sandboxId: "different" };
    expect(await preflightExistingSandboxAlias(target, state, source)).toBe(
      false,
    );
    rows.sessions[1].sandboxState = { ...state, sandboxId: state.machineId };
    expect(
      await preflightExistingSandboxAlias(target, state, source),
    ).toMatchObject({
      boxdIdentity: {
        machineId: state.machineId,
        machineName: state.machineName,
        allocatedVcpus: 1,
      },
    });
    rows.sessions[1].sandboxState = state;
    rows.sessions[2].sandboxState = { ...state, sandboxId: "different" };
    expect(await preflightExistingSandboxAlias(target, state, source)).toBe(
      false,
    );
    rows.sessions[2].sandboxState = null;
    expect(
      await preflightExistingSandboxAlias(
        target,
        { ...state, machineId: "" },
        source,
      ),
    ).toBe(false);
    // Same runtime handle fallback cannot substitute for actual machineId.
    const missing = {
      ...state,
      machineId: undefined,
      sandboxId: state.machineId,
    };
    expect(await preflightExistingSandboxAlias(target, missing, source)).toBe(
      false,
    );
    rows.sandbox_admissions.push({
      id: "queue",
      userId: "a",
      sessionId: rows.sessions[0].id,
      status: "waiting",
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await preflightExistingSandboxAlias(target, state, source)).toBe(
      false,
    );
    expect(
      await preflightExistingSandboxAlias(target, state, source, "wrong"),
    ).toBe(false);
    expect(
      await preflightExistingSandboxAlias(target, state, source, "queue"),
    ).toBeTruthy();
    rows.sandbox_admissions[0].expiresAt = new Date(0);
    expect(
      await preflightExistingSandboxAlias(target, state, source, "queue"),
    ).toBe(false);
    expect(rows.sessions[0].sandboxState).toBeNull();
    expect(rows.sandbox_admissions[0].status).toBe("waiting");
    expect(rows.sessions[1].sandboxState).toEqual(state);
  });

  test("lower-tier new alias blocks legacy physical conflicts and permits existing reconnect", async () => {
    const state = {
      type: "boxd" as const,
      machineId: "personal-vm",
      machineName: "personal-name",
      allocatedVcpus: 1,
    };
    rows.sessions[1].sandboxState = state;
    const source = sandboxWorkspacePublicationFence(rows.sessions[1] as never);
    const target = sandboxWorkspacePublicationFence(rows.sessions[0] as never);
    const conflicting = {
      ...session("old", "a", {
        type: "boxd",
        machineId: "legacy-heavy",
        machineName: "old",
        allocatedVcpus: 4,
      }),
      status: "archived",
    };
    rows.sessions.push(conflicting);
    // Both a directly downgraded and expired higher plan retain old
    // physical references until authoritative reconciliation.
    for (const plan of ["free", "scale_weekly"]) {
      rows.users[0].plan = plan;
      rows.users[0].billingCycleAnchor = new Date("2020-01-01");
      expect(
        await publishExistingSandbox(
          target,
          { lifecycleVersion: 1, sandboxState: state },
          source,
        ),
      ).toBeUndefined();
    }
    expect(
      await publishExistingSandbox(source, {
        lifecycleVersion: 1,
        sandboxState: state,
      }),
    ).toMatchObject({ sandboxState: state });
    expect(rows.sessions.at(-1)?.sandboxState).toEqual(
      conflicting.sandboxState,
    );
    expect(rows.sandbox_admissions).toHaveLength(0);
  });

  test("unknown allocation, retained name and retirement block a new personal VM alias", async () => {
    const state = {
      type: "boxd" as const,
      machineId: "personal-vm",
      machineName: "personal-name",
      allocatedVcpus: 1,
    };
    rows.sessions[1].sandboxState = state;
    const source = sandboxWorkspacePublicationFence(rows.sessions[1] as never);
    const target = sandboxWorkspacePublicationFence(rows.sessions[0] as never);
    const data = { lifecycleVersion: 1, sandboxState: state };
    rows.sessions[2].sandboxState = {
      type: "boxd",
      machineName: "unverified-name",
    };
    expect(await publishExistingSandbox(target, data, source)).toBeUndefined();
    rows.sessions[2].sandboxState = state;
    rows.sessions[2].lifecycleRunId = "verified-cleanup:delete:receipt";
    expect(await publishExistingSandbox(target, data, source)).toBeUndefined();
    rows.sessions[2].lifecycleRunId = null;
    rows.sessions[2].sandboxState = null;
    rows.sandbox_admissions.push({
      id: "uncertain",
      userId: "a",
      sessionId: "a3",
      status: "uncertain",
    });
    expect(await publishExistingSandbox(target, data, source)).toBeUndefined();
    expect(rows.sandbox_admissions[0].status).toBe("uncertain");
    rows.sandbox_admissions[0].status = "waiting";
    expect(await publishExistingSandbox(target, data, source)).toMatchObject(
      data,
    );
  });

  test("Free/Sprint publication keeps review and exact checkout isolated", async () => {
    const state = {
      type: "boxd" as const,
      machineId: "personal-vm",
      machineName: "personal-name",
      allocatedVcpus: 1,
    };
    rows.sessions[1].sandboxState = state;
    rows.sessions[1].repoOwner = "owner";
    rows.sessions[1].repoName = "repo";
    rows.sessions[1].projectId = "A";
    rows.sessions[1].branch = "main";
    rows.sessions[0].repoOwner = "owner";
    rows.sessions[0].repoName = "repo";
    rows.sessions[0].projectId = "B";
    rows.sessions[0].branch = "main";
    const source = sandboxWorkspacePublicationFence(rows.sessions[1] as never);
    const data = { lifecycleVersion: 1, sandboxState: state };
    const attach = () =>
      publishExistingSandbox(
        sandboxWorkspacePublicationFence(rows.sessions[0] as never),
        data,
        source,
      );
    expect(await attach()).toBeUndefined();
    rows.sessions[0].projectId = "A";
    rows.sessions[0].branch = null;
    expect(await attach()).toBeUndefined();
    rows.sessions[0].branch = "main";
    rows.sessions[0].kind = "pr_review";
    expect(await attach()).toBeUndefined();
    rows.sessions[0].kind = "interactive";
    expect(await attach()).toMatchObject(data);
  });

  test("higher plans keep existing per-project attach semantics despite other occupied VMs", async () => {
    for (const [plan, slots] of [
      ["builder_monthly", 3],
      ["scale_monthly", 6],
    ] as const) {
      rows.users[0].plan = plan;
      rows.users[0].billingCycleAnchor = null;
      rows.sessions = [
        session("target"),
        ...Array.from({ length: slots }, (_, i) =>
          session("source-" + i, "a", {
            type: "boxd",
            machineId: "vm-" + i,
            machineName: "name-" + i,
            allocatedVcpus: i === 0 && slots === 6 ? 2 : 1,
          }),
        ),
      ];
      const data = {
        lifecycleVersion: 1,
        sandboxState: rows.sessions[1].sandboxState as never,
      };
      expect(
        await publishExistingSandbox(
          sandboxWorkspacePublicationFence(rows.sessions[0] as never),
          data,
          sandboxWorkspacePublicationFence(rows.sessions[1] as never),
        ),
      ).toMatchObject(data);
      expect(rows.sandbox_admissions).toHaveLength(0);
    }
  });

  test("existing attach cannot overwrite a distinct in-flight allocation", async () => {
    await request("a1");
    const sourceState = {
      type: "boxd" as const,
      machineId: "source-vm",
      machineName: "source-name",
    };
    rows.sessions[1].sandboxState = sourceState;
    const target = sandboxWorkspacePublicationFence(
      rows.sessions[0] as Parameters<
        typeof sandboxWorkspacePublicationFence
      >[0],
    );
    const source = sandboxWorkspacePublicationFence(
      rows.sessions[1] as Parameters<
        typeof sandboxWorkspacePublicationFence
      >[0],
    );
    expect(
      await publishExistingSandbox(
        target,
        { lifecycleVersion: 1, sandboxState: sourceState },
        source,
      ),
    ).toBeUndefined();
    expect(rows.sandbox_admissions[0].status).toBe("reserved");
    expect(rows.sessions[0].sandboxState).toBeNull();
  });
  test("stale lifecycle version does not insert a queue row", async () => {
    await expect(
      request("a1", "a", { expectedLifecycleVersion: 99 }),
    ).rejects.toThrow("Workspace changed");
    expect(rows.sandbox_admissions).toHaveLength(0);
  });
  test("waiting position and expiry exposed only to owning user", async () => {
    occupy();
    const first = await waiting("a1");
    const second = await waiting("a2");
    expect(
      await getSandboxAdmissionBySessionId({ userId: "b", sessionId: "a1" }),
    ).toBeNull();
    expect(
      await getSandboxAdmissionBySessionId({ userId: "a", sessionId: "a2" }),
    ).toMatchObject({ queueId: second.queueId, position: 2 });
    rows.sandbox_admissions.find((row) => row.id === first.queueId)!.expiresAt =
      new Date(0);
    expect(
      await getSandboxAdmissionBySessionId({ userId: "a", sessionId: "a2" }),
    ).toMatchObject({ queueId: second.queueId, position: 1 });
  });
  test("own exact name-only recovery does not double count prospective identity", async () => {
    rows.sessions[0].sandboxState = {
      type: "boxd",
      machineName: "machine-a1",
    };
    expect((await request("a1")).sessionId).toBe("a1");
    expect(rows.sandbox_admissions[0].status).toBe("reserved");
  });
  test("foreign name-only runtime consumes capacity even without machine ID", async () => {
    rows.sessions.push(
      session("old", "a", {
        type: "boxd",
        machineName: "old-machine",
      }),
    );
    expect(await waiting("a1")).toBeInstanceOf(SandboxCapacityQueuedError);
  });
  test("persisted allocated vCPU weight overrides lower project size", async () => {
    rows.users[0].plan = "scale_monthly";
    rows.sessions.push(
      session("heavy-one", "a", {
        type: "boxd",
        machineId: "heavy-vm-a",
        allocatedVcpus: 4,
      }),
      session("heavy-two", "a", {
        type: "boxd",
        machineId: "heavy-vm-b",
        allocatedVcpus: 4,
      }),
    );
    expect(await waiting("a1")).toBeInstanceOf(SandboxCapacityQueuedError);
  });
  test("stale reserved lease is retained as uncertain and original owner can complete verified result", async () => {
    const reservation = await request("a1");
    await beginSandboxAllocationDispatch(reservation, dispatchScope);
    await recordSandboxAllocationCandidate(reservation, {
      ...candidate,
      machineId: "late-vm",
    });
    rows.sandbox_admissions[0].updatedAt = new Date(Date.now() - 11 * 60_000);
    await expect(request("a1")).rejects.toBeInstanceOf(
      SandboxAdmissionRecoveryRequiredError,
    );
    expect(rows.sandbox_admissions[0].status).toBe("uncertain");
    expect(
      await publishSandboxAdmission(reservation, {
        lifecycleVersion: 1,
        sandboxState: {
          type: "boxd",
          machineId: "late-vm",
          machineName: reservation.machineName,
        },
      }),
    ).toMatchObject({ sandboxState: { machineId: "late-vm" } });
    expect(rows.sandbox_admissions).toHaveLength(0);
  });
  test("immediate-only capacity failure does not leave a waiter", async () => {
    occupy();
    await expect(
      request("a1", "a", { queueOnCapacity: false }),
    ).rejects.toThrow("capacity is occupied");
    expect(rows.sandbox_admissions).toHaveLength(0);
    const pending = await waiting("a2");
    await expect(
      request("a2", "a", { queueOnCapacity: false }),
    ).rejects.toThrow("capacity is occupied");
    expect(rows.sandbox_admissions[0].id).toBe(pending.queueId);
  });
  test("downgrade removes incompatible waiting head without evicting reservations", async () => {
    rows.users[0].plan = "scale_monthly";
    rows.sessions.push(
      session("heavy", "a", {
        type: "boxd",
        machineId: "heavy",
        allocatedVcpus: 8,
      }),
    );
    await expect(
      request("a1", "a", { requestedVcpus: 4 }),
    ).rejects.toBeInstanceOf(SandboxCapacityQueuedError);
    rows.users[0].plan = "free";
    const next = await waiting("a2");
    expect(next.position).toBe(1);
    expect(rows.sandbox_admissions).toMatchObject([{ sessionId: "a2" }]);
  });
  test("plan change is checked anew and impossible waiting row removed", async () => {
    rows.users[0].plan = "scale_monthly";
    const plan = { requestedVcpus: 4 };
    const grant = await request("a1", "a", plan);
    rows.users[0].plan = "free";
    await expect(request("a2", "a", plan)).rejects.toThrow("plan capacity");
    expect(rows.sandbox_admissions).toHaveLength(1);
    expect(rows.sandbox_admissions[0].id).toBe(grant.id);
  });
});

const dispatchScope = {
  explicitEndpoint: "https://example.invalid",
  accountDigest: null,
  clusterZone: null,
  organizationScope: "implicit-unverified" as const,
};
const candidate = {
  machineId: "fixture-created-id",
  machineName: "machine-a1",
  observedVcpus: 1,
  observedMemoryBytes: 4 * 1024 ** 3,
  organizationDigest: null,
  organizationScope: "unknown" as const,
};
describe("durable actual provider dispatch receipts", () => {
  test("pre-dispatch crash leaves evidence reserved and can release only exact pre-dispatch owner", async () => {
    rows.sessions[0]!.sandboxProvisioningRunId = "origin-run";
    const r = await request("a1");
    expect(rows.sandbox_admissions[0]?.dispatchEvidence).toMatchObject({
      phase: "reserved",
      originRunId: "origin-run",
      candidate: null,
      provider: null,
    });
    await releaseUndispatchedSandboxAdmission({ ...r, token: "wrong" });
    expect(rows.sandbox_admissions).toHaveLength(1);
    await releaseUndispatchedSandboxAdmission(r);
    expect(rows.sandbox_admissions).toHaveLength(0);
  });
  test("unknown dispatched result never releases; retry cannot dispatch again", async () => {
    const r = await request("a1");
    await beginSandboxAllocationDispatch(r, dispatchScope);
    expect(rows.sandbox_admissions[0]?.dispatchEvidence).toMatchObject({
      phase: "dispatching",
      provider: dispatchScope,
      candidate: null,
    });
    await expect(
      beginSandboxAllocationDispatch(r, dispatchScope),
    ).rejects.toThrow("already dispatched");
    await releaseUndispatchedSandboxAdmission(r);
    await markSandboxAdmissionUncertain(r);
    expect(rows.sandbox_admissions).toMatchObject([
      {
        status: "uncertain",
        dispatchEvidence: { phase: "dispatching", candidate: null },
      },
    ]);
    await expect(request("a1")).rejects.toBeInstanceOf(
      SandboxAdmissionRecoveryRequiredError,
    );
  });
  test("actual candidate evidence is immutable, duplicate same receipt is safe, mismatch refused", async () => {
    const r = await request("a1");
    await beginSandboxAllocationDispatch(r, dispatchScope);
    await recordSandboxAllocationCandidate(r, candidate);
    await recordSandboxAllocationCandidate(r, { ...candidate });
    await expect(
      recordSandboxAllocationCandidate(r, {
        ...candidate,
        machineId: "different",
      }),
    ).rejects.toThrow("could not be recorded");
    await expect(
      recordSandboxAllocationCandidate(r, {
        ...candidate,
        machineName: "different",
      }),
    ).rejects.toThrow("could not be recorded");
    expect(rows.sandbox_admissions[0]?.dispatchEvidence).toMatchObject({
      phase: "candidate-returned",
      candidate,
    });
  });
  test("lost workspace ownership retains candidate but prohibits further setup", async () => {
    const r = await request("a1");
    await beginSandboxAllocationDispatch(r, dispatchScope);
    rows.sessions[0]!.branch = "successor";
    await expect(
      recordSandboxAllocationCandidate(r, candidate),
    ).rejects.toThrow("ownership or workspace changed");
    expect(rows.sandbox_admissions[0]?.dispatchEvidence).toMatchObject({
      phase: "candidate-returned",
      candidate,
    });
  });
  test("wrong token or changed workspace cannot mark dispatch", async () => {
    const r = await request("a1");
    await expect(
      beginSandboxAllocationDispatch({ ...r, token: "wrong" }, dispatchScope),
    ).rejects.toThrow("unavailable");
    rows.sessions[0]!.branch = "changed";
    await expect(
      beginSandboxAllocationDispatch(r, dispatchScope),
    ).rejects.toThrow("unavailable");
    expect(rows.sandbox_admissions[0]?.dispatchEvidence).toMatchObject({
      phase: "reserved",
    });
  });
  test("late direct create response is evidence even after uncertainty; no setup", async () => {
    const r = await request("a1");
    await beginSandboxAllocationDispatch(r, dispatchScope);
    await markSandboxAdmissionUncertain(r);
    await expect(
      recordSandboxAllocationCandidate(r, candidate),
    ).rejects.toThrow("ownership or workspace changed");
    expect(rows.sandbox_admissions[0]).toMatchObject({
      status: "uncertain",
      dispatchEvidence: { phase: "candidate-returned", candidate },
    });
  });
  test("legacy receipt cannot be released as undispatched or acquire a new dispatch marker", async () => {
    const r = await request("a1");
    rows.sandbox_admissions[0]!.dispatchEvidence = null;
    await releaseUndispatchedSandboxAdmission(r);
    expect(rows.sandbox_admissions).toHaveLength(1);
    await expect(
      beginSandboxAllocationDispatch(r, dispatchScope),
    ).rejects.toThrow("unavailable");
  });
});

test("dispatch without candidate cannot publish, mismatched candidate cannot publish", async () => {
  const r = await request("a1");
  const data = {
    lifecycleVersion: 1,
    sandboxState: {
      type: "boxd" as const,
      machineId: candidate.machineId,
      machineName: r.machineName,
    },
  };
  await beginSandboxAllocationDispatch(r, dispatchScope);
  expect(await publishSandboxAdmission(r, data)).toBeUndefined();
  await recordSandboxAllocationCandidate(r, candidate);
  expect(
    await publishSandboxAdmission(r, {
      ...data,
      sandboxState: { ...data.sandboxState, machineId: "wrong" },
    }),
  ).toBeUndefined();
  expect(await publishSandboxAdmission(r, data)).toMatchObject(data);
});

test("mismatched direct create name is preserved as evidence but setup stops", async () => {
  const r = await request("a1");
  await beginSandboxAllocationDispatch(r, dispatchScope);
  const mismatch = { ...candidate, machineName: "unrelated" };
  await expect(recordSandboxAllocationCandidate(r, mismatch)).rejects.toThrow(
    "identity",
  );
  expect(rows.sandbox_admissions[0]?.dispatchEvidence).toMatchObject({
    phase: "candidate-returned",
    candidate: mismatch,
  });
  expect(
    await publishSandboxAdmission(r, {
      lifecycleVersion: 1,
      sandboxState: {
        type: "boxd",
        machineName: r.machineName,
        machineId: candidate.machineId,
      },
    }),
  ).toBeUndefined();
});

test("new allocation publication cannot adopt reserved or legacy receipt without actual candidate", async () => {
  const r = await request("a1");
  const data = {
    lifecycleVersion: 1,
    sandboxState: {
      type: "boxd" as const,
      machineId: "preexisting",
      machineName: r.machineName,
    },
  };
  expect(await publishSandboxAdmission(r, data)).toBeUndefined();
  rows.sandbox_admissions[0]!.dispatchEvidence = null;
  expect(await publishSandboxAdmission(r, data)).toBeUndefined();
  expect(rows.sessions[0]?.sandboxState).toBeNull();
  expect(rows.sandbox_admissions).toHaveLength(1);
});

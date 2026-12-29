import { beforeEach, expect, mock, test } from "bun:test";
import { type SQL, type Table, getTableName } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

let admin: boolean;
let actor: string | null;
let listCalls: number;
let machineListCalls: number;
let inventoryRows: unknown[] | null;
let deleteCalls: string[];
let r2Calls: string[];
let r2ConfigCalls: number;
let dbCalls: Array<{ table: string; sql: string; params: unknown[] }>;
let cleanupCalls: Array<{ id: string; expectedMachineId?: string }>;
let machineTracked: boolean;
let cleanupAllowed: boolean;
const fresh = new Date().toISOString();
const fixture = () => [
  {
    id: "healthy-a",
    status: "running",
    owner: "user-a",
    snapshotUrl: "legacy-ok",
    snapshotCreatedAt: fresh,
  },
  {
    id: "healthy-b",
    status: "running",
    owner: "user-b",
    snapshotUrl: "legacy-failed",
    snapshotCreatedAt: fresh,
  },
  {
    id: "recoverable-r2",
    status: "running",
    owner: "user-c",
    snapshotUrl: "r2:unverified/archive",
    snapshotCreatedAt: fresh,
  },
  {
    id: "verified-r2",
    status: "archived",
    owner: "user-d",
    snapshotUrl: "r2:workspace/verified/generation",
    snapshotCreatedAt: fresh,
  },
];
let rows: ReturnType<typeof fixture>;
const dialect = new PgDialect();
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => (actor ? { user: { id: actor } } : null),
}));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => admin }));
mock.module("@entry-agents/sandbox", () => ({
  listAllBoxdMachines: async () => {
    machineListCalls++;
    if (!inventoryRows) throw new Error("Unexpected machine request");
    return [
      { id: "listed", name: "listed-machine", status: "running", vcpu: 1 },
    ];
  },
  listAllBoxdSnapshots: async () => {
    listCalls++;
    return [
      { name: "legacy-ok" },
      { name: "legacy-failed" },
      { name: "orphan" },
    ];
  },
  deleteBoxdSnapshot: async (name: string) => {
    deleteCalls.push(name);
    if (name === "legacy-failed")
      throw new Error("Synthetic provider deletion failure");
  },
}));
mock.module("@/lib/billing/sandbox-limits", () => ({
  BUILDER_SNAPSHOT_RETENTION_DAYS: 14,
  getSandboxRuntimeHandle: () => null,
  getSandboxPlanPolicy: (plan: string) =>
    plan === "scale_monthly"
      ? { maxConcurrentActiveVms: 6, maxConcurrentVcpus: 8 }
      : { maxConcurrentActiveVms: 1, maxConcurrentVcpus: 1 },
}));
mock.module("@/lib/sandbox/snapshot-retention", () => ({
  BOXD_RATES: {},
  computeMachineHourlyCostUsd: () => {
    throw new Error("Unexpected cost compute");
  },
  computeSnapshotCostUsd: () => {
    throw new Error("Unexpected cost compute");
  },
  getMaxSavedSnapshotsForUser: () => {
    if (!inventoryRows) throw new Error("Unexpected snapshot quota read");
    return 3;
  },
  reapExpiredBoxdSnapshots: async () => {
    throw new Error("Unexpected reaper");
  },
}));
mock.module("@/lib/billing/sandbox-overflow-ledger", () => ({
  getUserSandboxUsageSummary: async () => ({ billingMode: "included" }),
}));
mock.module("@/lib/sandbox/r2-workspace", () => ({
  getR2Config: () => {
    r2ConfigCalls++;
    return { bucket: "fixture-only" };
  },
  r2DeleteObject: async (_config: unknown, key: string) => {
    r2Calls.push(key);
  },
  r2ListObjects: async () => {
    throw new Error("Unexpected R2 listing");
  },
}));
mock.module("@/lib/sandbox/verified-boxd-cleanup", () => ({
  cleanupBoxdWorkspace: async (
    id: string,
    opts?: { expectedMachineId?: string },
  ) => {
    cleanupCalls.push({ id, expectedMachineId: opts?.expectedMachineId });
    return cleanupAllowed;
  },
}));
mock.module("@/lib/db/client", () => ({
  db: {
    update: (table: Table) => ({
      set: (patch: Record<string, unknown>) => ({
        where: async (condition: SQL) => {
          const name = getTableName(table),
            query = dialect.sqlToQuery(condition);
          dbCalls.push({ table: name, sql: query.sql, params: query.params });
          if (
            name === "sessions" &&
            query.sql === '"sessions"."snapshot_url" = $1'
          ) {
            for (const row of rows.filter(
              (r) => r.snapshotUrl === query.params[0],
            ))
              Object.assign(row, patch);
            return;
          }
          // Evaluate only the exact old blanket predicate, not arbitrary fitted SQL.
          if (
            name !== "sessions" ||
            query.sql !==
              `"sessions"."snapshot_url" IS NOT NULL AND "sessions"."snapshot_url" NOT LIKE 'r2:%/verified/%'`
          )
            throw new Error(`Unexpected update ${query.sql}`);
          for (const row of rows.filter(
            (r) =>
              r.snapshotUrl !== null &&
              !/^r2:.*\/verified\//.test(r.snapshotUrl),
          ))
            Object.assign(row, patch);
        },
      }),
    }),
    select: () => ({
      from: (table: Table) => ({
        innerJoin: () => ({
          leftJoin: () => ({
            where: async (condition: SQL) => {
              const query = dialect.sqlToQuery(condition);
              dbCalls.push({
                table: getTableName(table),
                sql: query.sql,
                params: query.params,
              });
              if (!inventoryRows) throw new Error("Unexpected inventory query");
              return inventoryRows;
            },
          }),
        }),
        where: (condition: SQL) => ({
          limit: async () => {
            const query = dialect.sqlToQuery(condition);
            dbCalls.push({
              table: getTableName(table),
              sql: query.sql,
              params: query.params,
            });
            return machineTracked ? [{ id: "tracked-workspace" }] : [];
          },
        }),
      }),
    }),
  },
}));
const { GET, POST } = await import("./route");
const request = (body: unknown) =>
  new Request("https://fixture.invalid/api/admin/sandbox-costs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
beforeEach(() => {
  actor = "admin";
  admin = true;
  listCalls = 0;
  machineListCalls = 0;
  inventoryRows = null;
  deleteCalls = [];
  r2Calls = [];
  r2ConfigCalls = 0;
  dbCalls = [];
  cleanupCalls = [];
  rows = fixture();
  machineTracked = true;
  cleanupAllowed = true;
});

test("blanket snapshot purge is refused before any provider query or reference mutation", async () => {
  const res = await POST(request({ action: "purge_all_snapshots" }));
  // The historical route attempted all names, ignored one deletion failure,
  // then cleared both active legacy references and unrelated unverified R2.
  expect({ status: res.status, listCalls, deleteCalls, dbCalls, rows }).toEqual(
    {
      status: 409,
      listCalls: 0,
      deleteCalls: [],
      dbCalls: [],
      rows: fixture(),
    },
  );
  expect(await res.json()).toMatchObject({
    error: expect.stringContaining("Blanket snapshot purge disabled"),
  });
});

test("unauthorized and malformed calls do not access provider or DB; orphan bulk deletion remains blocked", async () => {
  admin = false;
  expect((await POST(request({ action: "purge_all_snapshots" }))).status).toBe(
    401,
  );
  actor = null;
  expect((await POST(request({ action: "purge_all_snapshots" }))).status).toBe(
    401,
  );
  actor = "admin";
  admin = true;
  expect((await POST(request({ action: "invalid" }))).status).toBe(400);
  expect(
    (await POST(request({ action: "purge_orphaned_machines" }))).status,
  ).toBe(409);
  expect({ listCalls, deleteCalls, dbCalls, rows }).toEqual({
    listCalls: 0,
    deleteCalls: [],
    dbCalls: [],
    rows: fixture(),
  });
});

test("individual deletion still delegates exact tracked workspace to verified cleanup", async () => {
  expect(
    (
      await POST(
        request({ action: "delete_machine", machineId: "fixture-machine" }),
      )
    ).status,
  ).toBe(200);
  expect(cleanupCalls).toEqual([
    { id: "tracked-workspace", expectedMachineId: "fixture-machine" },
  ]);
  expect(dbCalls[0]?.params).toEqual(["fixture-machine"]);
  cleanupAllowed = false;
  expect(
    (
      await POST(
        request({ action: "delete_machine", machineId: "fixture-machine" }),
      )
    ).status,
  ).toBe(409);
  machineTracked = false;
  expect(
    (
      await POST(
        request({ action: "delete_machine", machineId: "untracked-machine" }),
      )
    ).status,
  ).toBe(409);
  expect(cleanupCalls).toEqual([
    { id: "tracked-workspace", expectedMachineId: "fixture-machine" },
    { id: "tracked-workspace", expectedMachineId: "fixture-machine" },
  ]);
  expect(listCalls).toBe(0);
  expect(deleteCalls).toEqual([]);
  expect(rows).toEqual(fixture());
});

test("individual Boxd snapshot deletion cannot discard an active workspace reference without verified backup", async () => {
  const res = await POST(
    request({ action: "delete_snapshot", name: "legacy-ok" }),
  );
  expect({ status: res.status, deleteCalls, dbCalls, rows }).toEqual({
    status: 409,
    deleteCalls: [],
    dbCalls: [],
    rows: fixture(),
  });
});
test("individual R2 archive deletion cannot discard a live reference without ownership and backup proof", async () => {
  const res = await POST(
    request({ action: "delete_r2_object", key: "unverified/archive" }),
  );
  expect({ status: res.status, r2ConfigCalls, r2Calls, dbCalls, rows }).toEqual(
    {
      status: 409,
      r2ConfigCalls: 0,
      r2Calls: [],
      dbCalls: [],
      rows: fixture(),
    },
  );
});
test("unreferenced names lack deletion proof; verified archive path protection remains", async () => {
  for (const body of [
    { action: "delete_snapshot", name: "untracked-snapshot" },
    { action: "delete_r2_object", key: "untracked/archive" },
  ]) {
    const response = await POST(request(body));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining("verification"),
    });
  }
  const verified = await POST(
    request({
      action: "delete_r2_object",
      key: "workspace/verified/generation",
    }),
  );
  expect(verified.status).toBe(409);
  expect(await verified.json()).toEqual({
    error: "Verified workspace archive is protected",
  });
  expect({ deleteCalls, r2ConfigCalls, r2Calls, dbCalls, rows }).toEqual({
    deleteCalls: [],
    r2ConfigCalls: 0,
    r2Calls: [],
    dbCalls: [],
    rows: fixture(),
  });
});

test("configured hosting machine is protected before any tracked lookup or cleanup", async () => {
  const old = process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
  try {
    process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = "fixture-host";
    const response = await POST(
      request({ action: "delete_machine", machineId: "fixture-host" }),
    );
    expect(response.status).toBe(409);
    expect(dbCalls).toEqual([]);
    expect(cleanupCalls).toEqual([]);
  } finally {
    if (old === undefined) delete process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
    else process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = old;
  }
});

test("admin capacity diagnostic reuses one inventory read, never mutates omitted references, and rejects non-admin", async () => {
  const owner = {
    userId: "fixture-owner",
    username: "fixture-owner",
    userPlan: "scale_monthly",
    isAdmin: false,
    billingCycleAnchor: new Date(),
    snapshotUrl: null,
    lastActivityAt: null,
  };
  inventoryRows = [
    {
      ...owner,
      sessionId: "first",
      sandboxState: { type: "boxd", machineId: "listed", allocatedVcpus: 1 },
    },
    {
      ...owner,
      sessionId: "second",
      sandboxState: { type: "boxd", machineId: "omitted" },
    },
    {
      ...owner,
      sessionId: "alias",
      sandboxState: { type: "boxd", machineId: "omitted" },
    },
    {
      ...owner,
      sessionId: "legacy",
      sandboxState: { type: "modal", sandboxId: "retired" },
    },
    {
      ...owner,
      userId: "expired-owner",
      username: "expired-owner",
      billingCycleAnchor: new Date(Date.now() - 90 * 86400000),
      sessionId: "expired",
      sandboxState: { type: "boxd", machineId: "expired-omitted" },
    },
  ];
  const before = structuredClone(inventoryRows);
  admin = false;
  expect((await GET()).status).toBe(401);
  expect(machineListCalls).toBe(0);
  expect(dbCalls).toEqual([]);
  admin = true;
  const response = await GET();
  expect(response.status).toBe(200);
  const data = await response.json();
  expect(data.retainedCapacity).toMatchObject([
    {
      userId: owner.userId,
      exactBoxdIds: 2,
      listedExactIds: 1,
      unlistedExactIds: 1,
      unknownBoxdSize: 1,
      retiredSessionRefs: 1,
      localMaxVms: 6,
      localMaxVcpus: 8,
    },
    {
      userId: "expired-owner",
      exactBoxdIds: 1,
      unlistedExactIds: 1,
      localMaxVms: 1,
      localMaxVcpus: 1,
    },
  ]);
  expect(machineListCalls).toBe(1);
  expect(listCalls).toBe(1);
  expect(dbCalls).toHaveLength(1);
  expect(dbCalls[0]?.sql).toContain(
    `"sessions"."sandbox_state"->>'type' in ('boxd', 'modal', 'novita')`,
  );
  expect(deleteCalls).toEqual([]);
  expect(cleanupCalls).toEqual([]);
  expect(inventoryRows).toEqual(before);
  expect(rows).toEqual(fixture());
});

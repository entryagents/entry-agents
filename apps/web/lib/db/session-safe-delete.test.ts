import { beforeEach, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { PgDialect } from "drizzle-orm/pg-core";
import { getTableName, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

const dialect = new PgDialect();
let rendered = "";
let parameters: unknown[] = [];
let status: "waiting" | "reserved" | "uncertain" | undefined;
let waitingDeleted = false;
const locks: string[] = [];
let sessionDeleted = false;
let deletionBlocked = false;
let sandboxState: Record<string, unknown> | null;
let provisioningRunId: string | null;

// Execute the exact generated predicate against a local SQL engine with the
// same JSON-text extraction/COALESCE behavior for valid string handles.
// Lock ordering/rollback remain covered by the transaction adapter below;
// no production database or provider is involved.
const eligibilityDb = new Database(":memory:");
eligibilityDb.run(
  "CREATE TABLE sessions (id TEXT, user_id TEXT, sandbox_provisioning_run_id TEXT, sandbox_state JSON)",
);
function isEligible(where: SQL): boolean {
  const { sql, params } = dialect.sqlToQuery(where);
  eligibilityDb.run("DELETE FROM sessions");
  eligibilityDb.run("INSERT INTO sessions VALUES (?, ?, ?, ?)", [
    "owned-session",
    "owned-user",
    provisioningRunId,
    sandboxState === null ? null : JSON.stringify(sandboxState),
  ]);
  return Boolean(
    eligibilityDb
      .query(`SELECT id FROM sessions WHERE ${sql}`)
      .get(...(params as string[])),
  );
}

const adapter = {
  select: () => ({
    from: (table: PgTable) => ({
      where: (where: SQL) => {
        const name = getTableName(table);
        const eligiblePredicate =
          name === "sessions" &&
          dialect.sqlToQuery(where).sql.includes("sandbox_provisioning_run_id");
        const result =
          eligiblePredicate && (deletionBlocked || !isEligible(where))
            ? []
            : name === "sandbox_admissions"
              ? status
                ? [{ status }]
                : []
              : [{ id: "owned-session", userId: "owned-user" }];
        return Object.assign(Promise.resolve(result), {
          for: async () => {
            locks.push(name);
            return result;
          },
        });
      },
    }),
  }),
  delete: (table: PgTable) => ({
    where: (where: SQL) => {
      const query = dialect.sqlToQuery(where);
      if (getTableName(table) === "sandbox_admissions") {
        expect(query.params).toEqual([
          "owned-session",
          "owned-user",
          "waiting",
        ]);
        waitingDeleted = true;
        return Promise.resolve([]);
      }
      rendered = query.sql;
      parameters = query.params;
      sessionDeleted = !deletionBlocked && isEligible(where);
      return {
        returning: async () =>
          sessionDeleted ? [{ id: "owned-session" }] : [],
      };
    },
  }),
};
mock.module("./client", () => ({
  db: {
    ...adapter,
    transaction: async (fn: (tx: typeof adapter) => Promise<unknown>) =>
      fn(adapter),
  },
}));
const { deleteSession } = await import("./sessions");
beforeEach(() => {
  status = undefined;
  waitingDeleted = false;
  sessionDeleted = false;
  deletionBlocked = false;
  sandboxState = null;
  provisioningRunId = null;
  locks.length = 0;
});

test("safe delete SQL scopes entire alternative predicate to exact requested user and session", async () => {
  expect(await deleteSession("owned-session")).toBe(true);
  expect(parameters).toEqual(["owned-session", "owned-user"]);
  expect(rendered).toContain(
    '"sessions"."id" = $1 and "sessions"."user_id" = $2 and "sessions"."sandbox_provisioning_run_id" is null and (COALESCE(',
  );
  expect(rendered).toContain(" <> 'boxd' or (COALESCE(");
  expect(rendered).toContain("->>'machineId'");
  expect(rendered).toContain("->>'machineName'");
  expect(locks).toEqual(["users", "sessions", "sandbox_admissions"]);
});
test("waiting admission removed before session deletion under same locks", async () => {
  status = "waiting";
  expect(await deleteSession("owned-session")).toBe(true);
  expect(waitingDeleted).toBe(true);
  expect(sessionDeleted).toBe(true);
});
test("reserved or uncertain identity prevents deletion without touching allocation", async () => {
  for (const active of ["reserved", "uncertain"] as const) {
    status = active;
    expect(await deleteSession("owned-session")).toBe(false);
    expect(waitingDeleted).toBe(false);
    expect(sessionDeleted).toBe(false);
  }
});

test("blocked deletion preserves waiting request for ongoing worker or retained disk", async () => {
  status = "waiting";
  deletionBlocked = true;
  expect(await deleteSession("owned-session")).toBe(false);
  expect(waitingDeleted).toBe(false);
  expect(sessionDeleted).toBe(false);
});

test.each([
  { type: "modal", volumeName: "persistent-volume" },
  { type: "modal", sandboxId: "retired-runtime" },
  {
    type: "modal",
    sandboxId: "retired-runtime",
    volumeName: "persistent-volume",
  },
  { type: "novita", sandboxId: "retired-runtime" },
  { type: "boxd", machineName: "retained-machine" },
  { type: "boxd", machineId: "retained-machine" },
])(
  "retained remote state %j prevents deletion without removing waiter",
  async (state) => {
    sandboxState = state;
    status = "waiting";
    expect(await deleteSession("owned-session")).toBe(false);
    expect(waitingDeleted).toBe(false);
    expect(sessionDeleted).toBe(false);
    expect(locks).toEqual(["users", "sessions"]);
  },
);

test.each([
  null,
  { type: "boxd" },
  { type: "modal" },
  { type: "modal", sandboxId: null, volumeName: "" },
  { type: "novita", sandboxId: "" },
  { type: "local", rootDir: "/tmp/local-test" },
])(
  "intentional deletion remains available for state without remote identity %j",
  async (state) => {
    sandboxState = state;
    status = "waiting";
    expect(await deleteSession("owned-session")).toBe(true);
    expect(waitingDeleted).toBe(true);
    expect(sessionDeleted).toBe(true);
  },
);

test("in-flight provisioner prevents deletion even without remote state", async () => {
  provisioningRunId = "provisioning-run";
  status = "waiting";
  expect(await deleteSession("owned-session")).toBe(false);
  expect(waitingDeleted).toBe(false);
  expect(sessionDeleted).toBe(false);
});

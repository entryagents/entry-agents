import { beforeEach, expect, mock, test } from "bun:test";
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
const adapter = {
  select: () => ({
    from: (table: PgTable) => ({
      where: (where: SQL) => {
        const name = getTableName(table);
        const eligiblePredicate =
          name === "sessions" &&
          dialect.sqlToQuery(where).sql.includes("sandbox_provisioning_run_id");
        const result =
          eligiblePredicate && deletionBlocked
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
      sessionDeleted = !deletionBlocked;
      return {
        returning: async () =>
          deletionBlocked ? [] : [{ id: "owned-session" }],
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

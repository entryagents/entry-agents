import { expect, mock, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const dialect = new PgDialect();
let rendered = "";
let parameters: unknown[] = [];
mock.module("./client", () => ({
  db: {
    delete: () => ({
      where: (where: SQL) => {
        const query = dialect.sqlToQuery(where);
        rendered = query.sql;
        parameters = query.params;
        return { returning: async () => [{ id: "owned-session" }] };
      },
    }),
  },
}));
const { deleteSession } = await import("./sessions");

test("safe delete SQL scopes the entire alternative predicate to exactly the requested session", async () => {
  expect(await deleteSession("owned-session")).toBe(true);
  expect(parameters).toEqual(["owned-session"]);
  // The provider alternatives must be grouped under the ID and
  // provisioning conditions, never an unparenthesized OR on the table.
  expect(rendered).toContain(
    '"sessions"."id" = $1 and "sessions"."sandbox_provisioning_run_id" is null and (COALESCE(',
  );
  expect(rendered).toContain(" <> 'boxd' or (COALESCE(");
  expect(rendered).toContain("->>'machineId'");
  expect(rendered).toContain("->>'machineName'");
});

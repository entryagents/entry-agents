import { beforeEach, expect, mock, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

const dialect = new PgDialect();
const queries: Array<{ sql: string; params: unknown[] }> = [];
const offsets: number[] = [];
const limits: number[] = [];

mock.module("./client", () => ({
  db: {
    select: (fields: Record<string, unknown>) => {
      const chain = Object.assign(
        Promise.resolve("count" in fields ? [{ count: 1 }] : []),
        {
          from: () => chain,
          leftJoin: () => chain,
          where: (where: SQL) => {
            queries.push(dialect.sqlToQuery(where));
            return chain;
          },
          groupBy: () => chain,
          orderBy: () => chain,
          offset: (offset: number) => {
            offsets.push(offset);
            return chain;
          },
          limit: (limit: number) => {
            limits.push(limit);
            return chain;
          },
        },
      );
      return chain;
    },
  },
}));

const { getSessionsWithUnreadByUserId, getArchivedSessionCountByUserId } =
  await import("./sessions");

beforeEach(() => {
  queries.length = 0;
  offsets.length = 0;
  limits.length = 0;
});

test("archived history and count use identical exact-owner and interactive scope before pagination", async () => {
  await getSessionsWithUnreadByUserId("owner-id", {
    status: "archived",
    excludeDesktop: true,
    limit: 50,
    offset: 50,
  });
  await getArchivedSessionCountByUserId("owner-id", { excludeDesktop: true });

  expect(queries[0].params).toEqual([
    "owner-id",
    "interactive",
    "desktop-%",
    "archived",
  ]);
  expect(queries[1].params).toEqual(queries[0].params);
  for (const query of queries) {
    expect(query.sql).toContain('"sessions"."user_id" =');
    expect(query.sql).toContain('"sessions"."kind" =');
    expect(query.sql).toContain('"sessions"."id" not like');
    expect(query.sql).toContain('"sessions"."status" =');
  }
  expect(offsets).toEqual([50]);
  expect(limits).toEqual([50]);
});

test("normal history cannot opt out of interactive kind even if an old caller passes includeAllKinds", async () => {
  const oldCallerOptions = { includeAllKinds: true, excludeDesktop: true };
  await getSessionsWithUnreadByUserId("owner-id", oldCallerOptions);
  await getSessionsWithUnreadByUserId("owner-id", {
    ...oldCallerOptions,
    status: "active",
  });
  await getArchivedSessionCountByUserId("owner-id", oldCallerOptions);

  expect(queries.map((query) => query.params)).toEqual([
    ["owner-id", "interactive", "desktop-%"],
    ["owner-id", "interactive", "desktop-%", "archived"],
    ["owner-id", "interactive", "desktop-%", "archived"],
  ]);
  expect(queries[1].sql).toContain('"sessions"."status" <>');
});

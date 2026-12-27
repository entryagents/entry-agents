import { beforeEach, expect, mock, test } from "bun:test";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

let actor: string | null;
let admin: boolean;
const fresh = new Date().toISOString();
const fixture = () => ({
  chats: [
    {
      id: "healthy-running",
      status: "running",
      activeStreamId: "active-stream",
      updatedAt: fresh,
    },
    {
      id: "healthy-queued",
      status: "queued",
      activeStreamId: null,
      updatedAt: fresh,
    },
    {
      id: "healthy-sleeping",
      status: "sleeping",
      activeStreamId: null,
      updatedAt: fresh,
    },
    {
      id: "healthy-resuming",
      status: "resuming",
      activeStreamId: null,
      updatedAt: fresh,
    },
    { id: "idle", status: "idle", activeStreamId: null, updatedAt: fresh },
  ],
  sessions: [{ id: "healthy-session", status: "running", updatedAt: fresh }],
  users: [{ id: "healthy-owner", activeBillingRunId: "active-run" }],
});
let rows: ReturnType<typeof fixture>;
const queries: Array<{ table: string; sql: string; params: unknown[] }> = [];
const dialect = new PgDialect();

mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => (actor ? { user: { id: actor } } : null),
}));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => admin }));
mock.module("@/lib/db/client", () => ({
  db: {
    update: (table: Table) => ({
      set: (patch: Record<string, unknown>) => ({
        where: (condition: SQL) => ({
          returning: async () => {
            const name = getTableName(table) as keyof typeof rows;
            const query = dialect.sqlToQuery(condition);
            queries.push({ table: name, sql: query.sql, params: query.params });
            // Only the exact historical predicate is modeled: reject any new SQL rather
            // than pretending arbitrary predicates select the same synthetic rows.
            const selected =
              name === "chats" &&
              query.sql ===
                '("chats"."active_stream_id" is not null or "chats"."status" in ($1, $2, $3, $4))'
                ? rows.chats.filter(
                    (row) =>
                      row.activeStreamId !== null ||
                      query.params.includes(row.status),
                  )
                : name === "sessions" &&
                    query.sql === '"sessions"."status" = $1'
                  ? rows.sessions.filter(
                      (row) => row.status === query.params[0],
                    )
                  : name === "users" &&
                      query.sql ===
                        '"users"."active_billing_run_id" is not null'
                    ? rows.users.filter(
                        (row) => row.activeBillingRunId !== null,
                      )
                    : (() => {
                        throw new Error(`Unexpected predicate ${query.sql}`);
                      })();
            for (const row of selected) Object.assign(row, patch);
            return selected.map((row) => ({ id: row.id }));
          },
        }),
      }),
    }),
  },
}));
const { POST } = await import("./route");
const request = (secret?: string) =>
  new Request("https://fixture.invalid/api/admin/reconcile-runs", {
    method: "POST",
    headers: secret ? { "x-audit-secret": secret } : {},
  });

beforeEach(() => {
  actor = "admin";
  admin = true;
  rows = fixture();
  queries.length = 0;
});

test("blanket reconciliation refuses authenticated admin without touching healthy work", async () => {
  const response = await POST(request());
  // Old route fails this combined assertion with its actual three compiled SQL
  // predicates and mutated fresh rows; the protected route never reaches DB.
  expect({ status: response.status, queries, rows }).toEqual({
    status: 409,
    queries: [],
    rows: fixture(),
  });
  expect(await response.json()).toMatchObject({
    error: expect.stringContaining("Blanket reconciliation disabled"),
  });
});

test("non-admin and missing session remain unauthorized with no writes", async () => {
  admin = false;
  expect((await POST(request())).status).toBe(401);
  actor = null;
  expect((await POST(request())).status).toBe(401);
  expect(queries).toEqual([]);
  expect(rows).toEqual(fixture());
});

test("authorized audit-secret callers also fail closed; incorrect secret is unauthorized", async () => {
  actor = null;
  admin = false;
  const previous = process.env.AUDIT_ROUTE_SECRET,
    previousLive = process.env.AUDIT_ROUTE_SECRET_LIVE;
  process.env.AUDIT_ROUTE_SECRET = "fixture-secret";
  process.env.AUDIT_ROUTE_SECRET_LIVE = "fixture-live-secret";
  try {
    expect((await POST(request("fixture-secret"))).status).toBe(409);
    expect((await POST(request("fixture-live-secret"))).status).toBe(409);
    expect((await POST(request("incorrect"))).status).toBe(401);
    expect(queries).toEqual([]);
    expect(rows).toEqual(fixture());
  } finally {
    if (previous === undefined) delete process.env.AUDIT_ROUTE_SECRET;
    else process.env.AUDIT_ROUTE_SECRET = previous;
    if (previousLive === undefined) delete process.env.AUDIT_ROUTE_SECRET_LIVE;
    else process.env.AUDIT_ROUTE_SECRET_LIVE = previousLive;
  }
});

import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../db/schema";

const port = Number(process.env.ENTRY_CREDIT_RECONCILIATION_TEST_PORT);

test.skipIf(!Number.isInteger(port) || port < 1 || port > 65535)(
  "actual prepareLots never charges an accounted expired grant twice",
  async () => {
    const database =
      "entry_lot_reconcile_" + crypto.randomUUID().replaceAll("-", "");
    const opts = {
      host: "127.0.0.1",
      port,
      user: "postgres",
      connect_timeout: 3,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const driver = postgres({ ...opts, database, onnotice: () => {} });
    let created = false;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      const migrations = join(import.meta.dirname, "../db/migrations");
      for (const file of (await readdir(migrations))
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort()) {
        for (const stmt of (
          await readFile(join(migrations, file), "utf8")
        ).split("--> statement-breakpoint"))
          if (stmt.trim()) await driver.unsafe(stmt);
      }
      const db = drizzle(driver, { schema });
      mock.module("server-only", () => ({}));
      const { prepareLots } = await import("./credit-lots");
      const now = new Date("2026-12-31T12:00:00Z");
      // Each fixture has 100 expired grant cents and 50 live purchased cents.
      // Balance differs because the ledger already accounted for some debits.
      const cases = [
        { balance: 50, expected: 50, expiry: 0 },
        { balance: 120, expected: 50, expiry: 70 },
        { balance: 10, expected: 10, expiry: 0 },
        { balance: -10, expected: -10, expiry: 0 },
        { balance: 150, expected: 50, expiry: 100 },
      ];
      for (const [i, fixture] of cases.entries()) {
        const user = "owner" + i;
        await driver`insert into users(id, username, plan, credit_balance_cents, plan_grant_balance_cents) values (${user}, ${user}, 'builder_monthly', ${fixture.balance}, 100)`;
        await driver`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at) values (${user + "-plan"},${user},'plan',100,100,${now.toISOString()}),(${user + "-paid"},${user},'purchased',50,50,${"2027-01-01T12:00:00Z"})`;
        const first = await db.transaction((tx) => prepareLots(tx, user, now));
        expect(first.balanceCents).toBe(fixture.expected);
        expect(first.expiredCents).toBe(fixture.expiry);
        const second = await db.transaction((tx) => prepareLots(tx, user, now));
        expect(second.balanceCents).toBe(fixture.expected);
        expect(second.expiredCents).toBe(0);
        const [state] =
          await driver`select credit_balance_cents, plan_grant_balance_cents from users where id=${user}`;
        expect(state?.credit_balance_cents).toBe(fixture.expected);
        expect(state?.plan_grant_balance_cents).toBe(0);
        const lots =
          await driver`select kind, remaining_cents from credit_lots where user_id=${user} order by kind`;
        expect(lots).toMatchObject([
          { kind: "plan", remaining_cents: 0 },
          { kind: "purchased", remaining_cents: Math.max(0, fixture.expected) },
        ]);
        const expiries =
          await driver`select amount_cents,balance_after_cents from credit_transactions where user_id=${user} and type='grant_expiry'`;
        expect(expiries).toMatchObject(
          fixture.expiry
            ? [
                {
                  amount_cents: -fixture.expiry,
                  balance_after_cents: fixture.expected,
                },
              ]
            : [],
        );
      }
    } finally {
      await driver.end();
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end();
    }
  },
);

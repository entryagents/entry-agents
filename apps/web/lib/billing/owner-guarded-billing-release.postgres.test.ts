import { expect, mock, test } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

const rawPort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const port = rawPort && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;

test.skipIf(!(port > 0 && port <= 65535))(
  "actual billing release never clears the competing owner's lease",
  async () => {
    const database = `entry_billing_release_${crypto.randomUUID().replaceAll("-", "")}`;
    const user = process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres";
    const options = { host: "127.0.0.1", port, user, connect_timeout: 3 };
    const admin = postgres({ ...options, database: "postgres" });
    let local: ReturnType<typeof postgres> | undefined;
    let created = false;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      local = postgres({ ...options, database });
      await local`create table users (id text primary key, active_billing_run_id text, active_billing_run_claimed_at timestamp)`;
      await local`insert into users(id,active_billing_run_id,active_billing_run_claimed_at) values ('fixture-user','winning-run',now()),('other-user','losing-run',now())`;
      const fixtureDb = drizzle(local);
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db: fixtureDb }));
      const { releaseUserBillingTurn } = await import("./credit-ledger");
      await releaseUserBillingTurn("fixture-user", "losing-run");
      const first = await local`select * from users order by id`;
      expect(first[0]?.active_billing_run_id).toBe("winning-run");
      expect(first[0]?.active_billing_run_claimed_at).not.toBeNull();
      expect(first[1]?.active_billing_run_id).toBe("losing-run");
      await releaseUserBillingTurn("fixture-user", "winning-run");
      const second = await local`select * from users order by id`;
      expect(second[0]?.active_billing_run_id).toBeNull();
      expect(second[0]?.active_billing_run_claimed_at).toBeNull();
      expect(second[1]?.active_billing_run_id).toBe("losing-run");
    } finally {
      await local?.end();
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end();
    }
  },
);

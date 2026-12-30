import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../db/schema";

const rawPort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const parsed = rawPort && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
const port = parsed > 0 && parsed <= 65535 ? parsed : 0;
const user = process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres";

test.skipIf(!port)(
  "legacy language, direct and sandbox debits cannot spend active shared capacity",
  async () => {
    const database = `entry_legacy_fence_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = { host: "127.0.0.1", port, user, max: 8, connect_timeout: 3 };
    const admin = postgres({ ...opts, database: "postgres" });
    const clients: ReturnType<typeof postgres>[] = [];
    const originalFetch = globalThis.fetch;
    let created = false;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      const driver = postgres({ ...opts, database });
      const observer = postgres({ ...opts, database });
      clients.push(driver, observer);
      const migrations = join(import.meta.dirname, "../db/migrations");
      for (const filename of (await readdir(migrations))
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort()) {
        for (const stmt of (
          await readFile(join(migrations, filename), "utf8")
        ).split("--> statement-breakpoint")) {
          if (stmt.trim()) await observer.unsafe(stmt);
        }
      }
      const db = drizzle(driver, { schema });
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db }));
      mock.module("./credit-alerts", () => ({
        maybeNotifyCreditUsageStage: async () => {},
      }));
      globalThis.fetch = Object.assign(
        async () => {
          throw new Error("Network prohibited in local fixture");
        },
        { preconnect: () => {} },
      );
      const authority = await import("./shared-credit-hold-authority");
      expect(authority.sharedCreditHoldAuthorityReady()).toBe(false);
      // Fixture-only activation seam, not a production feature flag.
      let coordinated = false;
      mock.module("./shared-credit-hold-authority", () => ({
        ...authority,
        sharedCreditHoldAuthorityReady: () => coordinated,
      }));
      const { recordBillableUsage, debitUsage, debitAccountAdmin } =
        await import("./credit-ledger");
      const { reconcileSandboxOverflowCharge } =
        await import("./sandbox-overflow-ledger");
      const owners = ["image", "other", "legacy", "unknown"];
      for (const owner of owners) {
        await observer`insert into users(id,username,plan,credit_balance_cents,plan_grant_balance_cents,billing_cycle_anchor) values(${owner},${owner},'builder_monthly',10,0,now())`;
        await observer`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at) values(${owner + "-lot"},${owner},'purchased',10,10,now()+interval '20 days')`;
      }
      const legacy = (owner: string, reference: string, usd = 0.02) =>
        recordBillableUsage(owner, usd, {
          billingReference: reference,
          modelId: "fixture-language",
          modelCreditQuote: "1",
        });
      const scope = (owner: string) => ({
        owner,
        attempt: "a".repeat(64),
        producer: "image" as const,
        model: "fixture-image",
        tariff: "b".repeat(64),
      });
      const snapshot = async (owner: string) => {
        const [row] =
          await observer`select credit_balance_cents as balance,billing_accrued_micros as carry,
        (select sum(remaining_cents)::int from credit_lots where user_id=${owner}) as lots,
        (select count(*)::int from billing_usage_events where user_id=${owner}) as journal,
        (select count(*)::int from credit_transactions where user_id=${owner} and amount_cents<0) as debits
        from users where id=${owner}`;
        return row;
      };
      const sandbox = (owner: string) =>
        reconcileSandboxOverflowCharge({
          userId: owner,
          sessionId: "synthetic-sandbox",
          planId: "builder_monthly",
          elapsedSeconds: 3600,
          priorWeightedSecondsInCycle: 1000000,
          sandboxSize: "1x4",
        });

      // Legacy path is unchanged until shared authority is genuinely ready.
      expect(await legacy("legacy", "unrelated:legacy")).toMatchObject({
        chargedCents: 2,
      });
      expect(await legacy("image", "completed:prior", 0.01)).toMatchObject({
        chargedCents: 1,
      });
      expect(
        (await authority.reserveStagedCredit(scope("image"), 80000)).outcome,
      ).toBe("reserved");
      expect(
        (await authority.reserveStagedCredit(scope("unknown"), 100000)).outcome,
      ).toBe("reserved");
      expect(
        (await authority.transitionStagedCredit(scope("unknown"), "dispatch"))
          .outcome,
      ).toBe("dispatch_once");
      expect(
        (await authority.transitionStagedCredit(scope("unknown"), "unknown"))
          .outcome,
      ).toBe("unknown");
      coordinated = true;
      const baseline = await snapshot("image");
      expect(baseline).toEqual({
        balance: 9,
        carry: 0,
        lots: 9,
        journal: 1,
        debits: 1,
      });
      // Duplicate reconciliation cannot charge again even while a hold is active.
      expect(await legacy("image", "completed:prior", 0.01)).toMatchObject({
        duplicate: true,
        chargedCents: 0,
      });
      // Include sub-cent usage (no whole-cent debit) and every distinct
      // wallet writer, concurrently. All must reject, not forgive the cost.
      const actions = [
        () => legacy("image", "different:main-step"),
        () => legacy("image", "compaction:unrelated", 0.0001),
        () => debitUsage("image", 2),
        () => debitAccountAdmin("image", 2),
        () => sandbox("image"),
      ];
      const outcomes = await Promise.allSettled(
        Array.from({ length: 20 }, (_, index) =>
          actions[index % actions.length]!(),
        ),
      );
      for (const result of outcomes) {
        expect(result.status).toBe("rejected");
        if (result.status === "rejected")
          expect(String(result.reason)).toContain(
            "Legacy debit requires shared capacity reconciliation",
          );
      }
      expect(await snapshot("image")).toEqual(baseline);
      await expect(
        legacy("unknown", "unrelated:after-timeout"),
      ).rejects.toThrow("Legacy debit requires shared capacity reconciliation");
      expect(await snapshot("unknown")).toEqual({
        balance: 10,
        carry: 0,
        lots: 10,
        journal: 0,
        debits: 0,
      });
      // A different owner is not blocked.
      expect(await legacy("other", "unrelated:other")).toMatchObject({
        chargedCents: 2,
      });
      expect((await sandbox("other")).overflowChargeCents).toBeGreaterThan(0);
      // Verified settlement may proceed through the reservation authority.
      expect(
        (await authority.transitionStagedCredit(scope("image"), "dispatch"))
          .outcome,
      ).toBe("dispatch_once");
      expect(
        await authority.settleStagedCredit(scope("image"), {
          key: "c".repeat(64),
          digest: "d".repeat(64),
          billedMicros: 20000,
        }),
      ).toMatchObject({ outcome: "settled", chargedCents: 2 });
      expect(await legacy("image", "during-hold:reconciled")).toMatchObject({
        chargedCents: 2,
        duplicate: false,
      });
      expect(await snapshot("image")).toEqual({
        balance: 5,
        carry: 0,
        lots: 5,
        journal: 3,
        debits: 3,
      });
      coordinated = false;
      expect(authority.sharedCreditHoldAuthorityReady()).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      for (const client of clients) await client.end();
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end();
      mock.restore();
    }
  },
  30000,
);

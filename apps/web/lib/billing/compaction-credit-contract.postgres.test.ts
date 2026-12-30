import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../db/schema";

const rawPort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const parsed = rawPort && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
const port = parsed > 0 && parsed <= 65535 ? parsed : 0;
const user = process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres";
const migrations = join(
  dirname(fileURLToPath(import.meta.url)),
  "../db/migrations",
);

test.skipIf(!port)(
  "actual credit ledger: per-reference debit idempotency is not an admission reservation or complete settlement receipt",
  async () => {
    const database = `entry_continuity_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = {
      host: "127.0.0.1",
      port,
      user,
      max: 4,
      connect_timeout: 3,
      idle_timeout: 0,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const originalFetch = globalThis.fetch;
    const clients: ReturnType<typeof postgres>[] = [];
    let created = false;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      const sql = postgres({ ...opts, database });
      const observer = postgres({ ...opts, database });
      clients.push(sql, observer);
      for (const name of (await readdir(migrations))
        .filter(
          (n) => /^\d{4}_.*\.sql$/.test(n) && Number(n.slice(0, 4)) <= 106,
        )
        .sort())
        for (const stmt of (
          await readFile(join(migrations, name), "utf8")
        ).split("--> statement-breakpoint"))
          if (stmt.trim()) await observer.unsafe(stmt);
      await observer`insert into users(id,username,plan,credit_balance_cents,plan_grant_balance_cents,billing_cycle_anchor) values ('fixture-race','race','builder_monthly',1,1,now()),('fixture-usage','usage','builder_monthly',10,10,now())`;
      const db = drizzle(sql, { schema });
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db }));
      mock.module("./credit-alerts", () => ({
        maybeNotifyCreditUsageStage: async () => {},
      }));
      globalThis.fetch = (async () => {
        throw new Error("Unexpected network in disposable billing fixture");
      }) as unknown as typeof fetch;
      const {
        downgradeToFreeOnSubscriptionEnd,
        enforcePlanExpiry,
        getUserBillingState,
        getUserBillingReceipt,
        getUserCreditBreakdown,
        getUsageWindowTotals,
        getUsageWindowTotalsForBillingDisplay,
        recordBillableUsage,
      } = await import("./credit-ledger");
      // Actual expiry reconciliation, not a mock of the effective plan:
      // explicit expired plan lot and valid purchased lot in the same account.
      await observer`insert into users(id,username,plan,credit_balance_cents,plan_grant_balance_cents,billing_cycle_anchor,is_admin) values ('fixture-expired','expired','builder_monthly',15,10,now()-interval '60 days',false),('fixture-admin','admin','builder_monthly',5,0,now()-interval '60 days',true)`;
      await observer`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at) values ('fixture-plan-lot','fixture-expired','plan',10,10,now()-interval '1 day'),('fixture-purchase-lot','fixture-expired','purchased',5,5,now()+interval '30 days'),('fixture-admin-purchase','fixture-admin','purchased',5,5,now()+interval '30 days')`;
      const expired = await enforcePlanExpiry("fixture-expired");
      expect(expired?.plan).toBe("free");
      expect(expired?.creditBalanceCents).toBe(5);
      expect(expired?.billingCycleAnchor).toBeNull();
      const expiryBreakdown = await getUserCreditBreakdown("fixture-expired");
      expect(expiryBreakdown.planCreditCents).toBe(0);
      expect(expiryBreakdown.purchasedCreditCents).toBe(5);
      const adminState = await enforcePlanExpiry("fixture-admin", {
        isAdmin: true,
      });
      expect(adminState?.plan).toBe("builder_monthly");
      expect(adminState?.creditBalanceCents).toBe(5);
      const [expiryLedger] =
        await observer`select count(*)::int as n,sum(amount_cents)::int as cents from credit_transactions where user_id='fixture-expired' and type='grant_expiry'`;
      expect(expiryLedger).toEqual({ n: 1, cents: -10 });
      // A replacement pass commits after the stale expiry read but before the
      // expiry transaction obtains the owner lock. Never downgrade the new pass.
      await observer`insert into users(id,username,plan,credit_balance_cents,plan_grant_balance_cents,billing_cycle_anchor) values ('fixture-replacement','replacement','builder_monthly',10,10,now()-interval '60 days')`;
      let expiryRead: ReturnType<typeof getUserBillingState> | undefined;
      await observer.begin(async (tx) => {
        await tx`update users set billing_cycle_anchor=now(),credit_balance_cents=20,plan_grant_balance_cents=20 where id='fixture-replacement'`;
        expiryRead = getUserBillingState("fixture-replacement");
        // Wait for the competing query to be blocked by the owner row lock,
        // rather than guessing that an arbitrary sleep starts the race.
        const deadline = Date.now() + 3000;
        let blocked = false;
        while (Date.now() < deadline) {
          await tx`select pg_stat_clear_snapshot()`;
          const [activity] =
            await tx`select exists(select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock') as blocked`;
          if (activity?.blocked) {
            blocked = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(blocked).toBe(true);
      });
      const replacement = await expiryRead;
      expect(replacement?.plan).toBe("builder_monthly");
      expect(replacement?.creditBalanceCents).toBe(20);
      expect(replacement?.planGrantBalanceCents).toBe(20);
      const [replacementLedger] =
        await observer`select count(*)::int as n from credit_transactions where user_id='fixture-replacement' and type='grant_expiry'`;
      expect(replacementLedger?.n).toBe(0);

      // A deleted webhook for an old subscription races a replacement
      // collection. Its status and grant cannot overwrite the replacement.
      await observer`insert into users(id,username,plan,credit_balance_cents,plan_grant_balance_cents,billing_cycle_anchor,billing_subscription_code,billing_customer_code,subscription_status) values ('fixture-webhook','webhook','builder_monthly',10,10,now(),'sub-old','customer-old','active')`;
      let deletion:
        | ReturnType<typeof downgradeToFreeOnSubscriptionEnd>
        | undefined;
      await observer.begin(async (tx) => {
        await tx`update users set billing_subscription_code='sub-new',credit_balance_cents=20,plan_grant_balance_cents=20 where id='fixture-webhook'`;
        deletion = downgradeToFreeOnSubscriptionEnd("customer-old", "sub-old", {
          markCanceled: true,
        });
        const deadline = Date.now() + 3000;
        let blocked = false;
        while (Date.now() < deadline) {
          await tx`select pg_stat_clear_snapshot()`;
          const [activity] =
            await tx`select exists(select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock') as blocked`;
          if (activity?.blocked) {
            blocked = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(blocked).toBe(true);
      });
      expect((await deletion)?.downgraded).toBe(false);
      const [webhookUser] =
        await observer`select plan,billing_subscription_code,credit_balance_cents,plan_grant_balance_cents,subscription_status from users where id='fixture-webhook'`;
      expect(webhookUser).toEqual({
        plan: "builder_monthly",
        billing_subscription_code: "sub-new",
        credit_balance_cents: 20,
        plan_grant_balance_cents: 20,
        subscription_status: "active",
      });
      // Matching event expires only the plan grant, and status commits with it.
      const canceled = await downgradeToFreeOnSubscriptionEnd(
        "customer-old",
        "sub-new",
        { markCanceled: true },
      );
      expect(canceled.downgraded).toBe(true);
      const [canceledUser] =
        await observer`select plan,plan_grant_balance_cents,credit_balance_cents,subscription_status from users where id='fixture-webhook'`;
      expect(canceledUser).toEqual({
        plan: "free",
        plan_grant_balance_cents: 0,
        credit_balance_cents: 0,
        subscription_status: "canceled",
      });
      expect(
        (await downgradeToFreeOnSubscriptionEnd("customer-old", "sub-new"))
          .downgraded,
      ).toBe(false);

      // Display reads must see either the whole old wallet or the whole
      // replacement pass. Hold the collection owner lock while the actual
      // receipt reader starts; it must wait and read all new fields together.
      await observer`insert into users(id,username,plan,credit_balance_cents,plan_grant_balance_cents,billing_cycle_anchor,is_admin) values ('fixture-receipt','receipt','free',2,0,null,false),('fixture-receipt-expired','receipt-expired','builder_monthly',15,10,now()-interval '60 days',false)`;
      await observer`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at) values ('fixture-receipt-existing','fixture-receipt','purchased',2,2,now()+interval '30 days'),('fixture-receipt-expired-plan','fixture-receipt-expired','plan',10,10,now()+interval '30 days'),('fixture-receipt-expired-topup','fixture-receipt-expired','purchased',5,5,now()+interval '30 days')`;
      const oldReceipt = await getUserBillingReceipt("fixture-receipt");
      expect(oldReceipt?.plan).toBe("free");
      expect(oldReceipt?.creditBalanceCents).toBe(2);
      expect(oldReceipt?.breakdown.planCreditCents).toBe(0);
      let pendingReceipt: ReturnType<typeof getUserBillingReceipt> | undefined;
      await observer.begin(async (tx) => {
        await tx`update users set plan='builder_monthly',credit_balance_cents=1002,plan_grant_balance_cents=1000,billing_cycle_anchor=now(),subscription_status='active' where id='fixture-receipt'`;
        await tx`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at) values ('fixture-receipt-new-plan','fixture-receipt','plan',1000,1000,now()+interval '30 days')`;
        pendingReceipt = getUserBillingReceipt("fixture-receipt");
        const deadline = Date.now() + 3000;
        let blocked = false;
        while (Date.now() < deadline) {
          await tx`select pg_stat_clear_snapshot()`;
          const [activity] =
            await tx`select exists(select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock') as blocked`;
          if (activity?.blocked) {
            blocked = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(blocked).toBe(true);
      });
      const receipt = await pendingReceipt;
      expect(receipt?.plan).toBe("builder_monthly");
      expect(receipt?.creditBalanceCents).toBe(1002);
      expect(receipt?.breakdown.totalBalanceCents).toBe(1002);
      expect(receipt?.breakdown.planCreditCents).toBe(1000);
      expect(receipt?.breakdown.purchasedCreditCents).toBe(2);
      expect(receipt?.subscriptionStatus).toBe("active");
      expect(receipt?.billingCycleAnchor).toBeInstanceOf(Date);
      // A receipt sampled before a collection keeps that pass's usage
      // boundaries even if the current row now belongs to a new pass.
      await observer`insert into credit_transactions(id,user_id,type,amount_cents,balance_after_cents,created_at) values ('fixture-receipt-prior-usage','fixture-receipt','usage_debit',-7,0,now()-interval '12 hours')`;
      const currentUsageWindows = await getUsageWindowTotals("fixture-receipt");
      expect(currentUsageWindows.last30DaysCents).toBe(0);
      const priorUsageWindows = await getUsageWindowTotalsForBillingDisplay(
        "fixture-receipt",
        { plan: "entry", billingCycleAnchor: new Date(Date.now() - 86400000) },
      );
      expect(priorUsageWindows.last30DaysCents).toBe(7);
      const endedReceipt = await getUserBillingReceipt(
        "fixture-receipt-expired",
      );
      expect(endedReceipt?.plan).toBe("free");
      expect(endedReceipt?.billingCycleAnchor).toBeNull();
      expect(endedReceipt?.breakdown.planCreditCents).toBe(0);
      expect(endedReceipt?.breakdown.purchasedCreditCents).toBe(5);
      expect(endedReceipt?.creditBalanceCents).toBe(5);
      const adminReceipt = await getUserBillingReceipt("fixture-admin");
      expect(adminReceipt?.isAdmin).toBe(true);
      expect(adminReceipt?.plan).toBe("builder_monthly");
      expect(adminReceipt?.creditBalanceCents).toBe(5);
      expect(await getUserBillingReceipt("missing-fixture")).toBeNull();

      // Posted monthly debits report only the authenticated owner's UTC
      // calendar month; grants and prior/next month rows are not usage.
      await observer`insert into credit_transactions(id,user_id,type,amount_cents,balance_after_cents,created_at) values
        ('fixture-month-usage','fixture-replacement','usage_debit',-5,15,'2026-12-01T00:00:00Z'),
        ('fixture-month-overflow','fixture-replacement','sandbox_overflow',-2,13,'2026-12-31T23:59:59Z'),
        ('fixture-month-grant','fixture-replacement','subscription_grant',50,63,'2026-12-02T00:00:00Z'),
        ('fixture-previous-month','fixture-replacement','usage_debit',-99,1,'2026-11-30T23:59:59Z'),
        ('fixture-next-month','fixture-replacement','usage_debit',-99,1,'2027-01-01T00:00:00Z'),
        ('fixture-other-owner','fixture-admin','usage_debit',-99,1,'2026-12-02T00:00:00Z')`;
      const { getMonthlyCreditReport } = await import("./monthly-report");
      const monthly = await getMonthlyCreditReport(
        "fixture-replacement",
        new Date("2026-12-27T00:00:00Z"),
      );
      expect(monthly.modelDebitCents).toBe(5);
      expect(monthly.sandboxDebitCents).toBe(2);
      expect(monthly.start).toBe("2026-12-01T00:00:00.000Z");
      expect(monthly.end).toBe("2027-01-01T00:00:00.000Z");

      // Both admission snapshots are real and each reports 1 cent available.
      const [firstAdmission, secondAdmission] = await Promise.all([
        getUserBillingState("fixture-race"),
        getUserBillingState("fixture-race"),
      ]);
      expect(firstAdmission?.creditBalanceCents).toBe(1);
      expect(secondAdmission?.creditBalanceCents).toBe(1);
      // Two already completed synthetic model effects settle via the actual
      // serialized ledger. It charges both accurately, but cannot prevent their
      // earlier admission against the same cent.
      const results = await Promise.all([
        recordBillableUsage("fixture-race", 0.01, {
          billingReference: "normal-step",
        }),
        recordBillableUsage("fixture-race", 0.01, {
          billingReference: "manual-compaction",
        }),
      ]);
      expect(results.map((r) => r.chargedCents)).toEqual([1, 1]);
      expect(results.map((r) => r.duplicate)).toEqual([false, false]);
      expect(
        (await getUserBillingState("fixture-race"))?.creditBalanceCents,
      ).toBe(-1);
      const [raceRows] =
        await observer`select count(*)::int as events,sum(cost_micros)::int as micros from billing_usage_events where user_id='fixture-race'`;
      expect(raceRows).toEqual({ events: 2, micros: 20000 });
      const [raceDebits] =
        await observer`select count(*)::int as debits,sum(amount_cents)::int as cents from credit_transactions where user_id='fixture-race' and type='usage_debit'`;
      expect(raceDebits).toEqual({ debits: 2, cents: -2 });
      const first = await recordBillableUsage("fixture-usage", 0.004, {
        billingReference: "attempt/epoch/known",
      });
      expect(first.chargedCents).toBe(0);
      expect(first.duplicate).toBe(false);
      const exact = await recordBillableUsage("fixture-usage", 0.004, {
        billingReference: "attempt/epoch/known",
      });
      expect(exact.duplicate).toBe(true);
      const mismatch = await recordBillableUsage("fixture-usage", 0.02, {
        billingReference: "attempt/epoch/known",
      });
      expect(mismatch.duplicate).toBe(true);
      expect(mismatch.chargedCents).toBe(0);
      const [known] =
        await observer`select cost_micros from billing_usage_events where user_id='fixture-usage' and reference='attempt/epoch/known'`;
      expect(known?.cost_micros).toBe(4000);
      const zero = await recordBillableUsage("fixture-usage", 0, {
        billingReference: "attempt/epoch/zero",
      });
      expect(zero.chargedCents).toBe(0);
      expect(zero.duplicate).toBe(false);
      const [absent] =
        await observer`select count(*)::int as events from billing_usage_events where user_id='fixture-usage' and reference='attempt/epoch/zero'`;
      expect(absent?.events).toBe(0);
      // A genuine sub-cent usage event is not equivalent to a known zero-cost
      // receipt; its carry participates in the next actual debit.
      const next = await recordBillableUsage("fixture-usage", 0.006, {
        billingReference: "attempt/epoch/next",
      });
      expect(next.chargedCents).toBe(1);
      expect(next.balanceCents).toBe(9);
      const [carry] =
        await observer`select billing_accrued_micros as carry,credit_balance_cents as balance from users where id='fixture-usage'`;
      expect(carry).toEqual({ carry: 0, balance: 9 });
      // Modern replay has an immutable quoted tariff and exact rounded
      // micro-cents/model. Keep the no-quote compatibility behavior above.
      await observer`insert into users(id,username,plan,credit_balance_cents,plan_grant_balance_cents,billing_cycle_anchor) values ('fixture-quoted','quoted','builder_monthly',10,5,now())`;
      await observer`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at) values ('fixture-quoted-plan','fixture-quoted','plan',5,5,now()+interval '1 day'),('fixture-quoted-purchase','fixture-quoted','purchased',5,5,now()+interval '20 days')`;
      const quoted = (
        usd: number,
        modelId = "fixture-model",
        billingReference = "wrun_fixture:main-step:1:midstream",
      ) =>
        recordBillableUsage("fixture-quoted", usd, {
          modelId,
          modelCreditQuote: "0.5",
          billingReference,
        });
      const attempts = await Promise.all(
        Array.from({ length: 10 }, () => quoted(0.002)),
      );
      expect(attempts.filter((r) => !r.duplicate)).toHaveLength(1);
      expect(attempts.filter((r) => r.duplicate)).toHaveLength(9);
      expect(await quoted(0.00200000001)).toMatchObject({
        duplicate: true,
        chargedCents: 0,
      });
      const conflicts = await Promise.allSettled(
        Array.from({ length: 20 }, (_, i) =>
          i % 2 === 0 ? quoted(0.003) : quoted(0.002, "other-model"),
        ),
      );
      expect(
        conflicts.every(
          (r) =>
            r.status === "rejected" &&
            String(r.reason).includes(
              "Quoted usage debit requires receipt reconciliation",
            ),
        ),
      ).toBe(true);
      const [beforeExpiry] =
        await observer`select credit_balance_cents balance,billing_accrued_micros carry,(select count(*)::int from billing_usage_events where user_id='fixture-quoted') journal from users where id='fixture-quoted'`;
      expect(beforeExpiry).toEqual({ balance: 10, carry: 4000, journal: 1 });
      // Real expiry: paid pass credits disappear, purchased lots survive.
      await observer`update users set billing_cycle_anchor=now()-interval '60 days' where id='fixture-quoted'`;
      await observer`update credit_lots set expires_at=now()-interval '1 day' where id='fixture-quoted-plan'`;
      expect((await enforcePlanExpiry("fixture-quoted"))?.plan).toBe("free");
      expect(await quoted(0.002)).toMatchObject({
        duplicate: true,
        chargedCents: 0,
        balanceCents: 5,
      });
      await expect(quoted(0.003)).rejects.toThrow(
        "Quoted usage debit requires receipt reconciliation",
      );
      // Actual final residual uses a different reference, and delayed
      // immutable tariff stays the same even after the one-time pass expires.
      expect(
        await quoted(0.003, "fixture-model", "wrun_fixture:main-step:1:final"),
      ).toMatchObject({ duplicate: false, chargedCents: 1, balanceCents: 4 });
      const [afterExpiry] =
        await observer`select credit_balance_cents balance,billing_accrued_micros carry,(select count(*)::int from billing_usage_events where user_id='fixture-quoted') journal from users where id='fixture-quoted'`;
      expect(afterExpiry).toEqual({ balance: 4, carry: 0, journal: 2 });
      const stored = Array.from(
        await observer`select reference,cost_micros,model_id from billing_usage_events where user_id='fixture-quoted' order by reference`,
      );
      expect(stored).toEqual([
        {
          reference: "wrun_fixture:main-step:1:final",
          cost_micros: 6000,
          model_id: "fixture-model",
        },
        {
          reference: "wrun_fixture:main-step:1:midstream",
          cost_micros: 4000,
          model_id: "fixture-model",
        },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      await Promise.allSettled(clients.map((c) => c.end({ timeout: 2 })));
      if (created) await admin`drop database ${admin(database)} with (force)`;
      await admin.end({ timeout: 2 });
    }
  },
  60000,
);

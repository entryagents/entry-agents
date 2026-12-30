import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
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

async function expectSqlRejection(
  action: () => PromiseLike<unknown>,
  message?: string,
) {
  let caught: unknown;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  if (message) expect((caught as Error).message).toContain(message);
}
test.skipIf(!port)(
  "actual local Postgres shared holds: concurrent admission, original FEFO, unknown and settlement idempotence",
  async () => {
    const database = `entry_shared_hold_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = {
      host: "127.0.0.1",
      port,
      user,
      max: 6,
      connect_timeout: 3,
      idle_timeout: 0,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const clients: ReturnType<typeof postgres>[] = [];
    let created = false;
    const originalFetch = globalThis.fetch;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      const sql = postgres({ ...opts, database });
      const observer = postgres({ ...opts, database });
      clients.push(sql, observer);
      for (const name of (await readdir(migrations))
        .filter(
          (n) => /^\d{4}_.*\.sql$/.test(n) && Number(n.slice(0, 4)) <= 109,
        )
        .sort()) {
        for (const stmt of (
          await readFile(join(migrations, name), "utf8")
        ).split("--> statement-breakpoint")) {
          if (stmt.trim()) await observer.unsafe(stmt);
        }
      }
      // Actual 0110, including predecessor 0108/0109 exact migrations.
      await observer`insert into users(id,username,plan,credit_balance_cents,plan_grant_balance_cents,billing_accrued_micros,billing_cycle_anchor) values ('migration-preserve','migration-preserve','builder_monthly',4,2,1234,now())`;
      await observer`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at) values ('migration-plan','migration-preserve','plan',2,2,now()+interval '1 day'),('migration-purchase','migration-preserve','purchased',2,2,now()+interval '20 days')`;
      const migration = await readFile(
        join(migrations, "0110_shared_credit_authority.sql"),
        "utf8",
      );
      await observer.unsafe(
        "create table public.credit_operation_holds (wrong int)",
      );
      await expectSqlRejection(
        () => observer.unsafe(migration),
        "partial schema",
      );
      const [partial] =
        await observer`select to_regclass('public.credit_operation_hold_lots') is null as missing,to_regclass('public.credit_lots_id_owner_idx') is null as no_index`;
      expect(partial).toEqual({ missing: true, no_index: true });
      await observer.unsafe("drop table public.credit_operation_holds");
      await observer.unsafe(
        "create unique index credit_lots_id_owner_idx on public.credit_lots(id)",
      );
      await expectSqlRejection(
        () => observer.unsafe(migration),
        "partial schema",
      );
      await observer.unsafe("drop index public.credit_lots_id_owner_idx");
      // An unrelated conflicting relation name fails *inside* fresh DDL.
      // Entire block must roll back; legacy reconciler must not ignore 42P07.
      await observer.unsafe(
        "create index credit_operation_holds_owner_state_idx on public.users(id)",
      );
      await expectSqlRejection(
        () => observer.unsafe(migration),
        "unexpected DDL conflict",
      );
      const [rolledBack] =
        await observer`select to_regclass('public.credit_operation_holds') is null as no_holds,to_regclass('public.credit_operation_hold_lots') is null as no_lots,to_regclass('public.credit_lots_id_owner_idx') is null as no_index`;
      expect(rolledBack).toEqual({
        no_holds: true,
        no_lots: true,
        no_index: true,
      });
      await observer.unsafe(
        "drop index public.credit_operation_holds_owner_state_idx",
      );

      await observer.unsafe(migration);
      await observer.unsafe(migration);
      const [preserved] =
        await observer`select credit_balance_cents balance,plan_grant_balance_cents pool,billing_accrued_micros carry from users where id='migration-preserve'`;
      expect(preserved).toEqual({ balance: 4, pool: 2, carry: 1234 });
      expect(
        Array.from(
          await observer`select kind,remaining_cents cents from credit_lots where user_id='migration-preserve' order by kind`,
        ),
      ).toEqual([
        { kind: "plan", cents: 2 },
        { kind: "purchased", cents: 2 },
      ]);
      const db = drizzle(sql, { schema });
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db }));
      mock.module("./credit-alerts", () => ({
        maybeNotifyCreditUsageStage: async () => {},
      }));
      globalThis.fetch = (async () => {
        throw new Error("Unexpected network in disposable hold fixture");
      }) as unknown as typeof fetch;
      const {
        reserveStagedCredit,
        transitionStagedCredit,
        settleStagedCredit,
        sharedCreditHoldAuthorityReady,
        getRuntimeSharedCreditHoldAuthority,
      } = await import("./shared-credit-hold-authority");
      expect(sharedCreditHoldAuthorityReady()).toBe(false);
      expect(getRuntimeSharedCreditHoldAuthority()).toBeNull();
      const { recordBillableUsage } = await import("./credit-ledger");
      const scope = (
        owner: string,
        attempt = "first",
        producer: "image" | "language" | "sandbox" = "image",
      ) => ({
        owner,
        attempt,
        producer,
        model: "fixture",
        tariff: "a".repeat(64),
      });
      const receipt = (key: string, billedMicros: number) => ({
        key: createHash("sha256").update(key).digest("hex"),
        digest: "b".repeat(64),
        billedMicros,
      });
      for (const id of [
        "race",
        "mixed",
        "expiry",
        "bypass",
        "zero",
        "cancel",
        "bound",
        "cross-a",
        "cross-b",
        "dispatch-expired",
        "dispatch-consumed",
        "dispatch-blocked",
        "dispatch-carry",
        "subcent-expired",
        "subcent-consumed",
        "subcent-carry-capacity",
        "zero-expired",
        "dispatch-missing",
        "subcent-changed",
        "settlement-other",
        "lock-admission",
        "lock-dispatch",
      ]) {
        const cents = [
          "mixed",
          "expiry",
          "dispatch-expired",
          "dispatch-blocked",
          "subcent-expired",
          "subcent-consumed",
          "zero-expired",
          "subcent-changed",
        ].includes(id)
          ? 3
          : id === "settlement-other"
            ? 2
            : 1;
        await observer`insert into users(id,username,plan,credit_balance_cents,plan_grant_balance_cents,billing_cycle_anchor) values (${id},${id},'builder_monthly',${cents},1,now())`;
        await observer`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at) values (${id + "-plan"},${id},'plan',1,1,now()+interval '1 day')`;
        if (cents > 1)
          await observer`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at) values (${id + "-purchase"},${id},'purchased',${cents - 1},${cents - 1},now()+interval '20 days')`;
      }
      const contenders = [
        scope("race", "a", "image"),
        scope("race", "b", "language"),
        scope("race", "c", "sandbox"),
      ];
      const outcomes = await Promise.all(
        contenders.map((x) => reserveStagedCredit(x, 10000)),
      );
      expect(outcomes.map((x) => x.outcome).sort()).toEqual([
        "insufficient",
        "insufficient",
        "reserved",
      ]);
      const winner =
        contenders[outcomes.findIndex((x) => x.outcome === "reserved")]!;
      const [held] =
        await observer`select id from credit_operation_holds where owner='race'`;
      // Direct SQL cannot cross owner even if a buggy internal caller attempted it.
      await expectSqlRejection(
        () =>
          observer`insert into credit_operation_hold_lots(hold_id,owner,lot_id,sequence,reserved_cents,expires_at) values (${held.id},'race','mixed-plan',255,1,now()+interval '1 day')`,
      );
      expect((await reserveStagedCredit(winner, 10000)).outcome).toBe(
        "duplicate",
      );
      expect((await reserveStagedCredit(winner, 9999)).outcome).toBe(
        "conflict",
      );
      expect(
        (
          await transitionStagedCredit(
            { ...winner, tariff: "f".repeat(64) },
            "dispatch",
          )
        ).outcome,
      ).toBe("conflict");
      const dispatch = await Promise.all([
        transitionStagedCredit(winner, "dispatch"),
        transitionStagedCredit(winner, "dispatch"),
      ]);
      expect(dispatch.map((x) => x.outcome).sort()).toEqual([
        "dispatch_once",
        "not_permitted",
      ]);
      expect((await transitionStagedCredit(winner, "unknown")).outcome).toBe(
        "unknown",
      );
      expect((await transitionStagedCredit(winner, "cancel")).outcome).toBe(
        "not_permitted",
      );
      expect(
        (await reserveStagedCredit(scope("race", "third"), 10000)).outcome,
      ).toBe("insufficient");
      const [before] =
        await observer`select credit_balance_cents balance,billing_accrued_micros carry from users where id='race'`;
      expect(before).toEqual({ balance: 1, carry: 0 });
      // Exact valid late receipt may settle UNKNOWN; estimate never charged.
      expect(
        await settleStagedCredit(winner, receipt("receipt-race", 5000)),
      ).toEqual({ outcome: "settled", chargedCents: 0, balanceAfter: 1 });
      expect(
        (await settleStagedCredit(winner, receipt("receipt-race", 5000)))
          .outcome,
      ).toBe("duplicate");
      expect(
        (await settleStagedCredit(winner, receipt("receipt-race", 6000)))
          .outcome,
      ).toBe("conflict");
      const [race] =
        await observer`select credit_balance_cents balance,billing_accrued_micros carry from users where id='race'`;
      expect(race).toEqual({ balance: 1, carry: 5000 });
      expect(
        (await reserveStagedCredit(scope("race", "fourth"), 5000)).outcome,
      ).toBe("reserved");
      // Same actual tariff carry semantics, allocation spans original plan/purchase.
      await recordBillableUsage("mixed", 0.008, { billingReference: "prior" });
      expect((await reserveStagedCredit(scope("mixed"), 16000)).outcome).toBe(
        "reserved",
      );
      await transitionStagedCredit(scope("mixed"), "dispatch");
      const settled = await Promise.all([
        settleStagedCredit(scope("mixed"), receipt("receipt-mixed", 16000)),
        settleStagedCredit(scope("mixed"), receipt("receipt-mixed", 16000)),
      ]);
      expect(settled.map((x) => x.outcome).sort()).toEqual([
        "duplicate",
        "settled",
      ]);
      const [mixed] =
        await observer`select credit_balance_cents balance,billing_accrued_micros carry,plan_grant_balance_cents pool from users where id='mixed'`;
      expect(mixed).toEqual({ balance: 1, carry: 4000, pool: 0 });
      const mixedLots = Array.from(
        await observer`select kind,remaining_cents cents from credit_lots where user_id='mixed' order by kind`,
      );
      expect(mixedLots).toEqual([
        { kind: "plan", cents: 0 },
        { kind: "purchased", cents: 1 },
      ]);
      const [mixedEvents] =
        await observer`select count(*)::int events,sum(cost_micros)::int micros from billing_usage_events where user_id='mixed'`;
      expect(mixedEvents).toEqual({ events: 2, micros: 24000 });
      // A lost acknowledgement may only be replayed as success if the
      // canonical journal/debit still proves the exact atomic publication.
      const [mixedHold] =
        await observer`select id from credit_operation_holds where owner='mixed'`;
      const reference = "shared-hold:" + mixedHold.id;
      const verifyMixedReplay = () =>
        settleStagedCredit(scope("mixed"), receipt("receipt-mixed", 16000));
      expect((await verifyMixedReplay()).outcome).toBe("duplicate");
      await observer`update billing_usage_events set cost_micros=15999 where user_id='mixed' and reference=${reference}`;
      const mismatched = await Promise.all(
        Array.from({ length: 20 }, () => verifyMixedReplay()),
      );
      expect(mismatched.every((r) => r.outcome === "conflict")).toBe(true);
      const [afterTamper] =
        await observer`select credit_balance_cents balance,billing_accrued_micros carry from users where id='mixed'`;
      expect(afterTamper).toEqual({ balance: 1, carry: 4000 });
      await observer`update billing_usage_events set cost_micros=16000 where user_id='mixed' and reference=${reference}`;
      const [savedJournal] =
        await observer`select * from billing_usage_events where user_id='mixed' and reference=${reference}`;
      await observer`delete from billing_usage_events where id=${savedJournal.id}`;
      expect((await verifyMixedReplay()).outcome).toBe("conflict");
      const [noRepair] =
        await observer`select count(*)::int as n from billing_usage_events where user_id='mixed' and reference=${reference}`;
      expect(noRepair.n).toBe(0);
      await observer`insert into billing_usage_events(id,user_id,reference,cost_micros,model_id,created_at)
        values(${savedJournal.id},${savedJournal.user_id},${savedJournal.reference},${savedJournal.cost_micros},${savedJournal.model_id},${savedJournal.created_at})`;
      await observer`update credit_transactions set model_id='different-model' where user_id='mixed' and billing_reference=${reference}`;
      expect((await verifyMixedReplay()).outcome).toBe("conflict");
      await observer`update credit_transactions set model_id='fixture' where user_id='mixed' and billing_reference=${reference}`;
      expect((await verifyMixedReplay()).outcome).toBe("duplicate");
      const [savedDebit] =
        await observer`select * from credit_transactions where user_id='mixed' and billing_reference=${reference}`;
      await observer`insert into credit_transactions(id,user_id,type,amount_cents,balance_after_cents,description,model_id,billing_reference)
        values('synthetic-duplicate-mixed',${savedDebit.user_id},${savedDebit.type},${savedDebit.amount_cents},${savedDebit.balance_after_cents},${savedDebit.description},${savedDebit.model_id},${savedDebit.billing_reference})`;
      expect((await verifyMixedReplay()).outcome).toBe("conflict");
      await observer`delete from credit_transactions where id='synthetic-duplicate-mixed'`;
      await observer`delete from credit_transactions where id=${savedDebit.id}`;
      expect((await verifyMixedReplay()).outcome).toBe("conflict");
      const [missing] =
        await observer`select credit_balance_cents balance,billing_accrued_micros carry,(select count(*)::int from credit_transactions where user_id='mixed' and billing_reference=${reference}) debits from users where id='mixed'`;
      expect(missing).toEqual({ balance: 1, carry: 4000, debits: 0 });
      await observer`insert into credit_transactions(id,user_id,type,amount_cents,balance_after_cents,description,model_id,billing_reference,created_at)
        values(${savedDebit.id},${savedDebit.user_id},${savedDebit.type},${savedDebit.amount_cents},${savedDebit.balance_after_cents},${savedDebit.description},${savedDebit.model_id},${savedDebit.billing_reference},${savedDebit.created_at})`;
      expect((await verifyMixedReplay()).outcome).toBe("duplicate");
      // Original plan expiry never moves held cost to a different purchased lot.
      await reserveStagedCredit(scope("expiry"), 10000);
      await transitionStagedCredit(scope("expiry"), "dispatch");
      await observer`update credit_lots set expires_at='2000-01-01'::timestamp where id='expiry-plan'`;
      const expired = await settleStagedCredit(
        scope("expiry"),
        receipt("receipt-expiry", 10000),
      );
      expect(expired).toEqual({
        outcome: "blocked",
        reason: "original_lot_expired_or_changed",
      });
      const expiryLots = Array.from(
        await observer`select kind,remaining_cents cents from credit_lots where user_id='expiry' order by kind`,
      );
      expect(expiryLots).toEqual([
        { kind: "plan", cents: 0 },
        { kind: "purchased", cents: 2 },
      ]);
      const [expiryRow] =
        await observer`select billed_micros,state from credit_operation_holds where owner='expiry'`;
      expect(expiryRow).toEqual({ billed_micros: 10000, state: "blocked" });
      expect(
        (await reserveStagedCredit(scope("expiry", "second"), 10000)).outcome,
      ).toBe("blocked_account");
      // Actual old runtime remains a bypass, not solved by owner locks alone.
      await reserveStagedCredit(scope("bypass"), 10000);
      await transitionStagedCredit(scope("bypass"), "dispatch");
      expect(
        (
          await recordBillableUsage("bypass", 0.01, {
            billingReference: "old-writer",
          })
        ).balanceCents,
      ).toBe(0);
      expect(
        await settleStagedCredit(
          scope("bypass"),
          receipt("receipt-bypass", 10000),
        ),
      ).toEqual({ outcome: "blocked", reason: "insufficient_posted_balance" });
      const [bypass] =
        await observer`select billed_micros,state from credit_operation_holds where owner='bypass'`;
      expect(bypass).toEqual({ billed_micros: 10000, state: "blocked" });
      // Known zero is a durable usage receipt, no wallet debit and hold release.
      await reserveStagedCredit(scope("zero"), 10000);
      await transitionStagedCredit(scope("zero"), "dispatch");
      expect(
        await settleStagedCredit(scope("zero"), receipt("receipt-zero", 0)),
      ).toEqual({ outcome: "settled", chargedCents: 0, balanceAfter: 1 });
      const [zero] =
        await observer`select count(*)::int events,sum(cost_micros)::int micros from billing_usage_events where user_id='zero'`;
      expect(zero).toEqual({ events: 1, micros: 0 });
      expect(
        (await reserveStagedCredit(scope("zero", "second"), 10000)).outcome,
      ).toBe("reserved");
      await reserveStagedCredit(scope("cancel"), 10000);
      expect(
        (await transitionStagedCredit(scope("cancel"), "cancel")).outcome,
      ).toBe("cancelled");
      expect(
        (await transitionStagedCredit(scope("cancel"), "dispatch")).outcome,
      ).toBe("not_permitted");
      expect(
        (await reserveStagedCredit(scope("cancel", "second"), 10000)).outcome,
      ).toBe("reserved");
      await reserveStagedCredit(scope("bound"), 10000);
      await transitionStagedCredit(scope("bound"), "dispatch");
      expect(
        await settleStagedCredit(
          scope("bound"),
          receipt("receipt-bound", 11000),
        ),
      ).toEqual({ outcome: "blocked", reason: "receipt_exceeds_bound" });
      // Adversarial staged-store proof: original lot/carry/blocked account can
      // change between reserve and dispatch, or between dispatch and receipt.
      for (const id of [
        "dispatch-expired",
        "dispatch-consumed",
        "dispatch-carry",
        "subcent-expired",
        "subcent-consumed",
        "subcent-carry-capacity",
        "zero-expired",
      ]) {
        expect((await reserveStagedCredit(scope(id), 10000)).outcome).toBe(
          "reserved",
        );
      }
      for (const id of [
        "subcent-expired",
        "subcent-consumed",
        "subcent-carry-capacity",
        "zero-expired",
      ]) {
        expect(
          (await transitionStagedCredit(scope(id), "dispatch")).outcome,
        ).toBe("dispatch_once");
      }
      for (const id of [
        "dispatch-expired",
        "subcent-expired",
        "zero-expired",
      ]) {
        await observer`update credit_lots set expires_at='2000-01-01'::timestamp where id=${id + "-plan"}`;
      }
      for (const id of ["dispatch-consumed", "subcent-consumed"]) {
        await recordBillableUsage(id, 0.01, {
          billingReference: "legacy-old-writer",
        });
      }
      await recordBillableUsage("dispatch-carry", 0.005, {
        billingReference: "legacy-carry",
      });
      await recordBillableUsage("subcent-carry-capacity", 0.009, {
        billingReference: "legacy-carry",
      });
      expect(
        (await reserveStagedCredit(scope("dispatch-blocked", "first"), 10000))
          .outcome,
      ).toBe("reserved");
      expect(
        (await reserveStagedCredit(scope("dispatch-blocked", "second"), 10000))
          .outcome,
      ).toBe("reserved");
      expect(
        (
          await transitionStagedCredit(
            scope("dispatch-blocked", "first"),
            "dispatch",
          )
        ).outcome,
      ).toBe("dispatch_once");
      expect(
        await settleStagedCredit(
          scope("dispatch-blocked", "first"),
          receipt("receipt-dispatch-blocked", 11000),
        ),
      ).toEqual({ outcome: "blocked", reason: "receipt_exceeds_bound" });
      const adversarial = {
        expiredDispatch: await transitionStagedCredit(
          scope("dispatch-expired"),
          "dispatch",
        ),
        consumedDispatch: await transitionStagedCredit(
          scope("dispatch-consumed"),
          "dispatch",
        ),
        blockedDispatch: await transitionStagedCredit(
          scope("dispatch-blocked", "second"),
          "dispatch",
        ),
        carryDispatch: await transitionStagedCredit(
          scope("dispatch-carry"),
          "dispatch",
        ),
        expiredSubcent: await settleStagedCredit(
          scope("subcent-expired"),
          receipt("receipt-subcent-expired", 5000),
        ),
        consumedSubcent: await settleStagedCredit(
          scope("subcent-consumed"),
          receipt("receipt-subcent-consumed", 5000),
        ),
        insufficientSubcent: await settleStagedCredit(
          scope("subcent-carry-capacity"),
          receipt("receipt-subcent-cap", 2000),
        ),
        zeroExpired: await settleStagedCredit(
          scope("zero-expired"),
          receipt("receipt-zero-expired", 0),
        ),
      };
      // One aggregate assertion records all old counterexamples in the same
      // actual fixture run, rather than stopping on the first failed case.
      expect(adversarial).toEqual({
        expiredDispatch: {
          outcome: "allocation_unavailable",
          reason: "original_lot_expired_or_changed",
        },
        consumedDispatch: {
          outcome: "allocation_unavailable",
          reason: "held_lot_consumed_elsewhere",
        },
        blockedDispatch: { outcome: "blocked_account" },
        carryDispatch: { outcome: "insufficient" },
        expiredSubcent: {
          outcome: "blocked",
          reason: "original_lot_expired_or_changed",
        },
        consumedSubcent: {
          outcome: "blocked",
          reason: "held_lot_consumed_elsewhere",
        },
        insufficientSubcent: {
          outcome: "blocked",
          reason: "insufficient_posted_balance",
        },
        zeroExpired: { outcome: "settled", chargedCents: 0, balanceAfter: 2 },
      });
      const heldAfter = Array.from(
        await observer`select owner,state,dispatched_at is null as undispatched from credit_operation_holds where owner in ('dispatch-expired','dispatch-consumed','dispatch-carry') or (owner='dispatch-blocked' and attempt='second') order by owner`,
      );
      expect(heldAfter).toEqual(
        [
          "dispatch-blocked",
          "dispatch-carry",
          "dispatch-consumed",
          "dispatch-expired",
        ].map((owner) => ({ owner, state: "held", undispatched: true })),
      );
      const subcentBalances = Array.from(
        await observer`select id,credit_balance_cents balance,billing_accrued_micros carry from users where id in ('subcent-expired','subcent-consumed','subcent-carry-capacity','zero-expired') order by id`,
      );
      expect(subcentBalances).toEqual([
        { id: "subcent-carry-capacity", balance: 1, carry: 9000 },
        { id: "subcent-consumed", balance: 2, carry: 0 },
        { id: "subcent-expired", balance: 2, carry: 0 },
        { id: "zero-expired", balance: 2, carry: 0 },
      ]);
      const [subcentUsage] =
        await observer`select count(*)::int n from billing_usage_events where user_id in ('subcent-expired','subcent-consumed','subcent-carry-capacity') and reference like 'shared-hold:%'`;
      expect(subcentUsage).toEqual({ n: 0 });
      const [blockedSubcent] =
        await observer`select count(*)::int n,sum(billed_micros)::int micros from credit_operation_holds where owner in ('subcent-expired','subcent-consumed','subcent-carry-capacity') and state='blocked'`;
      expect(blockedSubcent).toEqual({ n: 3, micros: 12000 });
      // A missing allocation is not a permit even if account balance is intact.
      expect(
        (await reserveStagedCredit(scope("dispatch-missing"), 10000)).outcome,
      ).toBe("reserved");
      await observer`delete from credit_operation_hold_lots where owner='dispatch-missing'`;
      expect(
        await transitionStagedCredit(scope("dispatch-missing"), "dispatch"),
      ).toEqual({
        outcome: "allocation_unavailable",
        reason: "allocation_incomplete",
      });
      // A non-expired but changed original expiry is still a different lot
      // contract; a sub-cent receipt may not silently advance carry.
      expect(
        (await reserveStagedCredit(scope("subcent-changed"), 10000)).outcome,
      ).toBe("reserved");
      expect(
        (await transitionStagedCredit(scope("subcent-changed"), "dispatch"))
          .outcome,
      ).toBe("dispatch_once");
      await observer`update credit_lots set expires_at='2126-01-01'::timestamp where id='subcent-changed-plan'`;
      expect(
        await settleStagedCredit(
          scope("subcent-changed"),
          receipt("receipt-subcent-changed", 5000),
        ),
      ).toEqual({
        outcome: "blocked",
        reason: "original_lot_expired_or_changed",
      });
      const [changed] =
        await observer`select credit_balance_cents balance,billing_accrued_micros carry from users where id='subcent-changed'`;
      expect(changed).toEqual({ balance: 3, carry: 0 });
      // A real old writer advances fractional carry after two holds were
      // dispatched. Do not settle the first by consuming the other hold's
      // microscopic capacity, even though its original lot still exists.
      for (const attempt of ["first", "second"]) {
        expect(
          (await reserveStagedCredit(scope("settlement-other", attempt), 10000))
            .outcome,
        ).toBe("reserved");
        expect(
          (
            await transitionStagedCredit(
              scope("settlement-other", attempt),
              "dispatch",
            )
          ).outcome,
        ).toBe("dispatch_once");
      }
      await recordBillableUsage("settlement-other", 0.005, {
        billingReference: "legacy-carry",
      });
      expect(
        await settleStagedCredit(
          scope("settlement-other", "first"),
          receipt("receipt-settlement-other", 10000),
        ),
      ).toEqual({
        outcome: "blocked",
        reason: "held_account_capacity_changed",
      });
      const [other] =
        await observer`select credit_balance_cents balance,billing_accrued_micros carry from users where id='settlement-other'`;
      expect(other).toEqual({ balance: 2, carry: 5000 });
      // Prove the authority clock is sampled after acquiring the actual
      // PostgreSQL owner lock, not before waiting. Both cases use an unchanged
      // original expiry that naturally passes while the actual SELECT FOR
      // UPDATE is blocked by another transaction.
      const sleep = (ms: number) =>
        new Promise<void>((resolve) => setTimeout(resolve, ms));
      const crossExpiryWhileOwnerLocked = async <T>(
        owner: string,
        expiry: Date,
        action: () => Promise<T>,
      ): Promise<T> => {
        let announceLocked!: () => void;
        let releaseOwner!: () => void;
        const locked = new Promise<void>((resolve) => {
          announceLocked = resolve;
        });
        const release = new Promise<void>((resolve) => {
          releaseOwner = resolve;
        });
        const lock = observer.begin(async (tx) => {
          await tx`select id from users where id=${owner} for update`;
          announceLocked();
          await release;
        });
        await locked;
        const actionResult = action();
        let observed = false;
        try {
          while (Date.now() < expiry.getTime() - 100) {
            const [wait] =
              await observer`select exists(select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query ilike '%for update%') blocked`;
            if (wait?.blocked) {
              observed = true;
              break;
            }
            await sleep(25);
          }
          expect(observed).toBe(true);
          await sleep(Math.max(0, expiry.getTime() - Date.now() + 100));
        } finally {
          releaseOwner();
        }
        await lock;
        return actionResult;
      };
      const futureExpiry = async (owner: string) => {
        const expiry = new Date(Date.now() + 6000);
        // Explicit UTC timestamp for timestamp-without-time-zone DB column.
        await observer`update credit_lots set expires_at=${expiry.toISOString().slice(0, -1)}::timestamp where id=${owner + "-plan"}`;
        return expiry;
      };
      const admissionExpiry = await futureExpiry("lock-admission");
      const blockedAdmission = await crossExpiryWhileOwnerLocked(
        "lock-admission",
        admissionExpiry,
        () => reserveStagedCredit(scope("lock-admission"), 10000),
      );
      const dispatchExpiry = await futureExpiry("lock-dispatch");
      expect(
        (await reserveStagedCredit(scope("lock-dispatch"), 10000)).outcome,
      ).toBe("reserved");
      const blockedDispatch = await crossExpiryWhileOwnerLocked(
        "lock-dispatch",
        dispatchExpiry,
        () => transitionStagedCredit(scope("lock-dispatch"), "dispatch"),
      );
      expect({ blockedAdmission, blockedDispatch }).toEqual({
        blockedAdmission: { outcome: "insufficient" },
        blockedDispatch: {
          outcome: "allocation_unavailable",
          reason: "original_lot_expired_or_changed",
        },
      });
      const [noAdmission] =
        await observer`select count(*)::int n from credit_operation_holds where owner='lock-admission'`;
      expect(noAdmission).toEqual({ n: 0 });
      const [undispatched] =
        await observer`select state,dispatched_at is null as undispatched from credit_operation_holds where owner='lock-dispatch'`;
      expect(undispatched).toEqual({ state: "held", undispatched: true });
      // Unique canonical receipt constraint protects cross-owner races: at most
      // one transaction can settle one receipt; the losing transaction rolls back.
      for (const id of ["cross-a", "cross-b"]) {
        await reserveStagedCredit(scope(id), 10000);
        await transitionStagedCredit(scope(id), "dispatch");
      }
      await Promise.allSettled([
        settleStagedCredit(
          scope("cross-a"),
          receipt("same-authority-receipt", 10000),
        ),
        settleStagedCredit(
          scope("cross-b"),
          receipt("same-authority-receipt", 10000),
        ),
      ]);
      const [cross] =
        await observer`select count(*)::int events,sum(cost_micros)::int micros from billing_usage_events where user_id in ('cross-a','cross-b')`;
      expect(cross).toEqual({ events: 1, micros: 10000 });
      const [beforeReplay] =
        await observer`select count(*)::int n from credit_operation_holds`;
      await observer.unsafe(migration);
      const [afterReplay] =
        await observer`select count(*)::int n from credit_operation_holds`;
      expect(afterReplay).toEqual(beforeReplay);
      await observer.unsafe(
        "drop index public.credit_operation_holds_owner_state_idx",
      );
      await expectSqlRejection(
        () => observer.unsafe(migration),
        "does not match completed shape",
      );
      const [drift] =
        await observer`select to_regclass('public.credit_operation_holds_owner_state_idx') is null as missing`;
      expect(drift).toEqual({ missing: true });
      await observer.unsafe(
        "create index credit_operation_holds_owner_state_idx on public.credit_operation_holds(owner,state)",
      );
      await observer.unsafe(migration);
    } finally {
      globalThis.fetch = originalFetch;
      await Promise.allSettled(clients.map((c) => c.end({ timeout: 2 })));
      if (created) await admin`drop database ${admin(database)} with (force)`;
      await admin.end({ timeout: 2 });
    }
  },
  120000,
);

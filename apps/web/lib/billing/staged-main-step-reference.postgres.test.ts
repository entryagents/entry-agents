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
  "actual PG legacy main-step debit family conflicts cannot authorize staged dispatch or debit twice",
  async () => {
    const database = `entry_main_ref_${crypto.randomUUID().replaceAll("-", "")}`;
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
      const driver = postgres({ ...opts, database });
      const observer = postgres({ ...opts, database });
      clients.push(driver, observer);
      for (const file of (await readdir(migrations))
        .filter(
          (n) => /^\d{4}_.*\.sql$/.test(n) && Number(n.slice(0, 4)) <= 110,
        )
        .sort())
        for (const stmt of (
          await readFile(join(migrations, file), "utf8")
        ).split("--> statement-breakpoint"))
          if (stmt.trim()) await observer.unsafe(stmt);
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
      const {
        reserveStagedCredit,
        transitionStagedCredit,
        settleStagedCredit,
        assertLegacyMainStepFamilyUnclaimedTx,
        sharedCreditHoldAuthorityReady,
        mainStepBillingFamily,
      } = await import("./shared-credit-hold-authority");
      const { recordBillableUsage } = await import("./credit-ledger");
      const { prepareLots } = await import("./credit-lots");
      const base = "wrun_fixture:main-step:1";
      expect(sharedCreditHoldAuthorityReady()).toBe(false);
      expect(mainStepBillingFamily(base + ":midstream")).toBe(base);
      expect(mainStepBillingFamily(base + ":final")).toBe(base);
      expect(mainStepBillingFamily(base + ":retry:2:final")).toBe(
        base + ":retry:2",
      );
      expect(mainStepBillingFamily(base + ":retry:0")).toBeNull();
      const owners = [
        "base",
        "midstream",
        "final",
        "late-dispatch",
        "late-settlement",
        "staged",
        "other",
      ];
      for (const owner of owners) {
        await observer`insert into users(id,username,plan,credit_balance_cents,plan_grant_balance_cents,billing_cycle_anchor) values(${owner},${owner},'builder_monthly',10,0,now())`;
        await observer`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at) values(${owner + "-lot"},${owner},'purchased',10,10,now()+interval '20 days')`;
      }
      const scope = (owner: string, attempt = base) => ({
        owner,
        attempt,
        producer: "language" as const,
        model: "fixture-model",
        tariff: "a".repeat(64),
      });
      const legacy = (owner: string, reference: string) =>
        recordBillableUsage(owner, 0.01, {
          billingReference: reference,
          modelId: "fixture-model",
          modelCreditQuote: "1",
        });
      const receipt = {
        key: "b".repeat(64),
        digest: "c".repeat(64),
        billedMicros: 10000,
      };
      // The actual compatibility writer settles the original base or either
      // residual reference. A staged reserve can never reuse its family.
      for (const [owner, reference] of [
        ["base", base],
        ["midstream", base + ":midstream"],
        ["final", base + ":final"],
      ]) {
        expect(await legacy(owner!, reference!)).toMatchObject({
          chargedCents: 1,
          duplicate: false,
        });
        expect((await reserveStagedCredit(scope(owner!), 20000)).outcome).toBe(
          "legacy_debit_present",
        );
      }
      for (const attempt of [
        base + ":midstream",
        base + ":final",
        base + ":retry:0",
      ]) {
        expect(
          (await reserveStagedCredit(scope("other", attempt), 20000)).outcome,
        ).toBe("invalid");
      }
      expect(
        (
          await reserveStagedCredit(
            { ...scope("other"), producer: "other" },
            20000,
          )
        ).outcome,
      ).toBe("invalid");
      expect(
        (await reserveStagedCredit(scope("late-dispatch"), 20000)).outcome,
      ).toBe("reserved");
      await legacy("late-dispatch", base + ":midstream");
      expect(
        (await transitionStagedCredit(scope("late-dispatch"), "dispatch"))
          .outcome,
      ).toBe("legacy_debit_present");
      expect(
        (await reserveStagedCredit(scope("late-settlement"), 20000)).outcome,
      ).toBe("reserved");
      expect(
        (await transitionStagedCredit(scope("late-settlement"), "dispatch"))
          .outcome,
      ).toBe("dispatch_once");
      await legacy("late-settlement", base + ":final");
      expect(
        await settleStagedCredit(scope("late-settlement"), receipt),
      ).toMatchObject({ outcome: "blocked", reason: "legacy_debit_present" });
      const [blocked] =
        await observer`select h.state,h.billed_micros,(select count(*)::int from billing_usage_events where user_id='late-settlement') as events from credit_operation_holds h where owner='late-settlement'`;
      expect(blocked).toMatchObject({
        state: "blocked",
        billed_micros: 10000,
        events: 1,
      });
      expect((await reserveStagedCredit(scope("staged"), 20000)).outcome).toBe(
        "reserved",
      );
      expect(
        (await transitionStagedCredit(scope("staged"), "dispatch")).outcome,
      ).toBe("dispatch_once");
      const stagedReceipt = { ...receipt, key: "d".repeat(64) };
      expect(
        await settleStagedCredit(scope("staged"), stagedReceipt),
      ).toMatchObject({ outcome: "settled", chargedCents: 1 });
      expect(
        (await settleStagedCredit(scope("staged"), stagedReceipt)).outcome,
      ).toBe("duplicate");
      const [settled] =
        await observer`select reference,cost_micros,(select count(*)::int from billing_usage_events where user_id='staged') as events from billing_usage_events where user_id='staged'`;
      expect(settled).toEqual({
        reference: base,
        cost_micros: 10000,
        events: 1,
      });
      // Base replay against the current hard-off legacy writer is deduped by
      // the real unique ledger key. The future guard (called directly here
      // under the exact existing owner lock) denies every family variant.
      expect(await legacy("staged", base)).toMatchObject({
        chargedCents: 0,
        duplicate: true,
      });
      for (const ref of [base, base + ":midstream", base + ":final"])
        await expect(
          db.transaction(async (tx) => {
            await prepareLots(tx, "staged");
            await assertLegacyMainStepFamilyUnclaimedTx(tx, "staged", ref);
          }),
        ).rejects.toThrow("shared receipt reconciliation");
      await db.transaction(async (tx) => {
        await prepareLots(tx, "other");
        await assertLegacyMainStepFamilyUnclaimedTx(tx, "other", base);
      });
      expect(await legacy("other", base)).toMatchObject({
        chargedCents: 1,
        duplicate: false,
      });
      // A distinct retry family is not confused with the first attempt.
      expect(
        (await reserveStagedCredit(scope("staged", base + ":retry:1"), 20000))
          .outcome,
      ).toBe("reserved");
      expect(sharedCreditHoldAuthorityReady()).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      await Promise.all(clients.map((c) => c.end({ timeout: 1 })));
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end({ timeout: 1 });
    }
  },
  120000,
);

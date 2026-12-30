import { createHash } from "node:crypto";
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
  "runtime image claim, shared authorization, receipt and settlement use one atomic owner ledger",
  async () => {
    const database = `entry_image_shared_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = {
      host: "127.0.0.1",
      port,
      user,
      max: 8,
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
      mock.module("../billing/credit-alerts", () => ({
        maybeNotifyCreditUsageStage: async () => {},
      }));
      globalThis.fetch = Object.assign(
        async () => {
          throw new Error("Network prohibited in local image fixture");
        },
        { preconnect: () => {} },
      );
      const authority = await import("../billing/shared-credit-hold-authority");
      expect(authority.sharedCreditHoldAuthorityReady()).toBe(false);
      expect(authority.getRuntimeSharedCreditHoldAuthority()).toBeNull();
      // Explicit fixture-only readiness seam. No env switch, runtime flag,
      // or provider is enabled. Exercise the actual existing image store.
      let coordinated = false;
      mock.module("../billing/shared-credit-hold-authority", () => ({
        ...authority,
        sharedCreditHoldAuthorityReady: () => coordinated,
      }));
      const { createGatewayImageContext } =
        await import("./gateway-image-service");
      const {
        claimImageDispatch,
        markImageDispatchUnknown,
        markImageReceiptVerified,
        attachImageArtifactCandidate,
        confirmImageArtifact,
        settleImageDispatch,
        readSettledImageDispatch,
        findImageRefusalClaim,
        settleImagePreflightRefusal,
        imageOperationId,
      } = await import("./image-dispatch-store");
      const { isGatewayImageGenerationEnabled } =
        await import("./image-catalog");
      const owners = [
        ["normal", 10],
        ["race", 4],
        ["late", 5],
        ["old", 10],
        ["rollback", 10],
        ["claim-rollback", 10],
        ["mixed", 3],
        ["canonical", 10],
        ["refusal", 3],
        ["refusal-rollback", 3],
      ] as const;
      for (const [owner, cents] of owners) {
        await observer`insert into users(id,username,plan,credit_balance_cents,plan_grant_balance_cents,billing_cycle_anchor) values(${owner},${owner},'builder_monthly',${cents},0,now())`;
        await observer`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at) values(${owner + "-lot"},${owner},'purchased',${cents},${cents},now()+interval '20 days')`;
      }
      const identity = (
        owner: string,
        toolCallId = "tool",
        messageId = "message",
      ) => ({
        userId: owner,
        sessionId: "session",
        chatId: "chat",
        workflowRunId: "run",
        messageId,
        toolCallId,
      });
      const model = {
        id: "image-fixture",
        provider: "fixture",
        costMicros: 24720,
      };
      const binding = {
        prompt: "Synthetic prompt",
        gatewayAuthority: "e".repeat(64),
        size: "1024x1024",
        quality: "low",
        quoteVersion: "a".repeat(64),
      };
      const pointer = (claim: { userId: string; id: string }) => {
        const digest = "b".repeat(64);
        const owner = createHash("sha256").update(claim.userId).digest("hex");
        return {
          key: `generated-images/v1/${owner}/${claim.id}/${digest}.png`,
          sha256: digest,
          bytes: 36,
        };
      };
      const count = async () => {
        const [row] =
          await observer`select (select count(*)::int from image_generation_attempts) attempts,(select count(*)::int from credit_operation_holds) holds,(select count(*)::int from billing_usage_events) journal`;
        return row;
      };
      expect(isGatewayImageGenerationEnabled()).toBe(false);
      expect(
        await createGatewayImageContext(identity("normal"), {
          enforceCreditBlock: true,
          maySpend: () => true,
          onSettled: () => {
            throw new Error("disabled path must never settle");
          },
        }),
      ).toBeUndefined();
      expect(await count()).toEqual({ attempts: 0, holds: 0, journal: 0 });

      // The production feature is still hard-off even when the fixture
      // substitutes the shared-authority readiness function.
      coordinated = true;
      expect(isGatewayImageGenerationEnabled()).toBe(false);
      expect(
        await claimImageDispatch(identity("normal"), model, true),
      ).toBeNull();
      expect(
        await claimImageDispatch(identity("normal"), model, true, {
          ...binding,
          quoteVersion: "wrong",
        }),
      ).toBeNull();
      for (const gatewayAuthority of [undefined, "", "f".repeat(63)]) {
        expect(
          await claimImageDispatch(identity("normal"), model, true, {
            ...binding,
            gatewayAuthority,
          }),
        ).toBeNull();
      }
      expect(await count()).toEqual({ attempts: 0, holds: 0, journal: 0 });
      const parallel = await Promise.all([
        claimImageDispatch(identity("normal"), model, true, binding),
        claimImageDispatch(identity("normal"), model, true, binding),
      ]);
      expect(parallel.filter(Boolean)).toHaveLength(1);
      const claim = parallel.find(Boolean)!;
      expect(claim.sharedCreditScope).toMatchObject({
        owner: "normal",
        attempt: imageOperationId(identity("normal")),
        producer: "image",
        model: model.id,
      });
      const [published] =
        await observer`select a.status,h.state,h.maximum_micros,h.tariff,(select sum(reserved_cents)::int from credit_operation_hold_lots where hold_id=h.id) reserved from image_generation_attempts a join credit_operation_holds h on h.owner=a.user_id and h.attempt=a.id where a.id=${claim.id}`;
      expect(published).toMatchObject({
        status: "claimed",
        state: "dispatched",
        maximum_micros: 24720,
        reserved: 3,
        tariff: claim.sharedCreditScope?.tariff,
      });
      expect(
        await claimImageDispatch(identity("normal"), model, true, {
          ...binding,
          prompt: "Different request",
        }),
      ).toBeNull();
      expect(await count()).toEqual({ attempts: 1, holds: 1, journal: 0 });
      expect(
        await settleImageDispatch(
          claim,
          "fixture-receipt-normal-12345",
          24720,
          true,
        ),
      ).toBeNull();
      const receipt = "fixture-receipt-normal-12345";
      expect(await markImageReceiptVerified(claim, receipt)).toBe(true);
      expect(
        await attachImageArtifactCandidate(claim, receipt, pointer(claim)),
      ).toBe(true);
      expect(await settleImageDispatch(claim, receipt, 24720, true)).toBeNull();
      expect(await confirmImageArtifact(claim, receipt, pointer(claim))).toBe(
        true,
      );
      coordinated = false;
      expect(
        await settleImageDispatch(
          { ...claim, sharedCreditScope: undefined },
          receipt,
          24720,
          true,
        ),
      ).toBeNull();
      coordinated = true;
      expect(await count()).toEqual({ attempts: 1, holds: 1, journal: 0 });
      expect(
        await settleImageDispatch(
          {
            ...claim,
            sharedCreditScope: {
              ...claim.sharedCreditScope!,
              tariff: "f".repeat(64),
            },
          },
          receipt,
          24720,
          true,
        ),
      ).toBeNull();
      const settlements = await Promise.all([
        settleImageDispatch(claim, receipt, 24720, true),
        settleImageDispatch(claim, receipt, 24720, true),
      ]);
      expect(settlements.filter((x) => x && !x.duplicate)).toHaveLength(1);
      expect(settlements.filter((x) => x?.duplicate)).toHaveLength(1);
      expect(
        await readSettledImageDispatch(claim, receipt, 24720, pointer(claim)),
      ).toEqual({ balanceCents: 8, duplicate: true });
      // An exact shared hold is required; matching app records alone cannot
      // prove the coordinated settlement.
      expect(
        await readSettledImageDispatch(
          {
            ...claim,
            sharedCreditScope: {
              ...claim.sharedCreditScope!,
              tariff: "f".repeat(64),
            },
          },
          receipt,
          24720,
          pointer(claim),
        ),
      ).toBeNull();
      const readPaid = () =>
        readSettledImageDispatch(claim, receipt, 24720, pointer(claim));
      const missingScope = { ...claim, sharedCreditScope: undefined };
      expect(
        await readSettledImageDispatch(
          missingScope,
          receipt,
          24720,
          pointer(claim),
        ),
      ).toBeNull();
      coordinated = false;
      // A flag rollback is not permission to reinterpret a settled hold as
      // an ordinary legacy debit, nor a reason to reject the exact receipt.
      expect(
        await readSettledImageDispatch(
          missingScope,
          receipt,
          24720,
          pointer(claim),
        ),
      ).toBeNull();
      expect(
        await settleImageDispatch(missingScope, receipt, 24720, true),
      ).toBeNull();
      expect(await readPaid()).toEqual({ balanceCents: 8, duplicate: true });
      coordinated = true;
      const [savedHold] =
        await observer`select id,attempt,producer,model,tariff,maximum_micros,receipt_key,receipt_digest,billed_micros,charged_cents,balance_after,settled_at from credit_operation_holds where owner='normal' and attempt=${claim.id}`;
      const originalHoldId = savedHold.id;
      await observer`update credit_operation_holds set tariff=${"f".repeat(64)} where id=${originalHoldId}`;
      expect(await readPaid()).toBeNull();
      await observer`update credit_operation_holds set tariff=${savedHold.tariff}, receipt_digest=${"e".repeat(64)} where id=${originalHoldId}`;
      expect(await readPaid()).toBeNull();
      await observer`update credit_operation_holds set receipt_digest=${savedHold.receipt_digest}, receipt_key=${"d".repeat(64)} where id=${originalHoldId}`;
      expect(await readPaid()).toBeNull();
      await observer`update credit_operation_holds set receipt_key=${savedHold.receipt_key}, maximum_micros=24721 where id=${originalHoldId}`;
      expect(await readPaid()).toBeNull();
      await observer`update credit_operation_holds set maximum_micros=${savedHold.maximum_micros}, billed_micros=24719 where id=${originalHoldId}`;
      expect(await readPaid()).toBeNull();
      await observer`update credit_operation_holds set billed_micros=${savedHold.billed_micros}, producer='other' where id=${originalHoldId}`;
      expect(await readPaid()).toBeNull();
      await observer`update credit_operation_holds set producer=${savedHold.producer}, model='different' where id=${originalHoldId}`;
      expect(await readPaid()).toBeNull();
      await observer`update credit_operation_holds set model=${savedHold.model}, state='blocked', charged_cents=null, balance_after=null, settled_at=null, blocked_reason='fixture' where id=${originalHoldId}`;
      expect(await readPaid()).toBeNull();
      await observer`update credit_operation_holds set state='settled', charged_cents=${savedHold.charged_cents}, balance_after=${savedHold.balance_after}, settled_at=${savedHold.settled_at}, blocked_reason=null, attempt='fixture-other-attempt' where id=${originalHoldId}`;
      expect(await readPaid()).toBeNull();
      await observer`update credit_operation_holds set attempt=${savedHold.attempt} where id=${originalHoldId}`;
      expect(await readPaid()).toEqual({ balanceCents: 8, duplicate: true });
      const [settled] =
        await observer`select a.status,h.state,h.billed_micros,h.charged_cents,u.credit_balance_cents,u.billing_accrued_micros,(select count(*)::int from billing_usage_events where user_id='normal') journal,(select min(reference) from billing_usage_events where user_id='normal') reference,(select count(*)::int from usage_events where user_id='normal') usage from image_generation_attempts a join credit_operation_holds h on h.owner=a.user_id and h.attempt=a.id join users u on u.id=a.user_id where a.id=${claim.id}`;
      expect(settled).toMatchObject({
        status: "settled",
        state: "settled",
        billed_micros: 24720,
        charged_cents: 2,
        credit_balance_cents: 8,
        billing_accrued_micros: 4720,
        journal: 1,
        reference: `image:${claim.id}`,
        usage: 1,
      });
      expect(
        await claimImageDispatch(
          identity("normal", "distinct-tool"),
          model,
          true,
          { ...binding, prompt: "Distinct image" },
        ),
      ).not.toBeNull();

      // Competing shared producer and actual image producer serialize under
      // the same owner row. Both cannot authorize the same available cents.
      const competing = await Promise.all([
        claimImageDispatch(identity("race"), model, true, binding),
        authority.reserveStagedCredit(
          {
            owner: "race",
            attempt: "wrun_fixture:main-step:1",
            producer: "language",
            model: "text",
            tariff: "c".repeat(64),
          },
          20000,
        ),
      ]);
      expect(
        Number(Boolean(competing[0])) +
          Number(competing[1].outcome === "reserved"),
      ).toBe(1);

      const late = (await claimImageDispatch(
        identity("late"),
        model,
        true,
        binding,
      ))!;
      await markImageDispatchUnknown(late);
      const [unknown] =
        await observer`select a.status,h.state from image_generation_attempts a join credit_operation_holds h on h.owner=a.user_id and h.attempt=a.id where a.id=${late.id}`;
      expect(unknown).toEqual({ status: "unknown", state: "unknown" });
      expect(
        await markImageReceiptVerified(late, "fixture-receipt-late-12345"),
      ).toBe(true);
      expect(
        await attachImageArtifactCandidate(
          late,
          "fixture-receipt-late-12345",
          pointer(late),
        ),
      ).toBe(true);
      expect(
        await confirmImageArtifact(
          late,
          "fixture-receipt-late-12345",
          pointer(late),
        ),
      ).toBe(true);
      expect(
        await settleImageDispatch(
          late,
          "fixture-receipt-late-12345",
          24720,
          true,
        ),
      ).toMatchObject({ duplicate: false });

      coordinated = false;
      const legacy = (await claimImageDispatch(identity("old"), model, true))!;
      coordinated = true;
      expect(
        await claimImageDispatch(
          identity("old", "new-tool", "new-message"),
          model,
          true,
          binding,
        ),
      ).toBeNull();
      expect(
        await markImageReceiptVerified(legacy, "fixture-legacy-receipt-12345"),
      ).toBe(true);
      expect(
        await settleImageDispatch(
          legacy,
          "fixture-legacy-receipt-12345",
          24720,
          true,
        ),
      ).toBeNull();

      // Failure after reservation, before attempt publication, must roll
      // back the allocated hold as well. No second transaction/owner lock.
      await observer.unsafe(
        `create function fixture_abort_image_claim() returns trigger language plpgsql as $$ begin if NEW.user_id='claim-rollback' then raise exception 'fixture claim failed'; end if; return NEW; end $$; create trigger fixture_abort_image_claim before insert on image_generation_attempts for each row execute function fixture_abort_image_claim();`,
      );
      await expect(
        claimImageDispatch(identity("claim-rollback"), model, true, binding),
      ).rejects.toThrow();
      const [claimRollback] =
        await observer`select (select count(*)::int from credit_operation_holds where owner='claim-rollback') holds,(select count(*)::int from credit_operation_hold_lots where owner='claim-rollback') allocations,(select count(*)::int from image_generation_attempts where user_id='claim-rollback') attempts,(select credit_balance_cents from users where id='claim-rollback') balance`;
      expect(claimRollback).toEqual({
        holds: 0,
        allocations: 0,
        attempts: 0,
        balance: 10,
      });
      await observer.unsafe(
        "drop trigger fixture_abort_image_claim on image_generation_attempts",
      );
      expect(
        await claimImageDispatch(
          identity("claim-rollback"),
          model,
          true,
          binding,
        ),
      ).not.toBeNull();

      // Failure after the hold debit but before image publication rolls
      // back both ledger and attempt; retry can settle the same receipt.
      const rollback = (await claimImageDispatch(
        identity("rollback"),
        model,
        true,
        binding,
      ))!;
      const rollbackReceipt = "fixture-rollback-receipt-12345";
      expect(await markImageReceiptVerified(rollback, rollbackReceipt)).toBe(
        true,
      );
      expect(
        await attachImageArtifactCandidate(
          rollback,
          rollbackReceipt,
          pointer(rollback),
        ),
      ).toBe(true);
      expect(
        await confirmImageArtifact(
          rollback,
          rollbackReceipt,
          pointer(rollback),
        ),
      ).toBe(true);
      await observer.unsafe(
        `create function fixture_abort_image_usage() returns trigger language plpgsql as $$ begin if NEW.user_id='rollback' then raise exception 'fixture publication failed'; end if; return NEW; end $$; create trigger fixture_abort_image_usage before insert on usage_events for each row execute function fixture_abort_image_usage();`,
      );
      await expect(
        settleImageDispatch(rollback, rollbackReceipt, 24720, true),
      ).rejects.toThrow();
      const [rolledBack] =
        await observer`select a.status,h.state,u.credit_balance_cents,(select count(*)::int from billing_usage_events where user_id='rollback') journal from image_generation_attempts a join credit_operation_holds h on h.owner=a.user_id and h.attempt=a.id join users u on u.id=a.user_id where a.id=${rollback.id}`;
      expect(rolledBack).toEqual({
        status: "verified",
        state: "dispatched",
        credit_balance_cents: 10,
        journal: 0,
      });
      await observer.unsafe(
        "drop trigger fixture_abort_image_usage on usage_events",
      );
      expect(
        await settleImageDispatch(rollback, rollbackReceipt, 24720, true),
      ).toMatchObject({ duplicate: false });

      // Deliberately model a legacy writer that did not participate in
      // the new authority. This is *still* why runtime stays hard-off.
      const mixed = (await claimImageDispatch(
        identity("mixed"),
        model,
        true,
        binding,
      ))!;
      const { recordBillableUsage } = await import("../billing/credit-ledger");
      // The coordinated producer fence denies the competing legacy writer.
      await expect(
        recordBillableUsage("mixed", 0.03, {
          billingReference: "language-without-hold",
        }),
      ).rejects.toThrow("Legacy debit requires shared capacity reconciliation");
      // Exercise the existing mixed-version bypass scenario separately:
      // an already-running legacy writer may still consume old capacity.
      coordinated = false;
      await recordBillableUsage("mixed", 0.03, {
        billingReference: "language-without-hold",
      });
      coordinated = true;
      const mixedReceipt = "fixture-mixed-receipt-12345";
      expect(await markImageReceiptVerified(mixed, mixedReceipt)).toBe(true);
      expect(
        await attachImageArtifactCandidate(mixed, mixedReceipt, pointer(mixed)),
      ).toBe(true);
      expect(
        await confirmImageArtifact(mixed, mixedReceipt, pointer(mixed)),
      ).toBe(true);
      expect(
        await settleImageDispatch(mixed, mixedReceipt, 24720, true),
      ).toBeNull();
      const [blocked] =
        await observer`select a.status,h.state,h.blocked_reason,h.billed_micros,(select count(*)::int from billing_usage_events where user_id='mixed') journal from image_generation_attempts a join credit_operation_holds h on h.owner=a.user_id and h.attempt=a.id where a.id=${mixed.id}`;
      expect(blocked).toMatchObject({
        status: "verified",
        state: "blocked",
        billed_micros: 24720,
        journal: 1,
      });

      // An exact old image debit is a conflicting authority, not permission
      // to charge the same receipt twice.
      const canonical = (await claimImageDispatch(
        identity("canonical"),
        model,
        true,
        binding,
      ))!;
      await expect(
        recordBillableUsage("canonical", 0.02472, {
          billingReference: `image:${canonical.id}`,
        }),
      ).rejects.toThrow(
        /Legacy image debit requires shared receipt reconciliation/,
      );
      // Simulate old code that bypassed the new owner-locked fence. The
      // coordinated settlement must still recognize its exact old debit.
      coordinated = false;
      await recordBillableUsage("canonical", 0.02472, {
        billingReference: `image:${canonical.id}`,
      });
      coordinated = true;
      const canonicalReceipt = "fixture-canonical-receipt-12345";
      expect(await markImageReceiptVerified(canonical, canonicalReceipt)).toBe(
        true,
      );
      expect(
        await attachImageArtifactCandidate(
          canonical,
          canonicalReceipt,
          pointer(canonical),
        ),
      ).toBe(true);
      expect(
        await confirmImageArtifact(
          canonical,
          canonicalReceipt,
          pointer(canonical),
        ),
      ).toBe(true);
      expect(
        await settleImageDispatch(canonical, canonicalReceipt, 24720, true),
      ).toBeNull();
      const [collision] =
        await observer`select h.state,h.blocked_reason,(select count(*)::int from billing_usage_events where user_id='canonical') journal from credit_operation_holds h where h.owner='canonical'`;
      expect(collision).toEqual({
        state: "blocked",
        blocked_reason: "legacy_debit_present",
        journal: 1,
      });
      // Exact affirmative proof releases the reserved capacity, not a generic
      // failure. Reconstruct the original claim after a lost response.
      const refused = (await claimImageDispatch(
        identity("refusal"),
        model,
        true,
        binding,
      ))!;
      await markImageDispatchUnknown(refused);
      expect(
        await claimImageDispatch(identity("refusal"), model, true, binding),
      ).toBeNull();
      expect(
        await findImageRefusalClaim(identity("refusal"), model, {
          ...binding,
          prompt: "wrong",
        }),
      ).toBeNull();
      for (const gatewayAuthority of [undefined, "f".repeat(64)]) {
        expect(
          await findImageRefusalClaim(identity("refusal"), model, {
            ...binding,
            gatewayAuthority,
          }),
        ).toBeNull();
      }
      const reconstructed = (await findImageRefusalClaim(
        identity("refusal"),
        model,
        binding,
      ))!;
      expect(reconstructed).toEqual(refused);
      const proof = {
        receiptId: "gwi_11111111-1111-4111-8111-111111111111",
        gatewayAuthority: binding.gatewayAuthority,
        operationId: refused.id,
        modelId: model.id,
        size: binding.size,
        quality: binding.quality,
        version: binding.quoteVersion,
        quotedCostMicros: model.costMicros,
      };
      for (const bad of [
        { ...proof, quality: "high" },
        { ...proof, gatewayAuthority: "f".repeat(64) },
        { ...proof, quotedCostMicros: 0 },
        { ...proof, operationId: "f".repeat(64) },
        { ...proof, version: "f".repeat(64) },
      ])
        expect(await settleImagePreflightRefusal(reconstructed, bad)).toBe(
          false,
        );
      const [heldBefore] =
        await observer`select state from credit_operation_holds where owner='refusal'`;
      expect(heldBefore.state).toBe("unknown");
      expect(
        await Promise.all([
          settleImagePreflightRefusal(reconstructed, proof),
          settleImagePreflightRefusal(reconstructed, proof),
        ]),
      ).toEqual([true, true]);
      const [released] =
        await observer`select a.status,a.artifact_key,h.state,h.billed_micros,h.charged_cents,u.credit_balance_cents,
        (select count(*)::int from billing_usage_events where user_id='refusal' and cost_micros=0) journal,
        (select count(*)::int from usage_events where user_id='refusal') usage
        from image_generation_attempts a join credit_operation_holds h on h.owner=a.user_id and h.attempt=a.id join users u on u.id=a.user_id where a.id=${refused.id}`;
      expect(released).toMatchObject({
        status: "refused",
        artifact_key: null,
        state: "settled",
        billed_micros: 0,
        charged_cents: 0,
        credit_balance_cents: 3,
        journal: 1,
        usage: 0,
      });
      expect(await markImageReceiptVerified(refused, proof.receiptId)).toBe(
        false,
      );
      expect(
        await claimImageDispatch(identity("refusal"), model, true, binding),
      ).toBeNull();
      expect(
        await claimImageDispatch(
          identity("refusal", "different-tool"),
          model,
          true,
          binding,
        ),
      ).not.toBeNull();
      const rolled = (await claimImageDispatch(
        identity("refusal-rollback"),
        model,
        true,
        binding,
      ))!;
      const rolledProof = {
        ...proof,
        operationId: rolled.id,
        receiptId: "gwi_22222222-2222-4222-8222-222222222222",
      };
      await observer`alter table image_generation_attempts add constraint fixture_refusal_rollback check (user_id <> 'refusal-rollback' or status <> 'refused')`;
      await expect(
        settleImagePreflightRefusal(rolled, rolledProof),
      ).rejects.toThrow();
      const [rollbackState] =
        await observer`select a.status,h.state,(select count(*)::int from billing_usage_events where user_id='refusal-rollback') journal from image_generation_attempts a join credit_operation_holds h on h.owner=a.user_id and h.attempt=a.id where a.id=${rolled.id}`;
      expect(rollbackState).toMatchObject({
        status: "claimed",
        state: "dispatched",
        journal: 0,
      });
      await observer`alter table image_generation_attempts drop constraint fixture_refusal_rollback`;
      expect(await settleImagePreflightRefusal(rolled, rolledProof)).toBe(true);
      expect(isGatewayImageGenerationEnabled()).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      await Promise.allSettled(clients.map((c) => c.end({ timeout: 2 })));
      if (created) await admin`drop database ${admin(database)} with (force)`;
      await admin.end({ timeout: 2 });
    }
  },
  60_000,
);

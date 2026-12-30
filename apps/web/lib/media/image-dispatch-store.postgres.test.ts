import { createHash } from "node:crypto";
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
  "real PostgreSQL image claim/receipt/settlement preserves owner, exact cents, and no replay",
  async () => {
    const database = `entry_image_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = {
      host: "127.0.0.1",
      port,
      user,
      max: 4,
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
      for (const filename of (await readdir(migrations))
        .filter(
          (n) => /^\d{4}_.*\.sql$/.test(n) && Number(n.slice(0, 4)) <= 108,
        )
        .sort()) {
        for (const stmt of (
          await readFile(join(migrations, filename), "utf8")
        ).split("--> statement-breakpoint")) {
          if (stmt.trim()) await observer.unsafe(stmt);
        }
      }
      // Preserve the exact 0108 migration replay test on its historical
      // schema before intentionally evolving the table in 0116.
      await observer`insert into users(id,username) values('legacy-fixture','legacy-fixture')`;
      await observer`insert into image_generation_attempts(id,user_id,session_id,chat_id,workflow_run_id,message_id,model_id,provider,price_micros,status)
        values('legacy-replay','legacy-fixture','s','c','r','m','model','provider',1,'unknown')`;
      const migration = await readFile(
        join(migrations, "0108_image_generation_attempts.sql"),
        "utf8",
      );
      const [beforeReplay] =
        await observer`select count(*)::int n from image_generation_attempts`;
      await Promise.all([observer.unsafe(migration), sql.unsafe(migration)]);
      const [afterReplay] =
        await observer`select count(*)::int n from image_generation_attempts`;
      expect(afterReplay).toEqual(beforeReplay);
      await expect(
        observer.begin(async (tx) => {
          await tx`drop index image_attempts_owner_status_idx`;
          await tx.unsafe(migration);
        }),
      ).rejects.toThrow("does not match completed shape");
      await expect(
        observer.begin(async (tx) => {
          await tx`drop table image_generation_attempts`;
          await tx`create table image_generation_attempts(id text primary key)`;
          await tx.unsafe(migration);
        }),
      ).rejects.toThrow("does not match completed shape");
      // Preserve historical 0108 replay above, then install the existing
      // additive schemas needed by the current read-only receipt check. The
      // shared producer authority stays hard-off for this legacy fixture.
      for (const name of [
        "0110_shared_credit_authority.sql",
        "0116_image_refusal_recovery.sql",
      ]) {
        for (const stmt of (
          await readFile(join(migrations, name), "utf8")
        ).split("--> statement-breakpoint")) {
          if (stmt.trim()) await observer.unsafe(stmt);
        }
      }
      await expect(observer.unsafe(migration)).rejects.toThrow(
        "does not match completed shape",
      );
      const [retainedLegacy] =
        await observer`select status,refusal_quote from image_generation_attempts where id='legacy-replay'`;
      expect(retainedLegacy).toEqual({
        status: "unknown",
        refusal_quote: null,
      });
      await observer`delete from users where id='legacy-fixture'`;
      const db = drizzle(sql, { schema });
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db }));
      mock.module("../billing/credit-alerts", () => ({
        maybeNotifyCreditUsageStage: async () => {},
      }));
      globalThis.fetch = Object.assign(
        async () => {
          throw new Error("Network prohibited in image ledger fixture");
        },
        { preconnect: () => {} },
      );
      const {
        claimImageDispatch,
        markImageDispatchUnknown,
        markImageReceiptVerified,
        attachImageArtifactCandidate,
        confirmImageArtifact,
        getOwnedSettledImageArtifact,
        settleImageDispatch,
        readSettledImageDispatch,
        imageOperationId,
      } = await import("./image-dispatch-store");
      const { recordBillableUsage } = await import("../billing/credit-ledger");
      for (const id of ["owner", "other", "budget", "competing", "uncertain"]) {
        const cents =
          id === "budget" || id === "competing" || id === "uncertain" ? 3 : 10;
        await observer`insert into users(id,username,plan,credit_balance_cents,plan_grant_balance_cents,billing_cycle_anchor) values(${id},${id},'builder_monthly',${cents},0,now())`;
        await observer`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at) values(${id + "-lot"},${id},'purchased',${cents},${cents},now()+interval '20 days')`;
      }
      const identity = (
        userId: string,
        toolCallId = "tool1",
        messageId = "msg1",
      ) => ({
        userId,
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
      const pointer = (claim: { userId: string; id: string }) => {
        const digest = "b".repeat(64);
        const owner = createHash("sha256").update(claim.userId).digest("hex");
        return {
          key: `generated-images/v1/${owner}/${claim.id}/${digest}.png`,
          sha256: digest,
          bytes: 36,
        };
      };

      const [a, b] = await Promise.all([
        claimImageDispatch(identity("owner"), model, true),
        claimImageDispatch(identity("owner"), model, true),
      ]);
      expect([a, b].filter(Boolean)).toHaveLength(1);
      const claim = (a ?? b)!;
      expect(claim.id).toBe(imageOperationId(identity("owner")));
      expect(
        await claimImageDispatch(identity("owner", "parallel"), model, true),
      ).toBeNull();
      expect(
        await markImageReceiptVerified(
          { ...claim, userId: "other" },
          "receipt-foreign-123456",
        ),
      ).toBe(false);
      expect(
        await settleImageDispatch(
          claim,
          "receipt-verified-123456",
          24720,
          true,
        ),
      ).toBeNull();
      expect(
        await markImageReceiptVerified(claim, "receipt-verified-123456"),
      ).toBe(true);
      expect(
        await settleImageDispatch(
          claim,
          "receipt-verified-123456",
          24719,
          true,
        ),
      ).toBeNull();
      expect(
        await settleImageDispatch(claim, "receipt-foreign-123456", 24720, true),
      ).toBeNull();
      // Missing candidate byte count is not valid even under SQL NULL truth tables.
      let invalidShape = "";
      try {
        await observer`update image_generation_attempts set artifact_key='bad',artifact_sha256='bad',artifact_bytes=NULL where id=${claim.id}`;
      } catch (error) {
        invalidShape = String(error);
      }
      expect(invalidShape).toContain("image_attempts_artifact_shape");
      // Verified receipt alone is not delivery or billing permission.
      expect(
        await settleImageDispatch(
          claim,
          "receipt-verified-123456",
          24720,
          true,
        ),
      ).toBeNull();
      expect(
        await attachImageArtifactCandidate(
          claim,
          "receipt-verified-123456",
          pointer(claim),
        ),
      ).toBe(true);
      expect(
        await settleImageDispatch(
          claim,
          "receipt-verified-123456",
          24720,
          true,
        ),
      ).toBeNull();
      expect(
        await confirmImageArtifact(
          claim,
          "receipt-verified-123456",
          pointer(claim),
        ),
      ).toBe(true);
      expect(await getOwnedSettledImageArtifact("owner", claim.id)).toBeNull();
      const readPaid = (
        selected = claim,
        receipt = "receipt-verified-123456",
        micros = 24720,
        selectedPointer = pointer(claim),
      ) => readSettledImageDispatch(selected, receipt, micros, selectedPointer);
      expect(await readPaid()).toBeNull();
      const [s1, s2] = await Promise.all([
        settleImageDispatch(claim, "receipt-verified-123456", 24720, true),
        settleImageDispatch(claim, "receipt-verified-123456", 24720, true),
      ]);
      expect([s1, s2].filter((r) => r && !r.duplicate)).toHaveLength(1);
      expect([s1, s2].filter((r) => r?.duplicate)).toHaveLength(1);
      expect(
        await getOwnedSettledImageArtifact("owner", claim.id),
      ).toMatchObject({ pointer: pointer(claim) });
      expect(await getOwnedSettledImageArtifact("other", claim.id)).toBeNull();
      expect(await readPaid()).toEqual({ balanceCents: 8, duplicate: true });
      expect(await readPaid({ ...claim, userId: "other" })).toBeNull();
      expect(await readPaid({ ...claim, chatId: "other-chat" })).toBeNull();
      expect(
        await readPaid({ ...claim, messageId: "other-message" }),
      ).toBeNull();
      expect(await readPaid({ ...claim, modelId: "other-model" })).toBeNull();
      expect(await readPaid(claim, "receipt-foreign-123456")).toBeNull();
      expect(
        await readPaid(claim, "receipt-verified-123456", 24719),
      ).toBeNull();
      expect(
        await readPaid(claim, "receipt-verified-123456", 24720, {
          ...pointer(claim),
          bytes: 35,
        }),
      ).toBeNull();
      await observer`update billing_usage_events set cost_micros=24719 where user_id='owner'`;
      expect(await readPaid()).toBeNull();
      await observer`update billing_usage_events set cost_micros=24720 where user_id='owner'`;
      await observer`update usage_events set chat_id='other-chat' where user_id='owner'`;
      expect(await readPaid()).toBeNull();
      await observer`update usage_events set chat_id='chat' where user_id='owner'`;
      await observer`update usage_events set cost_usd=0.02471 where user_id='owner'`;
      expect(await readPaid()).toBeNull();
      await observer`update usage_events set cost_usd=0.02472,input_tokens=1 where user_id='owner'`;
      expect(await readPaid()).toBeNull();
      await observer`update usage_events set input_tokens=0,cached_input_tokens=1 where user_id='owner'`;
      expect(await readPaid()).toBeNull();
      await observer`update usage_events set cached_input_tokens=0,cache_write_input_tokens=1 where user_id='owner'`;
      expect(await readPaid()).toBeNull();
      await observer`update usage_events set cache_write_input_tokens=NULL,output_tokens=1 where user_id='owner'`;
      expect(await readPaid()).toBeNull();
      await observer`update usage_events set output_tokens=0,tool_call_count=1 where user_id='owner'`;
      expect(await readPaid()).toBeNull();
      await observer`update usage_events set tool_call_count=0 where user_id='owner'`;
      expect(await readPaid()).toEqual({ balanceCents: 8, duplicate: true });

      expect(
        await claimImageDispatch(identity("owner"), model, true),
      ).toBeNull();
      const [wallet] =
        await observer`select credit_balance_cents,billing_accrued_micros from users where id='owner'`;
      expect(wallet).toMatchObject({
        credit_balance_cents: 8,
        billing_accrued_micros: 4720,
      });
      const [journal] =
        await observer`select count(*)::int n,sum(cost_micros)::int micros from billing_usage_events where user_id='owner'`;
      expect(journal).toMatchObject({ n: 1, micros: 24720 });
      const [usage] =
        await observer`select count(*)::int n,round(sum(cost_usd)::numeric,6)::float8 usd,sum(input_tokens)::int tokens,min(agent_type) kind,min(chat_id) chat from usage_events where user_id='owner'`;
      expect(usage).toMatchObject({
        n: 1,
        usd: 0.02472,
        tokens: 0,
        kind: "image",
        chat: "chat",
      });
      const [lot] =
        await observer`select remaining_cents from credit_lots where user_id='owner'`;
      expect(lot?.remaining_cents).toBe(8);

      // Unresolved hold is retained even across a new message and old time.
      const unconfirmed = (await claimImageDispatch(
        identity("uncertain"),
        model,
        true,
      ))!;
      await markImageDispatchUnknown(unconfirmed);
      await observer`update image_generation_attempts set created_at=now()-interval '1 day' where id=${unconfirmed.id}`;
      expect(
        await claimImageDispatch(
          identity("uncertain", "tool2", "newmsg"),
          model,
          true,
        ),
      ).toBeNull();
      expect(
        await markImageReceiptVerified(
          unconfirmed,
          "late-exact-receipt-123456",
        ),
      ).toBe(true);
      expect(
        await attachImageArtifactCandidate(
          unconfirmed,
          "late-exact-receipt-123456",
          pointer(unconfirmed),
        ),
      ).toBe(true);
      expect(
        await confirmImageArtifact(
          unconfirmed,
          "late-exact-receipt-123456",
          pointer(unconfirmed),
        ),
      ).toBe(true);
      expect(
        await settleImageDispatch(
          unconfirmed,
          "late-exact-receipt-123456",
          24720,
          true,
        ),
      ).toMatchObject({ duplicate: false, balanceCents: 1 });

      // Parallel unrelated image requests compete against owner-scoped hold.
      const parallel = await Promise.all([
        claimImageDispatch(identity("budget", "tool1", "msg1"), model, true),
        claimImageDispatch(identity("budget", "tool2", "msg2"), model, true),
      ]);
      expect(parallel.filter(Boolean)).toHaveLength(1);

      // Prove why the runtime gate MUST stay off pending unified reservation.
      // Existing language ledger can still consume another producer's hold.
      const competing = (await claimImageDispatch(
        identity("competing"),
        model,
        true,
      ))!;
      await recordBillableUsage("competing", 0.03, {
        billingReference: "language-already-produced",
      });
      expect(
        await markImageReceiptVerified(competing, "receipt-competing-123456"),
      ).toBe(true);
      expect(
        await attachImageArtifactCandidate(
          competing,
          "receipt-competing-123456",
          pointer(competing),
        ),
      ).toBe(true);
      expect(
        await confirmImageArtifact(
          competing,
          "receipt-competing-123456",
          pointer(competing),
        ),
      ).toBe(true);
      expect(
        await settleImageDispatch(
          competing,
          "receipt-competing-123456",
          24720,
          true,
        ),
      ).toBeNull();
      const [retained] =
        await observer`select status,gateway_receipt_id from image_generation_attempts where id=${competing.id}`;
      expect(retained).toMatchObject({
        status: "verified",
        gateway_receipt_id: "receipt-competing-123456",
      });
      const [competingWallet] =
        await observer`select credit_balance_cents from users where id='competing'`;
      expect(competingWallet?.credit_balance_cents).toBe(0);
      // Owner B cannot confer the current user's admin bypass.
      expect(
        await claimImageDispatch(
          identity("other", "admin-bypass"),
          model,
          false,
        ),
      ).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
      await Promise.allSettled(clients.map((c) => c.end({ timeout: 2 })));
      if (created) await admin`drop database ${admin(database)} with (force)`;
      await admin.end({ timeout: 2 });
    }
  },
  60000,
);

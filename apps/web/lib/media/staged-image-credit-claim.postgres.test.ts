import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../db/schema";
import type { GatewayImageModel } from "./image-catalog";

const rawPort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const parsed = rawPort && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
const port = parsed > 0 && parsed <= 65535 ? parsed : 0;
const user = process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres";
const local = dirname(fileURLToPath(import.meta.url));
const migrations = join(local, "../db/migrations");

test.skipIf(!port)(
  "actual PostgreSQL staged image claim + shared hold are atomic, exact and never authorize dispatch",
  async () => {
    const database = `entry_staged_image_${crypto.randomUUID().replaceAll("-", "")}`;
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
      for (const filename of (await readdir(migrations))
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort()) {
        for (const stmt of (
          await readFile(join(migrations, filename), "utf8")
        ).split("--> statement-breakpoint"))
          if (stmt.trim()) await observer.unsafe(stmt);
      }
      await observer.unsafe(
        await readFile(
          join(local, "staged-image-credit-claim.fixture.sql"),
          "utf8",
        ),
      );
      const db = drizzle(driver, { schema });
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db }));
      mock.module("../billing/credit-alerts", () => ({
        maybeNotifyCreditUsageStage: async () => {},
      }));
      globalThis.fetch = Object.assign(
        async () => {
          throw new Error("Network prohibited in local fixture");
        },
        { preconnect: () => {} },
      );
      const { reserveStagedImageClaim } =
        await import("./staged-image-credit-claim");
      const { reserveStagedCredit, getRuntimeSharedCreditHoldAuthority } =
        await import("../billing/shared-credit-hold-authority");
      const { isGatewayImageGenerationEnabled } =
        await import("./image-catalog");
      expect(getRuntimeSharedCreditHoldAuthority()).toBeNull();
      expect(isGatewayImageGenerationEnabled()).toBe(false);
      for (const owner of [
        "image-a",
        "image-b",
        "rollback",
        "legacy",
        "legacy-settled",
      ]) {
        await observer`insert into users(id,username,plan,credit_balance_cents,plan_grant_balance_cents,billing_cycle_anchor) values(${owner},${owner},'builder_monthly',3,0,now())`;
        await observer`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at) values(${owner + "-lot"},${owner},'purchased',3,3,now()+interval '20 days')`;
      }
      const model: GatewayImageModel = {
        id: "image-fixture",
        name: "Fixture",
        provider: "fixture",
        costMicros: 25000,
        sizes: ["1536x1024"],
        defaultSize: "1536x1024",
        quality: "low",
        quoteVersion: "a".repeat(64),
        tariffs: [{ size: "1536x1024", quality: "low", costMicros: 25000 }],
      };
      const input = (
        owner: string,
        messageId = "message",
        toolCallId = "tool",
      ) => ({
        identity: {
          userId: owner,
          sessionId: "session",
          chatId: "chat",
          workflowRunId: "run",
          messageId,
          toolCallId,
        },
        model,
        size: "1536x1024",
        quality: "low",
        policyRevision: 1,
        promptDigest: "b".repeat(64),
      });
      const [one, two] = await Promise.all([
        reserveStagedImageClaim(input("image-a")),
        reserveStagedImageClaim(input("image-a")),
      ]);
      expect([one.outcome, two.outcome].sort()).toEqual([
        "duplicate",
        "reserved",
      ]);
      const [held] =
        await observer`select c.operation_id,h.id,h.state,h.maximum_micros,h.tariff,c.tariff_digest,c.retail_micros,c.prompt_digest from staged_image_credit_claims c join credit_operation_holds h on h.owner=c.owner and h.attempt=c.operation_id where c.owner='image-a'`;
      expect(held).toMatchObject({
        state: "held",
        maximum_micros: 25000,
        retail_micros: 25000,
        prompt_digest: "b".repeat(64),
      });
      expect(held.tariff).toBe(held.tariff_digest);
      expect(one).toMatchObject({
        operationId: held.operation_id,
        holdId: held.id,
      });
      expect(two).toMatchObject({
        operationId: held.operation_id,
        holdId: held.id,
      });
      expect(
        (
          await reserveStagedImageClaim({
            ...input("image-a"),
            promptDigest: "c".repeat(64),
          })
        ).outcome,
      ).toBe("conflict");
      expect(
        (
          await reserveStagedImageClaim({
            ...input("image-a"),
            policyRevision: 2,
          })
        ).outcome,
      ).toBe("conflict");
      expect(
        (
          await reserveStagedImageClaim({
            ...input("image-a"),
            model: { ...model, quoteVersion: "f".repeat(64) },
          })
        ).outcome,
      ).toBe("conflict");
      expect(
        (
          await reserveStagedImageClaim({
            ...input("image-a"),
            size: "1024x1024",
          })
        ).outcome,
      ).toBe("invalid");
      expect(
        (await reserveStagedImageClaim(input("image-a", "message", "new-tool")))
          .outcome,
      ).toBe("message_held");
      expect(
        (
          await reserveStagedImageClaim(
            input("image-a", "new-message", "new-tool"),
          )
        ).outcome,
      ).toBe("insufficient");
      // Competing participating language hold cannot reserve the same lot.
      const language = {
        owner: "image-b",
        attempt: "language-attempt",
        producer: "language" as const,
        model: "text-fixture",
        tariff: "d".repeat(64),
      };
      const race = await Promise.all([
        reserveStagedCredit(language, 25000),
        reserveStagedImageClaim(input("image-b")),
      ]);
      expect(race.map((x) => x.outcome).sort()).toEqual([
        "insufficient",
        "reserved",
      ]);
      // Trigger failure after shared hold allocation must roll both back.
      await observer.unsafe(
        "create function fixture_reject_staged() returns trigger language plpgsql as $$begin if new.owner='rollback' then raise exception 'fixture rollback'; end if; return new; end; $$",
      );
      await observer.unsafe(
        "create trigger fixture_reject_staged before insert on staged_image_credit_claims for each row execute function fixture_reject_staged()",
      );
      await expect(
        reserveStagedImageClaim(input("rollback")),
      ).rejects.toThrow();
      const [rollback] =
        await observer`select (select count(*)::int from credit_operation_holds where owner='rollback') as holds,(select count(*)::int from credit_operation_hold_lots where owner='rollback') as lots,(select count(*)::int from staged_image_credit_claims where owner='rollback') as claims`;
      expect(rollback).toEqual({ holds: 0, lots: 0, claims: 0 });
      await observer`drop trigger fixture_reject_staged on staged_image_credit_claims`;
      expect((await reserveStagedImageClaim(input("rollback"))).outcome).toBe(
        "reserved",
      );
      // Existing unknown legacy image is a blocker, not a new operation.
      await observer`insert into image_generation_attempts(id,user_id,session_id,chat_id,workflow_run_id,message_id,model_id,provider,price_micros,status) values('legacy-id','legacy','session','chat','run','message','image-fixture','fixture',25000,'unknown')`;
      expect((await reserveStagedImageClaim(input("legacy"))).outcome).toBe(
        "legacy_unresolved",
      );
      await observer`insert into image_generation_attempts(id,user_id,session_id,chat_id,workflow_run_id,message_id,model_id,provider,price_micros,status,gateway_receipt_id,artifact_key,artifact_sha256,artifact_bytes,artifact_verified_at,settled_at) values('legacy-settled-id','legacy-settled','session','chat','run','message','image-fixture','fixture',25000,'settled','fixture-legacy-receipt','fixture-only',${"e".repeat(64)},10,now(),now())`;
      expect(
        (
          await reserveStagedImageClaim(
            input("legacy-settled", "message", "different-tool"),
          )
        ).outcome,
      ).toBe("legacy_unresolved");
      const [terminal] =
        await observer`select (select count(*)::int from credit_operation_holds where state <> 'held') as dispatches,(select count(*)::int from billing_usage_events) as debits,(select count(*)::int from image_generation_attempts where user_id not in ('legacy','legacy-settled')) as legacy_attempts`;
      expect(terminal).toEqual({
        dispatches: 0,
        debits: 0,
        legacy_attempts: 0,
      });
    } finally {
      globalThis.fetch = originalFetch;
      await Promise.all(clients.map((client) => client.end({ timeout: 1 })));
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end({ timeout: 1 });
    }
  },
  120000,
);

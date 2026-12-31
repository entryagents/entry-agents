import { createHash } from "node:crypto";
import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../db/schema";
import { billedUsageMicros } from "./model-deals";

const rawPort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const parsed = rawPort && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
const port = parsed > 0 && parsed <= 65535 ? parsed : 0;
const user = process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres";
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

test.skipIf(!port)(
  "dormant Conifer receipt contract: fixture-only durable known request binding",
  async () => {
    const database = `entry_conifer_binding_${crypto.randomUUID().replaceAll("-", "")}`;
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
      globalThis.fetch = Object.assign(
        async () => {
          throw new Error("Network prohibited in synthetic language fixture");
        },
        { preconnect: () => {} },
      );
      const {
        reserveStagedCredit,
        transitionStagedCredit,
        settleStagedCredit,
        sharedCreditHoldAuthorityReady,
        getRuntimeSharedCreditHoldAuthority,
      } = await import("./shared-credit-hold-authority");
      expect(sharedCreditHoldAuthorityReady()).toBe(false);
      expect(getRuntimeSharedCreditHoldAuthority()).toBeNull();
      // Disposable schema only. No product migration/runtime store.
      // The provider authority is a stable workspace namespace; key scope is
      // separate so key rotation cannot reassign an existing request.
      await observer`create table fixture_request_binding (
        hold_id text primary key, owner text not null,
        provider_authority text not null check (provider_authority ~ '^[a-f0-9]{64}$'),
        sending_key_scope text not null check (sending_key_scope ~ '^[a-f0-9]{64}$'),
        provider_request_id text not null check (provider_request_id ~ '^req_[A-Z0-9]{26}$'),
        cap_nanousd bigint not null check (cap_nanousd>0),
        unique(provider_authority,provider_request_id),
        foreign key (hold_id,owner) references credit_operation_holds(id,owner)
      )`;
      const providerAuthority = hash([
        "fixture.invalid",
        "synthetic workspace",
      ]);
      const keyScope = hash(["fictional public key id"]);
      const model = "fixture-named-model";
      const cap = 15_000_000;
      const multiplier = 0.5;
      const maximum = billedUsageMicros(cap / 1_000_000_000, multiplier);
      const syntheticId = (char: string) => "req_" + char.repeat(26);
      const scope = (owner: string, attempt = "fixture:step:1") => ({
        owner,
        attempt,
        producer: "language" as const,
        model,
        tariff: hash([providerAuthority, keyScope, model, cap, multiplier]),
      });
      type Scope = ReturnType<typeof scope>;
      for (const owner of [
        "known",
        "missing",
        "other",
        "held",
        "race",
        "cancelled",
        "late",
      ]) {
        await observer`insert into users(id,username,plan,credit_balance_cents,plan_grant_balance_cents,billing_cycle_anchor)
          values(${owner},${owner},'builder_monthly',3,0,now())`;
        await observer`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at)
          values(${owner + "-lot"},${owner},'purchased',3,3,now()+interval '20 days')`;
        expect((await reserveStagedCredit(scope(owner), maximum)).outcome).toBe(
          "reserved",
        );
        if (owner === "held") continue;
        if (owner === "cancelled") {
          expect(
            (await transitionStagedCredit(scope(owner), "cancel")).outcome,
          ).toBe("cancelled");
          continue;
        }
        expect(
          (await transitionStagedCredit(scope(owner), "dispatch")).outcome,
        ).toBe("dispatch_once");
      }
      // Only trusted transport may invoke attach with the response-header ID.
      // This fixture cannot establish that authority in a real adapter.
      const attach = (
        client: typeof observer,
        s: Scope,
        requestId: string,
        quotedCap = cap,
        auth = providerAuthority,
        key = keyScope,
        failBeforeCommit = false,
      ) =>
        client.begin(async (tx) => {
          if (
            !/^req_[A-Z0-9]{26}$/.test(requestId) ||
            quotedCap !== cap ||
            auth !== providerAuthority ||
            key !== keyScope ||
            s.tariff !== scope(s.owner, s.attempt).tariff
          )
            return "conflict";
          // Same owner-before-hold lock order as the existing credit authority.
          await tx`select id from users where id=${s.owner} for update`;
          const [hold] = await tx`select id,state from credit_operation_holds
          where owner=${s.owner} and attempt=${s.attempt} and producer=${s.producer}
          and model=${s.model} and tariff=${s.tariff} and maximum_micros=${maximum}
          for update`;
          if (!hold || !["dispatched", "unknown"].includes(hold.state))
            return "conflict";
          const [inserted] = await tx`insert into fixture_request_binding
          (hold_id,owner,provider_authority,sending_key_scope,provider_request_id,cap_nanousd)
          values(${hold.id},${s.owner},${auth},${key},${requestId},${quotedCap})
          on conflict do nothing returning hold_id`;
          if (inserted) {
            if (failBeforeCommit) throw new Error("Synthetic rollback");
            return "bound";
          }
          const [existing] =
            await tx`select hold_id from fixture_request_binding where
          hold_id=${hold.id} and owner=${s.owner} and provider_authority=${auth}
          and sending_key_scope=${key} and provider_request_id=${requestId}
          and cap_nanousd=${quotedCap}`;
          return existing ? "duplicate" : "conflict";
        });
      const readBinding = async (client: typeof observer, s: Scope) => {
        const [row] =
          await client`select b.provider_request_id,b.provider_authority,b.sending_key_scope,b.cap_nanousd
          from fixture_request_binding b join credit_operation_holds h on h.id=b.hold_id and h.owner=b.owner
          where h.owner=${s.owner} and h.attempt=${s.attempt} and h.producer=${s.producer}
          and h.model=${s.model} and h.tariff=${s.tariff} and h.maximum_micros=${maximum}
          and b.provider_authority=${providerAuthority} and b.sending_key_scope=${keyScope} and b.cap_nanousd=${cap}`;
        return row ?? null;
      };
      const known = scope("known");
      const missing = scope("missing");
      expect(await attach(observer, scope("held"), syntheticId("H"))).toBe(
        "conflict",
      );
      expect(await attach(observer, scope("cancelled"), syntheticId("C"))).toBe(
        "conflict",
      );
      expect(await attach(observer, known, "not-an-id")).toBe("conflict");
      expect(await attach(observer, known, syntheticId("A"), cap + 1)).toBe(
        "conflict",
      );
      expect(
        await attach(observer, known, syntheticId("A"), cap, hash("other")),
      ).toBe("conflict");
      expect(
        await attach(
          observer,
          known,
          syntheticId("A"),
          cap,
          providerAuthority,
          hash("other-key"),
        ),
      ).toBe("conflict");
      expect(
        await attach(
          observer,
          { ...known, tariff: hash("new tariff") },
          syntheticId("A"),
        ),
      ).toBe("conflict");
      expect(
        await attach(observer, { ...known, model: "other" }, syntheticId("A")),
      ).toBe("conflict");
      const writer = postgres({ ...opts, database });
      clients.push(writer);
      expect(await attach(writer, known, syntheticId("A"))).toBe("bound");
      expect(await attach(observer, known, syntheticId("A"))).toBe("duplicate");
      expect(await attach(observer, known, syntheticId("B"))).toBe("conflict");
      expect(await attach(observer, scope("other"), syntheticId("A"))).toBe(
        "conflict",
      );
      expect((await transitionStagedCredit(known, "unknown")).outcome).toBe(
        "unknown",
      );
      expect((await transitionStagedCredit(missing, "unknown")).outcome).toBe(
        "unknown",
      );
      // Close the binding writer; new client/readback simulates loss of its
      // in-process memory, not an actual provider or process restart.
      expect(await attach(writer, known, syntheticId("A"))).toBe("duplicate");
      await writer.end();
      clients.splice(clients.indexOf(writer), 1);
      const restarted = postgres({ ...opts, database });
      clients.push(restarted);
      expect(await readBinding(restarted, known)).toEqual({
        provider_request_id: syntheticId("A"),
        provider_authority: providerAuthority,
        sending_key_scope: keyScope,
        cap_nanousd: String(cap),
      });
      expect(await readBinding(restarted, missing)).toBeNull();
      expect(await readBinding(restarted, scope("other"))).toBeNull();
      expect(
        await readBinding(restarted, { ...known, attempt: "fixture:step:2" }),
      ).toBeNull();
      expect(
        await readBinding(restarted, { ...known, tariff: hash("new tariff") }),
      ).toBeNull();
      expect((await transitionStagedCredit(missing, "dispatch")).outcome).toBe(
        "not_permitted",
      );
      expect((await transitionStagedCredit(missing, "cancel")).outcome).toBe(
        "not_permitted",
      );
      expect((await reserveStagedCredit(missing, maximum)).outcome).toBe(
        "duplicate",
      );
      expect(
        (await reserveStagedCredit(scope("missing", "fixture:step:2"), maximum))
          .outcome,
      ).toBe("insufficient");
      const late = scope("late");
      expect((await transitionStagedCredit(late, "unknown")).outcome).toBe(
        "unknown",
      );
      await expect(
        attach(
          restarted,
          late,
          syntheticId("L"),
          cap,
          providerAuthority,
          keyScope,
          true,
        ),
      ).rejects.toThrow("Synthetic rollback");
      expect(await readBinding(observer, late)).toBeNull();
      expect(await attach(restarted, late, syntheticId("L"))).toBe("bound");
      expect(await attach(observer, late, syntheticId("L"))).toBe("duplicate");
      expect(await attach(observer, late, syntheticId("A"))).toBe("conflict");
      // Two simultaneous candidate IDs for one dispatched hold are exclusive.
      const raced = await Promise.all([
        attach(observer, scope("race"), syntheticId("D")),
        attach(restarted, scope("race"), syntheticId("E")),
      ]);
      expect(raced.sort()).toEqual(["bound", "conflict"]);
      // A real authenticated terminal receipt must be independently validated
      // first; this is only a synthetic exact financial record.
      const recovered = await readBinding(restarted, known);
      const billed = billedUsageMicros(5_000_000 / 1_000_000_000, multiplier);
      const receipt = {
        key: hash([providerAuthority, recovered!.provider_request_id]),
        digest: hash([
          known,
          keyScope,
          cap,
          recovered!.provider_request_id,
          billed,
        ]),
        billedMicros: billed,
      };
      expect((await settleStagedCredit(known, receipt)).outcome).toBe(
        "settled",
      );
      expect((await settleStagedCredit(known, receipt)).outcome).toBe(
        "duplicate",
      );
      const [ledger] =
        await observer`select (select count(*)::int from billing_usage_events) journal,
        (select count(*)::int from credit_transactions where type='usage_debit') debits,
        (select credit_balance_cents from users where id='known') balance,
        (select state from credit_operation_holds where owner='missing') missing_state,
        (select count(*)::int from fixture_request_binding) binding_count`;
      expect(ledger).toEqual({
        journal: 1,
        debits: 1,
        balance: 2,
        missing_state: "unknown",
        binding_count: 3,
      });
      expect(sharedCreditHoldAuthorityReady()).toBe(false);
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

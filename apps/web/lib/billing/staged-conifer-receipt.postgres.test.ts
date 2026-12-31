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
  "dormant Conifer receipt contract: strict synthetic immediate settlement",
  async () => {
    const database = `entry_conifer_hold_${crypto.randomUUID().replaceAll("-", "")}`;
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
      // Fictional provider account and identifiers, never a real request.
      // The fixed origin and key scope come from trusted fixture transport,
      // not from response JSON. Real recovery lacks durable provider-ID binding.
      const origin = "https://fixture.invalid";
      const key = "key_fixture";
      const model = "fixture-named-model";
      const cap = 15_000_000;
      const multiplier = 0.5;
      const maximum = billedUsageMicros(cap / 1_000_000_000, multiplier);
      expect(maximum).toBe(30_000);
      const base = {
        id: "req_fixture",
        key,
        requested: model,
        model,
        provider: "fixture-provider",
        status: 200,
        duration_ms: 100,
        at_ms: 1000,
        settled_at_ms: 1100,
        outcome: "completed",
        funding: "prepaid",
        tier: "standard",
        own_key: false,
        estimated: false,
        family: "chat",
        input_tokens: 2000,
        output_tokens: 1000,
        cost_nanousd: 5_000_000,
        charged_nanousd: 5_000_000,
        list_cost_nanousd: 5_000_000,
        discount_bps: 0,
        unpriced: [] as unknown[],
        attempts: [] as unknown[],
        lines: [
          {
            meter: "input_tokens",
            units: 2000,
            price_nanousd: 1_000_000_000,
            cost_nanousd: 2_000_000,
          },
          {
            meter: "output_tokens",
            units: 1000,
            price_nanousd: 3_000_000_000,
            cost_nanousd: 3_000_000,
          },
        ],
      };
      const scope = (owner: string) => ({
        owner,
        attempt: "fixture:step:1",
        producer: "language" as const,
        model,
        tariff: hash([origin, key, model, cap, multiplier, "standard"]),
      });
      type Scope = ReturnType<typeof scope>;
      type Receipt = typeof base & { router?: string; fallback_step?: number };
      // Only a controlled immediate response/receipt lookup pair is accepted.
      // The fixture never claims a client supplied request ID is trusted.
      const verify = (
        s: Scope,
        header: string | null,
        status: number,
        receipt: Receipt | null,
        authenticated: boolean,
        dispatchedScope: Scope,
      ) => {
        if (
          hash(s) !== hash(dispatchedScope) ||
          s.tariff !== scope(s.owner).tariff ||
          !authenticated ||
          status !== 200 ||
          !header ||
          !receipt ||
          receipt.id !== header ||
          receipt.key !== key ||
          receipt.requested !== s.model ||
          receipt.model !== s.model ||
          receipt.family !== "chat" ||
          receipt.funding !== "prepaid" ||
          receipt.own_key !== false ||
          receipt.estimated !== false ||
          receipt.outcome !== "completed" ||
          receipt.status !== 200 ||
          receipt.router !== undefined ||
          receipt.fallback_step !== undefined ||
          receipt.tier !== "standard" ||
          receipt.discount_bps !== 0 ||
          !Number.isSafeInteger(receipt.at_ms) ||
          !Number.isSafeInteger(receipt.settled_at_ms) ||
          receipt.settled_at_ms < receipt.at_ms ||
          receipt.unpriced.length !== 0 ||
          receipt.attempts.length !== 0 ||
          !Number.isSafeInteger(receipt.charged_nanousd) ||
          receipt.charged_nanousd < 0 ||
          receipt.charged_nanousd > cap ||
          receipt.cost_nanousd !== receipt.charged_nanousd ||
          receipt.list_cost_nanousd !== receipt.charged_nanousd
        )
          return null;
        // Deliberately narrow fixture only: two standard meters without cache
        // or discounts. Other documented shapes remain unsupported.
        const [input, output] = receipt.lines;
        if (
          receipt.lines.length !== 2 ||
          input?.meter !== "input_tokens" ||
          output?.meter !== "output_tokens" ||
          input.units !== receipt.input_tokens ||
          output.units !== receipt.output_tokens
        )
          return null;
        for (const line of receipt.lines) {
          if (
            ![line.units, line.price_nanousd, line.cost_nanousd].every(
              (n) => Number.isSafeInteger(n) && n >= 0,
            )
          )
            return null;
          /* eslint-disable unicorn/prefer-bigint-literals -- The web tsconfig targets ES2017. */
          if (
            (BigInt(line.units) * BigInt(line.price_nanousd) +
              BigInt(500_000)) /
              BigInt(1_000_000) !==
            BigInt(line.cost_nanousd)
          )
            return null;
          /* eslint-enable unicorn/prefer-bigint-literals */
        }
        if (
          input.cost_nanousd + output.cost_nanousd !==
          receipt.charged_nanousd
        )
          return null;
        return {
          key: hash([origin, key, header]),
          digest: hash([s, header, receipt]),
          billedMicros: billedUsageMicros(
            receipt.charged_nanousd / 1_000_000_000,
            multiplier,
          ),
        };
      };
      let posts = 0;
      let reads = 0;
      const drive = async (
        owner: string,
        alteration: Partial<Receipt> = {},
        options: {
          missing?: boolean;
          http?: number;
          authenticated?: boolean;
        } = {},
      ) => {
        const s = scope(owner);
        const held = await reserveStagedCredit(s, maximum);
        if (held.outcome !== "reserved") return held.outcome;
        const dispatch = await transitionStagedCredit(s, "dispatch");
        if (dispatch.outcome !== "dispatch_once") return dispatch.outcome;
        posts++;
        // Construct a synthetic transport envelope, but never transmit it.
        const request = new Request(origin + "/v1/chat/completions", {
          method: "POST",
          headers: { "x-conifer-max-cost-nanousd": String(cap) },
          body: JSON.stringify({ model: s.model, max_completion_tokens: 1000 }),
        });
        expect(request.headers.get("x-conifer-max-cost-nanousd")).toBe(
          "15000000",
        );
        expect(await request.json()).toEqual({
          model: s.model,
          max_completion_tokens: 1000,
        });
        const header = options.missing ? null : "req_" + owner;
        if (header) reads++;
        const receipt = verify(
          s,
          header,
          options.http ?? 200,
          { ...base, id: "req_" + owner, ...alteration },
          options.authenticated !== false,
          s,
        );
        if (!receipt)
          return (await transitionStagedCredit(s, "unknown")).outcome;
        return (await settleStagedCredit(s, receipt)).outcome;
      };
      const invalid: [
        string,
        Partial<Receipt>,
        { missing?: boolean; http?: number; authenticated?: boolean },
      ][] = [
        ["missing", {}, { missing: true }],
        ["refused", {}, { http: 422 }],
        ["notfound", {}, { http: 404 }],
        ["auth", {}, { authenticated: false }],
        ["different-id", { id: "req_other" }, {}],
        ["different-key", { key: "key_other" }, {}],
        ["other-model", { model: "other" }, {}],
        ["router", { router: "auto" }, {}],
        ["fallback", { fallback_step: 1 }, {}],
        ["byok", { own_key: true, funding: "own_key" }, {}],
        ["estimated", { estimated: true }, {}],
        ["unpriced", { unpriced: [{ meter: "unknown", units: 1 }] }, {}],
        ["nonfinal", { outcome: "lost" }, {}],
        ["unsettled", { settled_at_ms: 0 }, {}],
        [
          "overbound",
          {
            charged_nanousd: 16_000_000,
            cost_nanousd: 16_000_000,
            list_cost_nanousd: 16_000_000,
            input_tokens: 13000,
            lines: [
              { ...base.lines[0]!, units: 13000, cost_nanousd: 13_000_000 },
              base.lines[1]!,
            ],
          },
          {},
        ],
        ["inconsistent", { cost_nanousd: 0 }, {}],
        ["unknown-lines", { lines: [] }, {}],
        ["retry", { attempts: [{ failure: "timeout", whole: false }] }, {}],
      ];
      for (const owner of ["good", ...invalid.map(([owner]) => owner)]) {
        await observer`insert into users(id,username,plan,credit_balance_cents,plan_grant_balance_cents,billing_cycle_anchor)
          values(${owner},${owner},'builder_monthly',3,0,now())`;
        await observer`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at)
          values(${owner + "-lot"},${owner},'purchased',3,3,now()+interval '20 days')`;
      }
      expect(await drive("good")).toBe("settled");
      expect(await drive("good")).toBe("duplicate");
      const verified = verify(
        scope("good"),
        "req_good",
        200,
        { ...base, id: "req_good" },
        true,
        scope("good"),
      )!;
      expect((await settleStagedCredit(scope("good"), verified)).outcome).toBe(
        "duplicate",
      );
      expect(
        (
          await settleStagedCredit(scope("good"), {
            ...verified,
            billedMicros: 10001,
          })
        ).outcome,
      ).toBe("conflict");
      for (const [owner, changes, opts] of invalid) {
        expect(await drive(owner, changes, opts)).toBe("unknown");
        expect(await drive(owner, changes, opts)).toBe("duplicate");
        expect(
          (await transitionStagedCredit(scope(owner), "cancel")).outcome,
        ).toBe("not_permitted");
        expect(
          (
            await reserveStagedCredit(
              { ...scope(owner), attempt: "fixture:step:2" },
              maximum,
            )
          ).outcome,
        ).toBe("insufficient");
      }
      expect(posts).toBe(1 + invalid.length);
      expect(reads).toBe(invalid.length);
      const [ledger] = await observer`select
        (select count(*)::int from billing_usage_events) journal,
        (select count(*)::int from credit_transactions where type='usage_debit') debits,
        (select count(*)::int from credit_operation_holds where state='unknown' and receipt_key is null) unknown,
        (select credit_balance_cents from users where id='good') balance`;
      expect(ledger).toEqual({
        journal: 1,
        debits: 1,
        unknown: invalid.length,
        balance: 2,
      });
      expect(verified.billedMicros).toBe(10_000);
      expect(base.charged_nanousd).toBe(5_000_000); // $0.005 provider vs $0.01 retail.
      expect(
        verify(
          scope("missing"),
          "req_good",
          200,
          { ...base, id: "req_good" },
          true,
          scope("good"),
        ),
      ).toBeNull();
      expect(
        verify(
          { ...scope("good"), tariff: hash("other-tariff") },
          "req_good",
          200,
          { ...base, id: "req_good" },
          true,
          scope("good"),
        ),
      ).toBeNull();
      // Existing schema cannot durably bind a response ID before verified
      // settlement: even a receipt digest is prohibited while unknown.
      await expect(
        observer`update credit_operation_holds set receipt_key=${hash([origin, key, "req_notfound"])} where owner='notfound'`,
      ).rejects.toThrow("credit_operation_holds_receipt_shape");
      const [unbound] =
        await observer`select state,receipt_key from credit_operation_holds where owner='notfound'`;
      expect(unbound).toEqual({ state: "unknown", receipt_key: null });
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

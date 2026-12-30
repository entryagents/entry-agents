import { createHash } from "node:crypto";
import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { generateText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../db/schema";
import {
  billedUsageMicros,
  getDefaultModelDealsConfig,
  getQuotedModelCreditMultiplier,
  parseQuotedModelCreditMultiplier,
  serializeModelCreditTariff,
} from "./model-deals";

const rawPort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const parsed = rawPort && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
const port = parsed > 0 && parsed <= 65535 ? parsed : 0;
const user = process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres";
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

test.skipIf(!port)(
  "dormant language producer: actual AI SDK synthetic effect shares one owner hold and exact quote",
  async () => {
    const database = `entry_language_hold_${crypto.randomUUID().replaceAll("-", "")}`;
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
      const { enforcePlanExpiry } = await import("./credit-ledger");
      expect(sharedCreditHoldAuthorityReady()).toBe(false);
      expect(getRuntimeSharedCreditHoldAuthority()).toBeNull();
      for (const owner of [
        "race",
        "ambiguous",
        "bound",
        "expired",
        "receipt-mismatch",
      ]) {
        const cents = owner === "race" ? 4 : 3;
        const planCents = owner === "expired" ? cents : 0;
        await observer`insert into users(id,username,plan,credit_balance_cents,plan_grant_balance_cents,billing_cycle_anchor)
          values(${owner},${owner},'builder_monthly',${cents},${planCents},now())`;
        await observer`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at)
          values(${owner + "-lot"},${owner},${planCents > 0 ? "plan" : "purchased"},${cents},${cents},now()+interval '20 days')`;
      }
      const modelId = "fixture-language";
      const config = getDefaultModelDealsConfig();
      config.deals = [
        {
          modelId,
          label: modelId,
          category: "frontier",
          byPlan: {},
          defaultRule: {
            enabled: true,
            stretchMultiplier: 1,
            creditValueMultiplier: 0.5,
          },
        },
      ];
      const tariff = serializeModelCreditTariff("builder_monthly", config);
      const multiplier = parseQuotedModelCreditMultiplier(
        getQuotedModelCreditMultiplier(tariff, modelId),
      );
      expect(multiplier).toBe(0.5);
      // Fixture-only upper bound: exact controlled input bound + hard output
      // bound at the synthetic provider's immutable rates, no cache discounts,
      // tools or retries. Live admission cannot infer this from last-step usage.
      const price = { input: 100, output: 300 };
      const maxInput = 60;
      const maxOutput = 30;
      const costFor = (input: number, output: number) =>
        billedUsageMicros(
          (input * price.input + output * price.output) / 1_000_000,
          multiplier,
        );
      const maximum = costFor(maxInput, maxOutput);
      expect(maximum).toBe(30000);
      const scope = (owner: string, step: number, quoted = tariff) => ({
        owner,
        attempt: `wrun_fixture:main-step:${step}`,
        producer: "language" as const,
        model: modelId,
        tariff: hash([
          "entry-synthetic-language-v1",
          quoted,
          price,
          maxInput,
          maxOutput,
        ]),
      });
      type Scope = ReturnType<typeof scope>;
      let providerCalls = 0;
      const providerReceipts = new Map<
        string,
        {
          key: string;
          digest: string;
          billedMicros: number;
        }
      >();
      const synthetic = async (input: {
        scope: Scope;
        mode?: "timeout" | "over-bound" | "wrong-receipt";
        waitForOtherAdmission?: () => Promise<void>;
        beforeSettle?: () => Promise<void>;
      }) => {
        const reserved = await reserveStagedCredit(input.scope, maximum);
        if (reserved.outcome !== "reserved") return reserved.outcome;
        const authorized = await transitionStagedCredit(
          input.scope,
          "dispatch",
        );
        if (authorized.outcome !== "dispatch_once") return authorized.outcome;
        const receiptId =
          "fixture-" + hash([input.scope.owner, input.scope.attempt]);
        const model = new MockLanguageModelV3({
          modelId,
          provider: "fixture-only",
          doGenerate: async (options) => {
            providerCalls++;
            expect(options.maxOutputTokens).toBe(maxOutput);
            if (input.waitForOtherAdmission)
              await input.waitForOtherAdmission();
            if (input.mode === "timeout")
              throw new Error("Synthetic ambiguous provider result");
            const output = input.mode === "over-bound" ? 60 : 10;
            return {
              content: [{ type: "text", text: "Synthetic language result" }],
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: {
                  total: 20,
                  noCache: 20,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: { total: output, text: output, reasoning: 0 },
              },
              response: {
                id:
                  input.mode === "wrong-receipt"
                    ? "different-fixture-receipt"
                    : receiptId,
                modelId,
                timestamp: new Date(0),
              },
              warnings: [],
            };
          },
        });
        let result: Awaited<ReturnType<typeof generateText>>;
        try {
          result = await generateText({
            model,
            prompt: "Synthetic input",
            maxOutputTokens: maxOutput,
            maxRetries: 0,
          });
        } catch {
          await transitionStagedCredit(input.scope, "unknown");
          return "unknown";
        }
        const { inputTokens, outputTokens } = result.usage;
        // The fixture knows the exact synthetic provider response identity
        // and usage, not a gateway ID invented by the SDK or a catalog estimate.
        if (
          result.response.id !== receiptId ||
          result.response.modelId !== modelId ||
          inputTokens === undefined ||
          outputTokens === undefined ||
          !Number.isSafeInteger(inputTokens) ||
          inputTokens < 0 ||
          !Number.isSafeInteger(outputTokens) ||
          outputTokens < 0
        ) {
          await transitionStagedCredit(input.scope, "unknown");
          return "unknown";
        }
        const billedMicros = costFor(inputTokens, outputTokens);
        const receipt = {
          key: hash(["fixture-provider", receiptId]),
          digest: hash([
            input.scope,
            receiptId,
            inputTokens,
            outputTokens,
            billedMicros,
          ]),
          billedMicros,
        };
        providerReceipts.set(input.scope.owner, receipt);
        if (input.beforeSettle) await input.beforeSettle();
        return (await settleStagedCredit(input.scope, receipt)).outcome;
      };
      // Keep the winning effect pending until the other owner-locked
      // admission has finished, proving contention before provider dispatch.
      let releaseAdmission!: () => void;
      const otherAdmission = new Promise<void>((resolve) => {
        releaseAdmission = resolve;
      });
      const first = synthetic({
        scope: scope("race", 1),
        waitForOtherAdmission: () => otherAdmission,
      });
      const second = synthetic({
        scope: scope("race", 2),
        waitForOtherAdmission: () => otherAdmission,
      });
      try {
        const denied = await Promise.race([first, second]);
        expect(denied).toBe("insufficient");
        // The same owner balance is shared with existing image/compute
        // producer holds while the admitted language effect remains pending.
        expect(
          (
            await reserveStagedCredit(
              {
                owner: "race",
                attempt: hash("fixture-image"),
                producer: "image",
                model: "fixture-image",
                tariff: hash("fixture-image-tariff"),
              },
              20000,
            )
          ).outcome,
        ).toBe("insufficient");
        expect(
          (
            await reserveStagedCredit(
              {
                owner: "race",
                attempt: "fixture-compute",
                producer: "sandbox",
                model: "fixture-compute",
                tariff: hash("fixture-compute-tariff"),
              },
              20000,
            )
          ).outcome,
        ).toBe("insufficient");
      } finally {
        releaseAdmission();
      }
      expect((await Promise.all([first, second])).sort()).toEqual([
        "insufficient",
        "settled",
      ]);
      const [winner] =
        await observer`select attempt,state,maximum_micros,billed_micros,charged_cents from credit_operation_holds where owner='race'`;
      expect(winner).toMatchObject({
        state: "settled",
        maximum_micros: 30000,
        billed_micros: 10000,
        charged_cents: 1,
      });
      const winningScope = scope("race", winner.attempt.endsWith(":1") ? 1 : 2);
      expect(await synthetic({ scope: winningScope })).toBe("duplicate");
      expect(providerCalls).toBe(1);
      const paid = providerReceipts.get("race")!;
      expect(
        (
          await Promise.all([
            settleStagedCredit(winningScope, paid),
            settleStagedCredit(winningScope, paid),
          ])
        ).map((r) => r.outcome),
      ).toEqual(["duplicate", "duplicate"]);
      expect(
        (
          await settleStagedCredit(winningScope, {
            ...paid,
            billedMicros: paid.billedMicros + 1,
          })
        ).outcome,
      ).toBe("conflict");
      const [raceLedger] =
        await observer`select credit_balance_cents balance,(select count(*)::int from billing_usage_events where user_id='race') journal,(select count(*)::int from credit_transactions where user_id='race' and type='usage_debit') debits from users where id='race'`;
      expect(raceLedger).toEqual({ balance: 3, journal: 1, debits: 1 });

      expect(
        await synthetic({ scope: scope("ambiguous", 1), mode: "timeout" }),
      ).toBe("unknown");
      expect(
        await synthetic({ scope: scope("ambiguous", 1), mode: "timeout" }),
      ).toBe("duplicate");
      expect(await synthetic({ scope: scope("ambiguous", 2) })).toBe(
        "insufficient",
      );
      expect(
        (await transitionStagedCredit(scope("ambiguous", 1), "cancel")).outcome,
      ).toBe("not_permitted");
      expect(
        await synthetic({
          scope: scope("receipt-mismatch", 1),
          mode: "wrong-receipt",
        }),
      ).toBe("unknown");
      expect(providerCalls).toBe(3);
      const unknowns = Array.from(
        await observer`select owner,state,receipt_key from credit_operation_holds where owner in ('ambiguous','receipt-mismatch') order by owner`,
      );
      expect(unknowns).toEqual([
        { owner: "ambiguous", state: "unknown", receipt_key: null },
        { owner: "receipt-mismatch", state: "unknown", receipt_key: null },
      ]);
      expect(
        await synthetic({ scope: scope("bound", 1), mode: "over-bound" }),
      ).toBe("blocked");
      expect(await synthetic({ scope: scope("bound", 2) })).toBe(
        "blocked_account",
      );
      const [bounded] =
        await observer`select state,billed_micros,blocked_reason from credit_operation_holds where owner='bound'`;
      expect(bounded).toEqual({
        state: "blocked",
        billed_micros: 40000,
        blocked_reason: "receipt_exceeds_bound",
      });

      const original = scope("expired", 1);
      expect(
        await synthetic({
          scope: original,
          beforeSettle: async () => {
            config.deals[0]!.defaultRule.creditValueMultiplier = 0.25;
            const newer = serializeModelCreditTariff("builder_monthly", config);
            expect(getQuotedModelCreditMultiplier(newer, modelId)).toBe("0.25");
            expect(
              (await reserveStagedCredit(scope("expired", 1, newer), maximum))
                .outcome,
            ).toBe("conflict");
            // Expire the actual old paid grant. A later *synthetic* one-time pass
            // cannot replace the original reserved lot for this incurred effect.
            await observer`update users set billing_cycle_anchor=now()-interval '60 days' where id='expired'`;
            await observer`update credit_lots set expires_at=now()-interval '1 day' where id='expired-lot'`;
            expect((await enforcePlanExpiry("expired"))?.plan).toBe("free");
            await observer`update users set plan='builder_monthly',credit_balance_cents=3,plan_grant_balance_cents=3,billing_cycle_anchor=now() where id='expired'`;
            await observer`insert into credit_lots(id,user_id,kind,original_cents,remaining_cents,expires_at)
          values('fresh-paid-pass','expired','plan',3,3,now()+interval '20 days')`;
          },
        }),
      ).toBe("blocked");
      const [expired] =
        await observer`select h.state,h.billed_micros,h.blocked_reason,u.credit_balance_cents balance,
        (select remaining_cents from credit_lots where id='fresh-paid-pass') new_pass
        from credit_operation_holds h join users u on u.id=h.owner where h.owner='expired'`;
      expect(expired).toEqual({
        state: "blocked",
        billed_micros: 10000,
        blocked_reason: "original_lot_expired_or_changed",
        balance: 3,
        new_pass: 3,
      });
      expect(
        (await reserveStagedCredit(scope("expired", 2), maximum)).outcome,
      ).toBe("blocked_account");
      const [unsettled] =
        await observer`select count(*)::int as journal from billing_usage_events where user_id in ('ambiguous','bound','expired','receipt-mismatch')`;
      expect(unsettled.journal).toBe(0);
      expect(providerCalls).toBe(5);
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

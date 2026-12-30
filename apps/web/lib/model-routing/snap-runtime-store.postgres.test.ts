import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../db/schema";
import { buildSnapRequest, makeShadowState } from "./snap-decision";
import type { SnapPilotTurn } from "./snap-runtime-store";

const rawPort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const port = rawPort && /^[0-9]{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
const migrations = join(
  dirname(fileURLToPath(import.meta.url)),
  "../db/migrations",
);
const catalog = {
  object: "list",
  data: [
    {
      id: "subq-snap-1.3",
      modelType: "decision",
      protocols: ["subq-decisions"],
      context_window: 393216,
      cost: { input: 0.04, output: 0 },
      required_max_cost_usd: { text: 0.01572864 },
    },
  ],
};
const state = makeShadowState({
  prompt: "Implement private secret@example.invalid",
  balanceCents: 321,
});

function nativeReceipt(id: string, low = false) {
  return {
    model: "subq-snap-1.3",
    gateway: {
      request_id: id,
      cost_basis: "known_input_tokens",
      estimated_cost_usd: 0.000004,
    },
    usage: { input_tokens: 100, output_tokens: 0 },
    answers: {
      family: {
        type: "choice",
        choice: "coding",
        probabilities: {
          conversation: 0.01,
          coding: 0.95,
          review: 0.01,
          research: 0.01,
          creative: 0.01,
          other: 0.01,
        },
        confidence: low ? 0.4 : 0.9,
      },
      complexity: {
        type: "choice",
        choice: "routine",
        probabilities: { routine: 0.9, complex: 0.05, uncertain: 0.05 },
        confidence: 0.85,
      },
    },
    secret: "fixture-provider-untrusted-raw-output",
  };
}

test.skipIf(!port || port > 65535)(
  "real PostgreSQL native Snap one-shot sponsor pilot: consent, immutable request, paid receipt, unknown and replay fences",
  async () => {
    const database = `entry_snap_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = {
      host: "127.0.0.1",
      port,
      user: process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres",
      max: 10,
      connect_timeout: 3,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    let sql: ReturnType<typeof postgres> | undefined;
    let created = false;
    const names = [
      "ENTRY_SNAP_RUNTIME_ENABLED",
      "ENTRY_SNAP_RUNTIME_OWNER_ID",
      "ENTRY_SNAP_RUNTIME_KEY",
      "ENTRY_SNAP_RUNTIME_CAP_MICROS",
      "ENTRY_SNAP_EVALUATION_KEY",
      "ENTRY_SNAP_EVALUATION_KEY_FINGERPRINT",
      "GATEWAY_API_KEY",
    ] as const;
    const prior = Object.fromEntries(
      names.map((name) => [name, process.env[name]]),
    );
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      sql = postgres({ ...opts, database });
      for (const file of (await readdir(migrations))
        .filter(
          (n) => /^[0-9]{4}_.*[.]sql$/.test(n) && Number(n.slice(0, 4)) <= 115,
        )
        .sort()) {
        for (const statement of (
          await readFile(join(migrations, file), "utf8")
        ).split("--> statement-breakpoint")) {
          if (statement.trim()) await sql.unsafe(statement);
        }
      }
      const db = drizzle(sql, { schema });
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db }));
      const { getSnapPilotConfig } = await import("./snap-runtime-config");
      const {
        setSnapPilotConsent,
        getSnapPilotConsent,
        getSnapPilotPreviewAvailability,
        claimSnapRuntimeDispatch,
        settleSnapRuntimeDispatch,
        pruneExpiredSnapPilotData,
      } = await import("./snap-runtime-store");
      const {
        getOwnSnapTrainingStatus,
        setOwnSnapTrainingConsent,
        exportOwnSnapTrainingPage,
        recordOwnSnapExecutionObservation,
      } = await import("./snap-training-store");
      const { projectSnapExecutionObservation } =
        await import("./snap-training-execution");
      const { runSnapRuntimeShadow } = await import("./snap-runtime-service");
      const client = sql;
      for (const id of ["owner", "other"]) {
        await client`insert into users(id,username,is_admin) values(${id},${id},true)`;
        await client`insert into sessions(id,user_id,title,kind) values(${id + "-session"},${id},'fixture','interactive')`;
        await client`insert into chats(id,session_id,title,status) values(${id + "-chat"},${id + "-session"},'fixture','running')`;
      }
      const turn = async (
        suffix: string,
        owner = "owner",
      ): Promise<SnapPilotTurn> => {
        const input = {
          userId: owner,
          sessionId: owner + "-session",
          chatId: owner + "-chat",
          userMessageId: owner + "-input-" + suffix,
          assistantMessageId: owner + "-assistant-" + suffix,
          workflowRunId: owner + "-run-" + suffix,
          baselineModelId: "fixture/baseline",
        };
        await client`insert into chat_messages(id,chat_id,role,parts) values(${input.userMessageId},${input.chatId},'user','[]'::jsonb)`;
        await client`update chats set active_stream_id=${input.workflowRunId},active_assistant_identity=${JSON.stringify({ workflowRunId: input.workflowRunId, assistantMessageId: input.assistantMessageId })}::jsonb where id=${input.chatId}`;
        return input;
      };
      let gets = 0,
        posts = 0;
      const fake = (
        kind:
          | "ok"
          | "low"
          | "lost"
          | "duplicate"
          | "bad-preflight"
          | "revoke"
          | "stale-cap",
        receiptId = "receipt-native-fixture-001",
      ) =>
        (async (url: RequestInfo | URL, init?: RequestInit) => {
          expect([
            "https://gateway.entry-agents.dev/v1/decision-models",
            "https://gateway.entry-agents.dev/v1/systemone",
          ]).toContain(String(url));
          if (init?.method === "GET") {
            gets++;
            if (kind === "bad-preflight")
              return new Response("{}", { status: 503 });
            if (kind === "revoke") await setSnapPilotConsent("owner", false);
            if (kind === "stale-cap")
              process.env.ENTRY_SNAP_RUNTIME_CAP_MICROS = "100000";
            return Response.json(catalog);
          }
          expect(init?.method).toBe("POST");
          if (!init) throw new Error("Missing fixture POST init");
          posts++;
          const operation = new Headers(init.headers).get("Idempotency-Key");
          expect(new Headers(init.headers).get("Authorization")).toBe(
            "Bearer fixture-native-runtime-key",
          );
          const [row] =
            await client`select status,request_body,accounted_micros from snap_runtime_dispatches where operation_id=${operation}`;
          expect(row?.status).toBe("dispatching");
          expect(row?.accounted_micros).toBe(16000);
          expect(row?.request_body).toBe(init.body);
          expect(JSON.parse(String(init.body))).toEqual(
            buildSnapRequest(state),
          );
          expect(String(init.body)).not.toContain("secret@example.invalid");
          if (kind === "lost") return await new Promise<Response>(() => {});
          return Response.json(nativeReceipt(receiptId, kind === "low"), {
            headers: { "x-gateway-request-id": receiptId },
          });
        }) as typeof fetch;
      process.env.ENTRY_SNAP_RUNTIME_OWNER_ID = "owner";
      process.env.ENTRY_SNAP_RUNTIME_KEY = "fixture-native-runtime-key";
      process.env.ENTRY_SNAP_RUNTIME_CAP_MICROS = "64000";
      delete process.env.ENTRY_SNAP_RUNTIME_ENABLED;
      delete process.env.ENTRY_SNAP_EVALUATION_KEY;
      delete process.env.GATEWAY_API_KEY;
      const first = await turn("first");
      await runSnapRuntimeShadow(first, state, { fetchImpl: fake("ok") });
      expect(gets).toBe(0);
      process.env.ENTRY_SNAP_RUNTIME_ENABLED = "1";
      delete process.env.ENTRY_SNAP_EVALUATION_KEY_FINGERPRINT;
      expect(getSnapPilotConfig()).toBeNull();
      process.env.ENTRY_SNAP_EVALUATION_KEY_FINGERPRINT = "A".repeat(64);
      expect(getSnapPilotConfig()).toBeNull();
      const fixtureHash = (value: string) =>
        createHash("sha256").update(value).digest("hex");
      process.env.ENTRY_SNAP_EVALUATION_KEY_FINGERPRINT = fixtureHash(
        "fixture-native-runtime-key",
      );
      expect(getSnapPilotConfig()).toBeNull();
      process.env.ENTRY_SNAP_EVALUATION_KEY_FINGERPRINT = fixtureHash(
        "fixture-distinct-evaluation-key",
      );
      process.env.ENTRY_SNAP_EVALUATION_KEY = "fixture-native-runtime-key";
      expect(getSnapPilotConfig()).toBeNull();
      delete process.env.ENTRY_SNAP_EVALUATION_KEY;
      expect(await setSnapPilotConsent("other", true)).toBe(false);
      await runSnapRuntimeShadow(first, state, { fetchImpl: fake("ok") });
      expect(gets).toBe(0);
      expect(await getSnapPilotPreviewAvailability("owner")).toBe(false);
      expect(await setSnapPilotConsent("owner", true)).toBe(true);
      expect(await getSnapPilotConsent("owner")).toBe(true);
      expect(await getSnapPilotPreviewAvailability("owner")).toBe(true);
      expect(await getSnapPilotPreviewAvailability("other")).toBe(false);
      const foreign = await turn("foreign", "other");
      await runSnapRuntimeShadow(foreign, state, { fetchImpl: fake("ok") });
      await runSnapRuntimeShadow(
        { ...first, assistantMessageId: "wrong" },
        state,
        { fetchImpl: fake("ok") },
      );
      expect(gets).toBe(0);
      await runSnapRuntimeShadow(first, state, { fetchImpl: fake("revoke") });
      expect(posts).toBe(0);
      expect(await getSnapPilotConsent("owner")).toBe(false);
      expect(await getSnapPilotPreviewAvailability("owner")).toBe(false);
      expect(await setSnapPilotConsent("owner", true)).toBe(true);
      await runSnapRuntimeShadow(first, state, {
        fetchImpl: fake("stale-cap"),
      });
      expect(posts).toBe(0);
      process.env.ENTRY_SNAP_RUNTIME_CAP_MICROS = "64000";
      expect(await setOwnSnapTrainingConsent("owner", true)).toBe(true);
      const failed = await turn("preflight");
      await runSnapRuntimeShadow(failed, state, {
        fetchImpl: fake("bad-preflight"),
      });
      const [preflight] =
        await client`select status,accounted_micros,training_eligible,training_revision,execution_observation from snap_runtime_dispatches where user_message_id=${failed.userMessageId}`;
      expect(preflight).toEqual({
        status: "preflight_failed",
        accounted_micros: 0,
        training_eligible: false,
        training_revision: null,
        execution_observation: null,
      });
      expect(await setOwnSnapTrainingConsent("owner", false)).toBe(true);
      const success = await turn("success");
      await Promise.all(
        Array.from({ length: 20 }, () =>
          runSnapRuntimeShadow(success, state, { fetchImpl: fake("ok") }),
        ),
      );
      expect(posts).toBe(1);
      const [paid] =
        await client`select * from snap_runtime_dispatches where user_message_id=${success.userMessageId}`;
      expect(paid?.status).toBe("settled");
      expect(paid?.receipt_id).toBe("receipt-native-fixture-001");
      expect(paid?.accounted_micros).toBe(4);
      expect(paid?.result.labels).toEqual({
        family: "coding",
        complexity: "routine",
      });
      expect(paid?.result.fallbackReason).toBe("shadow_only");
      expect(paid?.training_eligible).toBe(false);
      expect(JSON.stringify(paid)).not.toContain(
        "fixture-provider-untrusted-raw-output",
      );
      expect(JSON.stringify(paid)).not.toContain("secret@example.invalid");
      await runSnapRuntimeShadow(success, state, { fetchImpl: fake("ok") });
      expect(posts).toBe(1);
      expect(await exportOwnSnapTrainingPage("owner", 0)).toBeNull();
      expect(await getOwnSnapTrainingStatus("other")).toBeNull();
      expect(await setOwnSnapTrainingConsent("other", true)).toBe(false);
      expect(await setOwnSnapTrainingConsent("owner", true)).toBe(true);
      expect(await getOwnSnapTrainingStatus("owner")).toEqual({
        enabled: true,
        available: true,
      });
      expect((await exportOwnSnapTrainingPage("owner", 0))?.records).toEqual(
        [],
      );
      const low = await turn("low");
      await runSnapRuntimeShadow(low, state, {
        fetchImpl: fake("low", "receipt-native-fixture-low"),
      });
      const [rejected] =
        await client`select status,result,accounted_micros from snap_runtime_dispatches where user_message_id=${low.userMessageId}`;
      expect(rejected?.status).toBe("settled");
      expect(rejected?.accounted_micros).toBe(4);
      expect(rejected?.result.labels).toBeNull();
      expect(rejected?.result.answers.family.confidence).toBe(0.4);
      const exported = await exportOwnSnapTrainingPage("owner", 0);
      expect(exported?.records).toHaveLength(1);
      expect(exported?.records[0]?.request).toEqual(buildSnapRequest(state));
      expect(exported?.records[0]?.decision.answers?.family.confidence).toBe(
        0.4,
      );
      expect(exported?.records[0]?.decision.labels).toBeNull();
      expect(exported?.records[0]?.evidence.outcome).toBe("not_verified");
      expect(exported?.records[0]?.evidence.execution).toBeNull();
      const observation = projectSnapExecutionObservation("finished", {
        stepBreakdown: [
          {
            stepNumber: 1,
            modelId: "fixture/baseline",
            finishReason: "stop",
            usage: {
              inputTokens: 100,
              outputTokens: 10,
              totalTokens: 110,
              inputTokenDetails: {
                cacheReadTokens: 0,
                cacheWriteTokens: 20,
                noCacheTokens: 80,
              },
              outputTokenDetails: { textTokens: 10, reasoningTokens: 0 },
            },
            cost: 0.002,
            gatewayRouteEvidence: {
              routeIdentity: "gre1_route_" + "a".repeat(64),
              revision: "gre1_rev_" + "b".repeat(64),
              tariffIdentity: "gre1_tariff_" + "c".repeat(64),
            },
          },
        ],
      });
      const execution = { ...low, observation };
      for (const [field, value] of [
        ["userId", "other"],
        ["sessionId", "wrong"],
        ["chatId", "wrong"],
        ["userMessageId", "wrong"],
        ["assistantMessageId", "wrong"],
        ["workflowRunId", "wrong"],
      ] as const)
        expect(
          await recordOwnSnapExecutionObservation({
            ...execution,
            [field]: value,
          }),
        ).toBe(false);
      expect(
        await recordOwnSnapExecutionObservation({ ...success, observation }),
      ).toBe(false);
      expect(await recordOwnSnapExecutionObservation(execution)).toBe(true);
      expect(
        await recordOwnSnapExecutionObservation({
          ...execution,
          observation: { ...observation, outcome: "failed" },
        }),
      ).toBe(false);
      const observed = (await exportOwnSnapTrainingPage("owner", 0))?.records[0]
        ?.evidence;
      expect(observed?.outcome).toBe("not_verified");
      expect(observed?.execution).toEqual(observation);
      expect(JSON.stringify(observed)).not.toContain(low.workflowRunId);
      expect(JSON.stringify(observed)).not.toContain(low.assistantMessageId);

      for (const forbidden of [
        "owner-input-low",
        "owner-chat",
        "receipt-native-fixture-low",
        "fixture-provider-untrusted-raw-output",
        "secret@example.invalid",
        "operationId",
        "requestId",
      ])
        expect(JSON.stringify(exported)).not.toContain(forbidden);
      expect(await exportOwnSnapTrainingPage("other", 0)).toBeNull();
      expect(await exportOwnSnapTrainingPage("owner", 10)).toBeNull();
      expect((await exportOwnSnapTrainingPage("owner", 1))?.records).toEqual(
        [],
      );
      await client`update snap_runtime_dispatches set expires_at=now()-interval '1 second' where user_message_id=${low.userMessageId}`;
      expect((await exportOwnSnapTrainingPage("owner", 0))?.records).toEqual(
        [],
      );
      expect(await pruneExpiredSnapPilotData()).toBe(1);
      expect(
        (
          await client`select request_body,result,training_eligible,training_revision,execution_observation from snap_runtime_dispatches where user_message_id=${low.userMessageId}`
        )[0],
      ).toEqual({
        request_body: null,
        result: null,
        training_eligible: false,
        training_revision: null,
        execution_observation: null,
      });
      expect(await setOwnSnapTrainingConsent("owner", false)).toBe(true);
      expect(await exportOwnSnapTrainingPage("owner", 0)).toBeNull();
      expect(await getSnapPilotConsent("owner")).toBe(true);
      expect(await setOwnSnapTrainingConsent("owner", true)).toBe(true);
      expect((await exportOwnSnapTrainingPage("owner", 0))?.records).toEqual(
        [],
      );
      const revocation = await turn("training-observation-revocation");
      await runSnapRuntimeShadow(revocation, state, {
        fetchImpl: fake("ok", "receipt-native-fixture-training"),
      });
      expect(
        await recordOwnSnapExecutionObservation({ ...revocation, observation }),
      ).toBe(true);
      expect(
        (await exportOwnSnapTrainingPage("owner", 0))?.records[0]?.evidence
          .execution,
      ).toEqual(observation);
      expect(await setOwnSnapTrainingConsent("owner", false)).toBe(true);
      expect(await exportOwnSnapTrainingPage("owner", 0)).toBeNull();
      expect(
        (
          await client`select training_eligible,training_revision,execution_observation from snap_runtime_dispatches where user_message_id=${revocation.userMessageId}`
        )[0],
      ).toEqual({
        training_eligible: false,
        training_revision: null,
        execution_observation: null,
      });
      expect(
        await recordOwnSnapExecutionObservation({ ...revocation, observation }),
      ).toBe(false);
      expect(await setOwnSnapTrainingConsent("owner", true)).toBe(true);
      expect(
        await recordOwnSnapExecutionObservation({ ...revocation, observation }),
      ).toBe(false);
      expect((await exportOwnSnapTrainingPage("owner", 0))?.records).toEqual(
        [],
      );
      const lost = await turn("lost");
      await runSnapRuntimeShadow(lost, state, {
        fetchImpl: fake("lost"),
        timeoutMs: 100,
      });
      const [unknown] =
        await client`select status,accounted_micros from snap_runtime_dispatches where user_message_id=${lost.userMessageId}`;
      expect(unknown).toEqual({ status: "unknown", accounted_micros: 16000 });
      await runSnapRuntimeShadow(lost, state, { fetchImpl: fake("ok") });
      expect(posts).toBe(4);
      const duplicate = await turn("receipt-duplicate");
      await runSnapRuntimeShadow(duplicate, state, {
        fetchImpl: fake("duplicate"),
      });
      const [collision] =
        await client`select status,accounted_micros from snap_runtime_dispatches where user_message_id=${duplicate.userMessageId}`;
      expect(collision).toEqual({ status: "unknown", accounted_micros: 16000 });
      const abandoned = await turn("lost-claim-ack");
      const permit = await claimSnapRuntimeDispatch(
        abandoned,
        state,
        true,
        getSnapPilotConfig()!,
      );
      expect(permit?.status).toBe("dispatching");
      expect(
        await settleSnapRuntimeDispatch(
          { ...permit!, userId: "other" },
          nativeReceipt("receipt-foreign-owner-fixture"),
        ),
      ).toBe(false);
      expect(
        await settleSnapRuntimeDispatch(
          { ...permit!, requestBody: "{}" },
          nativeReceipt("receipt-mismatched-input-fixture"),
        ),
      ).toBe(false);
      // Simulated caller disappears after transaction commit; no subsequent POST.
      await runSnapRuntimeShadow(abandoned, state, { fetchImpl: fake("ok") });
      expect(posts).toBe(5);
      expect((await exportOwnSnapTrainingPage("owner", 0))?.records).toEqual(
        [],
      );
      expect(await setOwnSnapTrainingConsent("owner", false)).toBe(true);
      // Revocation between dispatch and settlement is durable and settlement cannot re-enable it.
      expect(
        await settleSnapRuntimeDispatch(
          permit!,
          nativeReceipt("receipt-post-revocation-fixture"),
        ),
      ).toBe(true);
      expect(
        (
          await client`select training_eligible,training_revision from snap_runtime_dispatches where operation_id=${permit!.operationId}`
        )[0],
      ).toEqual({ training_eligible: false, training_revision: null });
      // Restore full reservation behavior for the original budget exhaustion test: the verified
      // receipt refunded the reserve, so consume that same amount as a new unknown fixture.
      const newUnknown = await turn("after-revoke-unknown");
      const reserve = await claimSnapRuntimeDispatch(
        newUnknown,
        state,
        true,
        getSnapPilotConfig()!,
      );
      expect(reserve?.status).toBe("dispatching");
      const exhausted = await turn("exhausted");
      const getsBefore = gets;
      await runSnapRuntimeShadow(exhausted, state, { fetchImpl: fake("ok") });
      expect(posts).toBe(5);
      expect(gets).toBe(getsBefore);
      process.env.ENTRY_SNAP_RUNTIME_CAP_MICROS = "100000";
      await runSnapRuntimeShadow(exhausted, state, { fetchImpl: fake("ok") });
      expect(posts).toBe(5);
      expect(gets).toBe(getsBefore);
      expect(await getSnapPilotPreviewAvailability("owner")).toBe(false);
      const [budget] =
        await client`select cap_micros,accounted_micros,dispatch_count from snap_sponsor_budgets`;
      expect(budget).toEqual({
        cap_micros: 64000,
        accounted_micros: 48016,
        dispatch_count: 8,
      });
      expect(
        (
          await client`select count(*)::integer as count from billing_usage_events`
        )[0]?.count,
      ).toBe(0);
      expect(
        (await client`select count(*)::integer as count from usage_events`)[0]
          ?.count,
      ).toBe(0);
      await client`update snap_runtime_dispatches set expires_at=now()-interval '1 second' where operation_id=${paid?.operation_id}`;
      delete process.env.ENTRY_SNAP_RUNTIME_ENABLED;
      expect(await pruneExpiredSnapPilotData()).toBe(1);
      const [retained] =
        await client`select request_body,result,receipt_id,accounted_micros from snap_runtime_dispatches where operation_id=${paid?.operation_id}`;
      expect(retained).toEqual({
        request_body: null,
        result: null,
        receipt_id: "receipt-native-fixture-001",
        accounted_micros: 4,
      });
      await client`delete from chat_messages where id=${success.userMessageId}`;
      expect(
        (await client`select accounted_micros from snap_sponsor_budgets`)[0]
          ?.accounted_micros,
      ).toBe(48016);
      // User input removal, chat removal and account removal never refund
      // sponsor spend. Linked owner/turn/consent data is cascaded away.
      expect(
        (
          await client`select operation_id from snap_runtime_dispatches where user_message_id=${success.userMessageId}`
        ).length,
      ).toBe(0);
      await client`delete from chats where id='owner-chat'`;
      expect(
        (
          await client`select count(*)::integer as count from snap_runtime_dispatches where user_id='owner'`
        )[0]?.count,
      ).toBe(0);
      await client`delete from users where id='owner'`;
      expect(
        (
          await client`select count(*)::integer as count from snap_pilot_consents where user_id='owner'`
        )[0]?.count,
      ).toBe(0);
      expect(
        (await client`select accounted_micros from snap_sponsor_budgets`)[0]
          ?.accounted_micros,
      ).toBe(48016);
    } finally {
      for (const name of names) {
        if (prior[name] === undefined) delete process.env[name];
        else process.env[name] = prior[name];
      }
      await sql?.end({ timeout: 3 });
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end({ timeout: 3 });
    }
  },
  30000,
);

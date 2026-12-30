import { createHash } from "node:crypto";
import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../db/schema";

const rawPort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const parsed = rawPort && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
const port = parsed > 0 && parsed <= 65535 ? parsed : 0;
const user = process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres";

test.skipIf(!port)(
  "durable Boxd attribution survives alias clearing and unknown metering without debit",
  async () => {
    const database = `entry_boxd_meter_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = {
      host: "127.0.0.1",
      port,
      user,
      max: 6,
      connect_timeout: 3,
      connection: { TimeZone: "UTC" },
    };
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
        ).split("--> statement-breakpoint"))
          if (stmt.trim()) await observer.unsafe(stmt);
      }
      await observer.unsafe(
        await readFile(
          join(import.meta.dirname, "staged-boxd-meter-intent.fixture.sql"),
          "utf8",
        ),
      );
      // Existing v1 rows survive the additive fixture migration, but cannot
      // be reconciled without their original private lookup identity.
      const legacyOperation = "f".repeat(64);
      await observer`insert into staged_boxd_meter_intents(operation_id,owner,marker_digest,machine_digest,aliases,dispatched_at,status)
        values(${legacyOperation},'v','legacy-marker','legacy-machine','[]',now(),'meter_unconfirmed')`;
      await observer.unsafe(
        await readFile(
          join(
            import.meta.dirname,
            "staged-boxd-meter-intent-reconcile.fixture.sql",
          ),
          "utf8",
        ),
      );
      const db = drizzle(driver, { schema });
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db }));
      globalThis.fetch = Object.assign(
        async () => {
          throw new Error("Network prohibited in local fixture");
        },
        { preconnect: () => {} },
      );
      const { encodeVerifiedDeleteReceipt } =
        await import("@entry-agents/sandbox");
      const { persistStagedBoxdMeterIntentTx, reconcileStagedBoxdDeletion } =
        await import("./staged-boxd-meter-intent");
      const sha = (v: string) => createHash("sha256").update(v).digest("hex");
      const timestamp = Date.now() - 26 * 60_000;
      const archive = { snapshotUrl: "r2:fixture", bytes: 42 };
      const markerFor = (machineId: string) =>
        encodeVerifiedDeleteReceipt(
          {
            endpoint: sha("https://fixture.invalid"),
            account: sha("provider-account"),
            zone: sha("provider-zone"),
            org: sha("provider-org"),
            machine: sha(machineId),
            owner: sha("provider-owner"),
            name: sha("provider-name"),
          },
          archive,
          timestamp,
        );
      const base = {
        owner: "u",
        machineId: "machine",
        protectedMachineId: "protected-host",
        marker: markerFor("machine"),
        aliases: [
          { id: "first", lifecycleVersion: 1 },
          { id: "second", lifecycleVersion: 2 },
        ],
      };
      await observer`insert into users(id,username,credit_balance_cents) values ('u','u',100),('v','v',100)`;
      const insert = async (
        id: string,
        owner: string,
        machine: string,
        marker: string,
        version: number,
      ) => {
        await observer`insert into sessions(id,user_id,title,status,sandbox_state,snapshot_url,snapshot_size_bytes,snapshot_created_at,lifecycle_state,lifecycle_run_id,lifecycle_version)
          values(${id},${owner},'fixture','running',${observer.json({ type: "boxd", machineId: machine })},${archive.snapshotUrl},${archive.bytes},${new Date(timestamp).toISOString()},'hibernating',${marker},${version})`;
      };
      await insert("first", "u", "machine", base.marker, 1);
      await insert("second", "u", "machine", base.marker, 2);
      const capture = (input: typeof base = base) =>
        db.transaction((tx) => persistStagedBoxdMeterIntentTx(tx, input));
      expect(await capture({ ...base, marker: markerFor("wrong") })).toBe(
        "invalid",
      );
      expect(await capture({ ...base, aliases: [base.aliases[0]!] })).toBe(
        "conflict",
      );
      expect(
        await capture({
          ...base,
          aliases: [{ id: "first", lifecycleVersion: 8 }, base.aliases[1]!],
        }),
      ).toBe("conflict");
      await insert("foreign", "v", "machine", base.marker, 3);
      expect(await capture()).toBe("conflict");
      await observer`delete from sessions where id='foreign'`;
      expect(
        await capture({ ...base, protectedMachineId: base.machineId }),
      ).toBe("invalid");
      const [empty] =
        await observer`select count(*)::int as n from staged_boxd_meter_intents where owner='u'`;
      expect(empty.n).toBe(0);
      // Failure after capture rolls back before any handle publication.
      await expect(
        db.transaction(async (tx) => {
          expect(await persistStagedBoxdMeterIntentTx(tx, base)).toBe(
            "captured",
          );
          await tx
            .update(schema.sessions)
            .set({ sandboxState: null })
            .where(eq(schema.sessions.id, "first"));
          throw new Error("simulated publication failure");
        }),
      ).rejects.toThrow("simulated publication failure");
      const [rolledBack] =
        await observer`select count(*)::int as n from staged_boxd_meter_intents where owner='u'`;
      expect(rolledBack.n).toBe(0);
      const [stillAssigned] =
        await observer`select sandbox_state->>'machineId' as machine from sessions where id='first'`;
      expect(stillAssigned.machine).toBe("machine");
      // Concurrent same-owner retries deduplicate exactly one physical intent.
      const results = await Promise.all(
        Array.from({ length: 20 }, () =>
          capture({
            ...base,
            aliases: base.aliases.map((a) => ({
              ...a,
              privateMetadata: "discard-me",
            })),
          }),
        ),
      );
      expect(results.filter((r) => r === "captured")).toHaveLength(1);
      expect(results.filter((r) => r === "duplicate")).toHaveLength(19);
      // Simulate a separately proven lifecycle transaction clearing aliases.
      // This fixture never invokes real deletion or claims its completion.
      await observer`update sessions set sandbox_state=null,lifecycle_run_id=null,lifecycle_state='hibernated' where id in ('first','second')`;
      expect(
        await capture({
          ...base,
          aliases: [base.aliases[1]!, base.aliases[0]!],
        }),
      ).toBe("duplicate");
      expect(await capture({ ...base, owner: "v" })).toBe("conflict");
      expect(await capture({ ...base, marker: markerFor("machine") })).toBe(
        "conflict",
      );
      const [retained] =
        await observer`select operation_id,owner,status,machine_digest,marker_digest,aliases,(select count(*)::int from billing_usage_events) as journal,(select count(*)::int from credit_transactions) as debits from staged_boxd_meter_intents where owner='u'`;
      expect(retained).toMatchObject({
        owner: "u",
        status: "meter_unconfirmed",
        machine_digest: sha("machine"),
        marker_digest: sha(base.marker),
        aliases: base.aliases,
        journal: 0,
        debits: 0,
      });
      // Exact shape assertion: toMatchObject above alone would permit
      // extra alias metadata to survive JSONB projection.
      expect(retained.aliases).toEqual(base.aliases);
      // A separately verified caller can make attribution + reference clear
      // one durable transaction. This tests the boundary, never provider effect.
      const atomicMarker = markerFor("atomic-machine");
      const atomic = {
        owner: "u",
        machineId: "atomic-machine",
        protectedMachineId: "protected-host",
        marker: atomicMarker,
        aliases: [{ id: "atomic", lifecycleVersion: 4 }],
      };
      await insert("atomic", "u", atomic.machineId, atomic.marker, 4);
      await db.transaction(async (tx) => {
        expect(await persistStagedBoxdMeterIntentTx(tx, atomic)).toBe(
          "captured",
        );
        await tx
          .update(schema.sessions)
          .set({ sandboxState: null, lifecycleRunId: null })
          .where(eq(schema.sessions.id, "atomic"));
      });
      expect(await capture(atomic)).toBe("duplicate");
      const [atomicResult] =
        await observer`select sandbox_state,(select count(*)::int from staged_boxd_meter_intents where owner='u') as intents from sessions where id='atomic'`;
      expect(atomicResult).toEqual({ sandbox_state: null, intents: 2 });
      // Actual read-only SDK verifier, using a synthetic client. Neither
      // provider creation nor deletion exists on this fixture.
      const { proveVerifiedDeleteReceipt } =
        await import("../../../../packages/sandbox/boxd/delete-receipt");
      const usage = {
        machineId: base.machineId,
        name: "provider-name",
        ownerId: "provider-owner",
        status: "deleted",
        complete: true,
        period: { start: new Date(timestamp - 1000), end: new Date() },
      };
      let unavailable = true;
      let account = "provider-account";
      let providerReads = 0;
      const client = {
        account: {
          get: async () => {
            providerReads++;
            if (unavailable) throw new Error("synthetic timeout");
            return { userId: account };
          },
          config: async () => ({ zone: "provider-zone" }),
        },
        orgs: {
          list: async () => [{ id: "provider-org", isAdmin: true }],
          usage: async () => ({
            orgId: "provider-org",
            period: usage.period,
            machines: [usage],
          }),
        },
        machines: {
          usage: async () => usage,
          get: async () => {
            throw { grpcCode: 5 };
          },
        },
      } as unknown as Parameters<typeof proveVerifiedDeleteReceipt>[0];
      const confirm = (marker: string, machineId: string) =>
        proveVerifiedDeleteReceipt(
          client,
          "https://fixture.invalid",
          marker,
          machineId,
          usage.period.end.getTime(),
        );
      const reconcile = () =>
        reconcileStagedBoxdDeletion({
          owner: "u",
          operationId: retained.operation_id,
          protectedMachineId: base.protectedMachineId,
          confirmDeletion: confirm,
        });
      expect(
        await reconcileStagedBoxdDeletion({
          owner: "v",
          operationId: legacyOperation,
          protectedMachineId: base.protectedMachineId,
          confirmDeletion: confirm,
        }),
      ).toBe("unconfirmed");
      expect(providerReads).toBe(0);
      expect(
        await reconcileStagedBoxdDeletion({
          owner: "u",
          operationId: retained.operation_id,
          protectedMachineId: base.machineId,
          confirmDeletion: confirm,
        }),
      ).toBe("conflict");
      expect(providerReads).toBe(0);
      expect(await reconcile()).toBe("unconfirmed");
      unavailable = false;
      account = "wrong-account";
      expect(await reconcile()).toBe("unconfirmed");
      account = "provider-account";
      usage.complete = false;
      expect(await reconcile()).toBe("unconfirmed");
      usage.complete = true;
      const [pending] =
        await observer`select status,deletion_verified_at from staged_boxd_meter_intents where operation_id=${retained.operation_id}`;
      expect(pending).toEqual({
        status: "meter_unconfirmed",
        deletion_verified_at: null,
      });
      // Positive provider read followed by an intervening binding mutation
      // cannot publish a receipt against another operation.
      const [atomicPending] =
        await observer`select operation_id,marker from staged_boxd_meter_intents where machine_id='atomic-machine'`;
      expect(
        await reconcileStagedBoxdDeletion({
          owner: "u",
          operationId: atomicPending.operation_id,
          protectedMachineId: base.protectedMachineId,
          confirmDeletion: async () => {
            await observer`update staged_boxd_meter_intents set marker='fixture-tamper' where operation_id=${atomicPending.operation_id}`;
            return true;
          },
        }),
      ).toBe("conflict");
      await observer`update staged_boxd_meter_intents set marker=${atomicPending.marker} where operation_id=${atomicPending.operation_id}`;
      const [casPending] =
        await observer`select status,deletion_verified_at from staged_boxd_meter_intents where operation_id=${atomicPending.operation_id}`;
      expect(casPending).toEqual({
        status: "meter_unconfirmed",
        deletion_verified_at: null,
      });
      // Simulated storage fault after provider proof is observable, not a
      // fabricated successful settlement. The same exact read can retry.
      await observer.unsafe(`create function reject_fixture_meter_update() returns trigger language plpgsql as $$ begin raise exception 'synthetic meter publication fault'; end; $$;
        create trigger reject_fixture_meter_update before update on staged_boxd_meter_intents for each row execute function reject_fixture_meter_update();`);
      await expect(reconcile()).rejects.toThrow();
      await observer.unsafe(
        "drop trigger reject_fixture_meter_update on staged_boxd_meter_intents; drop function reject_fixture_meter_update()",
      );
      const [failedPublish] =
        await observer`select status,deletion_verified_at from staged_boxd_meter_intents where operation_id=${retained.operation_id}`;
      expect(failedPublish).toEqual({
        status: "meter_unconfirmed",
        deletion_verified_at: null,
      });
      const repaired = await Promise.all(
        Array.from({ length: 10 }, () => reconcile()),
      );
      expect(repaired.filter((r) => r === "confirmed")).toHaveLength(1);
      expect(repaired.filter((r) => r === "duplicate")).toHaveLength(9);
      const reads = providerReads;
      expect(await reconcile()).toBe("duplicate");
      expect(providerReads).toBe(reads);
      const [verified] =
        await observer`select status,deletion_verified_at,(select count(*)::int from billing_usage_events) as journal,(select count(*)::int from credit_transactions) as debits from staged_boxd_meter_intents where operation_id=${retained.operation_id}`;
      expect(verified).toMatchObject({
        status: "deletion_confirmed_meter_unconfirmed",
        journal: 0,
        debits: 0,
      });
      expect(verified.deletion_verified_at).toBeInstanceOf(Date);
      const [legacyRow] =
        await observer`select machine_id,marker,status from staged_boxd_meter_intents where operation_id=${legacyOperation}`;
      expect(legacyRow).toEqual({
        machine_id: null,
        marker: null,
        status: "meter_unconfirmed",
      });
      expect(
        Array.from(
          await observer`select credit_balance_cents from users order by id`,
        ),
      ).toEqual([{ credit_balance_cents: 100 }, { credit_balance_cents: 100 }]);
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

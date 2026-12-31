import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "../db/schema";
import {
  decodeVerifiedDeleteReceipt,
  encodeVerifiedDeleteReceipt,
  matchesVerifiedDeleteArchive,
  type VerifiedDeleteScope,
} from "../../../../packages/sandbox/boxd/delete-receipt";

const raw = process.env.BOXD_CLEANUP_MEMBERSHIP_TEST_PORT;
const port = raw && /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
test.skipIf(!(port > 0 && port <= 65535))(
  "real PostgreSQL cleanup writes target exact locked members and roll back incomplete membership",
  async () => {
    const name =
      "cleanup_membership_" + crypto.randomUUID().replaceAll("-", "");
    const opts = {
      host: "127.0.0.1",
      port,
      user: "postgres",
      connect_timeout: 3,
      max: 2,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const app = postgres({ ...opts, database: name });
    const observe = postgres({ ...opts, database: name });
    let created = false;
    const previous = {
      host: process.env.ENTRY_HOSTING_BOXD_MACHINE_ID,
      enabled: process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE,
      canary: process.env.ENTRY_VERIFIED_BOXD_DELETE_CANARY_MACHINE_ID,
    };
    try {
      await admin`create database ${admin(name)}`;
      created = true;
      const dir = join(import.meta.dirname, "../db/migrations");
      for (const file of (await readdir(dir))
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort())
        for (const stmt of (await readFile(join(dir, file), "utf8")).split(
          "--> statement-breakpoint",
        ))
          if (stmt.trim()) await observe.unsafe(stmt);
      const state = {
        type: "boxd",
        machineId: "fixture-vm",
        machineName: "fixture-vm",
      };
      await observe`insert into users(id,username) values('owner','fixture')`;
      const insert = async (id: string) => {
        await observe`insert into sessions(id,user_id,title,status,sandbox_state,lifecycle_state,lifecycle_version,last_activity_at) values(${id},'owner','fixture','completed',${observe.json(state)}::jsonb,'active',3,now()-interval '1 hour')`;
      };
      const reset = async (two = true) => {
        await observe`delete from sessions`;
        await insert("one");
        if (two) await insert("two");
      };
      const db = drizzle(app, { schema });
      let beforeClaimWrite: (() => Promise<void>) | undefined;
      type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({
        db: {
          transaction: (work: (tx: Transaction) => Promise<unknown>) =>
            db.transaction(async (tx) =>
              work(
                new Proxy(tx, {
                  get(target, prop, receiver) {
                    if (prop === "update")
                      return (table: typeof schema.sessions) => {
                        const query = target.update(table);
                        return {
                          set: (patch: Parameters<typeof query.set>[0]) => {
                            const set = query.set(patch);
                            return {
                              where: (
                                condition: Parameters<typeof set.where>[0],
                              ) => {
                                const where = set.where(condition);
                                return {
                                  returning: async (fields: {
                                    id: typeof schema.sessions.id;
                                  }) => {
                                    if (
                                      patch.lifecycleState === "hibernating" &&
                                      beforeClaimWrite
                                    ) {
                                      const hook = beforeClaimWrite;
                                      beforeClaimWrite = undefined;
                                      await hook();
                                    }
                                    return where.returning(fields);
                                  },
                                };
                              },
                            };
                          },
                        };
                      };
                    const value = Reflect.get(target, prop, receiver);
                    return typeof value === "function"
                      ? value.bind(target)
                      : value;
                  },
                }),
              ),
            ),
        },
      }));
      mock.module("@/lib/db/sessions", () => ({
        getSessionById: async (id: string) =>
          (
            await db
              .select()
              .from(schema.sessions)
              .where(eq(schema.sessions.id, id))
          )[0],
      }));
      let connects = 0;
      let deletes = 0;
      let failDelete = false;
      let proof = false;
      const archive = {
        snapshotUrl: "r2:fixture/verified/current.tar.gz",
        bytes: 42,
      };
      const scope = Object.fromEntries(
        ["endpoint", "account", "zone", "org", "machine", "owner", "name"].map(
          (key) => [key, "a".repeat(64)],
        ),
      ) as VerifiedDeleteScope;
      mock.module("@entry-agents/sandbox", () => ({
        encodeVerifiedDeleteReceipt,
        decodeVerifiedDeleteReceipt,
        matchesVerifiedDeleteArchive,
        connectSandbox: async () => {
          connects++;
          return {};
        },
        inspectExistingBoxdMachine: async () => ({ found: false }),
        prepareVerifiedExistingBoxdDeletion: async () => ({
          scope,
          deleteAndConfirm: async () => {
            deletes++;
            if (failDelete) throw new Error("fixture unknown deletion outcome");
          },
        }),
        confirmVerifiedExistingBoxdDeletion: async () => proof,
      }));
      mock.module("./r2-sandbox-io", () => ({
        saveVerifiedSandboxWorkspaceToR2: async () => archive,
        verifyPreviousMachineArchive: async () => proof,
      }));
      mock.module("./utils", () => ({ clearSandboxResumeState: () => null }));
      process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = "different-fixture-host";
      process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE = "isolated-canary";
      process.env.ENTRY_VERIFIED_BOXD_DELETE_CANARY_MACHINE_ID =
        state.machineId;
      const { cleanupBoxdWorkspace } = await import("./verified-boxd-cleanup");
      const run = () =>
        cleanupBoxdWorkspace("one", { expectedMachineId: state.machineId });
      const rows = async () =>
        Array.from(
          await observe`select id,sandbox_state,lifecycle_state,lifecycle_run_id,snapshot_url,snapshot_size_bytes from sessions order by id`,
        );
      const suppress = async (phase: "claim" | "receipt" | "settlement") => {
        // Synthetic trigger returns no updated row for the second group member,
        // so earlier writes must roll back inside the product transaction.
        const condition = {
          claim:
            "NEW.lifecycle_state = 'hibernating' AND NEW.lifecycle_run_id NOT LIKE 'verified-cleanup:delete:%'",
          receipt: "NEW.lifecycle_run_id LIKE 'verified-cleanup:delete:%'",
          settlement:
            "NEW.lifecycle_run_id IS NULL AND OLD.lifecycle_run_id LIKE 'verified-cleanup:delete:%'",
        }[phase];
        await observe.unsafe(
          `create or replace function suppress_fixture_member() returns trigger language plpgsql as $$ begin if OLD.id = 'two' and (${condition}) then return null; end if; return NEW; end; $$`,
        );
        await observe`create trigger suppress_fixture_member before update on sessions for each row execute function suppress_fixture_member()`;
      };
      const unsuppress = () =>
        observe`drop trigger suppress_fixture_member on sessions`;

      // The target can be unmarked while another exact alias is reserved.
      // Neither path may claim, archive or delete the shared machine.
      for (const marked of ["one", "two"]) {
        await reset();
        await observe`update sessions set sandbox_state=sandbox_state || '{"personalWorkspace":null}'::jsonb where id=${marked}`;
        const beforeMarker = await rows();
        expect(await run()).toBe(false);
        expect(await rows()).toEqual(beforeMarker);
        expect(connects).toBe(0);
        expect(deletes).toBe(0);
      }

      await reset();
      const beforeClaim = await rows();
      await suppress("claim");
      await expect(run()).rejects.toThrow(
        "Workspace cleanup write membership changed",
      );
      expect(await rows()).toEqual(beforeClaim);
      expect(connects).toBe(0);
      expect(deletes).toBe(0);
      await unsuppress();

      await reset();
      await suppress("receipt");
      await expect(run()).rejects.toThrow(
        "Workspace cleanup write membership changed",
      );
      for (const row of await rows()) {
        expect(row.lifecycle_state).toBe("failed");
        expect(row.lifecycle_run_id).toBeNull();
        expect(row.snapshot_url).toBeNull();
        expect(row.sandbox_state).toEqual(state);
      }
      expect(deletes).toBe(0);
      await unsuppress();

      await reset();
      failDelete = true;
      await expect(run()).rejects.toThrow("fixture unknown deletion outcome");
      const receiptRows = await rows();
      const marker = receiptRows[0]!.lifecycle_run_id as string;
      expect(marker).toStartWith("verified-cleanup:delete:v2:");
      expect(receiptRows[1]!.lifecycle_run_id).toBe(marker);
      expect(receiptRows[0]!.snapshot_url).toBe(archive.snapshotUrl);
      expect(receiptRows[1]!.snapshot_url).toBe(archive.snapshotUrl);
      proof = true;
      await suppress("settlement");
      const settle = () =>
        cleanupBoxdWorkspace("one", {
          expectedMachineId: state.machineId,
          settleOnly: {
            userId: "owner",
            machineName: state.machineName,
            marker,
            group: [
              { id: "one", lifecycleVersion: 3 },
              { id: "two", lifecycleVersion: 3 },
            ],
          },
        });
      await expect(settle()).rejects.toThrow(
        "Workspace cleanup write membership changed",
      );
      expect(await rows()).toEqual(receiptRows);
      expect(deletes).toBe(1);
      await unsuppress();
      expect(await settle()).toBe(true);
      for (const row of await rows()) {
        expect(row.sandbox_state).toBeNull();
        expect(row.lifecycle_run_id).toBeNull();
        expect(row.snapshot_url).toBe(archive.snapshotUrl);
      }
      expect(deletes).toBe(1);

      // Separate connection publishes a synthetic additional reference after
      // the cleanup group was locked, but before its actual UPDATE. It must
      // never inherit a claim that was only checked for the original member.
      await reset(false);
      beforeClaimWrite = () => insert("late");
      await expect(run()).rejects.toThrow("Workspace cleanup claim changed");
      const late = (await rows()).find((row) => row.id === "late")!;
      expect(late.lifecycle_state).toBe("active");
      expect(late.lifecycle_run_id).toBeNull();
      expect(late.snapshot_url).toBeNull();
      expect(late.sandbox_state).toEqual(state);
      expect(deletes).toBe(1);
    } finally {
      for (const [key, value] of [
        ["ENTRY_HOSTING_BOXD_MACHINE_ID", previous.host],
        ["ENTRY_ENABLE_VERIFIED_BOXD_DELETE", previous.enabled],
        ["ENTRY_VERIFIED_BOXD_DELETE_CANARY_MACHINE_ID", previous.canary],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await app.end();
      await observe.end();
      if (created) await admin`drop database ${admin(name)}`;
      await admin.end();
    }
  },
  30_000,
);

import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../db/schema";
import { safeImageModelPolicy } from "./image-model-policy";

const rawPort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const parsed = rawPort && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
const port = parsed > 0 && parsed <= 65535 ? parsed : 0;
const user = process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres";
const migrations = join(
  dirname(fileURLToPath(import.meta.url)),
  "../db/migrations",
);

test.skipIf(!port)(
  "actual image policy CAS, owner-isolated preferences, and atomic 0109 replay",
  async () => {
    const database = `entry_image_policy_${crypto.randomUUID().replaceAll("-", "")}`;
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
    const previousFetch = globalThis.fetch;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      const sql = postgres({ ...opts, database });
      const observer = postgres({ ...opts, database });
      clients.push(sql, observer);
      for (const filename of (await readdir(migrations))
        .filter(
          (n) => /^\d{4}_.*\.sql$/.test(n) && Number(n.slice(0, 4)) <= 109,
        )
        .sort()) {
        for (const stmt of (
          await readFile(join(migrations, filename), "utf8")
        ).split("--> statement-breakpoint"))
          if (stmt.trim()) await observer.unsafe(stmt);
      }
      const db = drizzle(sql, { schema });
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db }));
      globalThis.fetch = Object.assign(
        async () => {
          throw new Error("Network prohibited in local image policy fixture");
        },
        { preconnect: () => {} },
      );
      const store = await import("./image-model-policy-store");
      for (const id of ["admin-a", "admin-b", "owner-a", "owner-b"]) {
        await observer`insert into users(id,username) values(${id},${id})`;
      }
      await observer`insert into platform_settings(id,title_model_id) values('image_generation_model','legacy-image')`;
      expect(await store.readImageModelPolicy()).toEqual({
        revision: 0,
        policy: safeImageModelPolicy("legacy-image"),
      });
      expect(await store.readPreferredImageModelId("owner-a")).toBeNull();
      const first = safeImageModelPolicy("legacy-image");
      first.enabled = true;
      first.enabledModelIds = ["legacy-image", "new-image"];
      first.tiers.builder = {
        enabled: true,
        allowedModelIds: ["new-image"],
        defaultModelId: "new-image",
      };
      const competing = safeImageModelPolicy();
      const [a, b] = await Promise.all([
        store.writeImageModelPolicy(first, 0, "admin-a"),
        store.writeImageModelPolicy(competing, 0, "admin-b"),
      ]);
      expect([a, b].filter((x) => x === 1)).toHaveLength(1);
      expect([a, b].filter((x) => x === null)).toHaveLength(1);
      expect(await store.readImageModelPolicy()).toEqual({
        revision: 1,
        policy: a === 1 ? first : competing,
      });
      const [c, d] = await Promise.all([
        store.writeImageModelPolicy(first, 1, "admin-a"),
        store.writeImageModelPolicy(competing, 1, "admin-b"),
      ]);
      expect([c, d].filter((x) => x === 2)).toHaveLength(1);
      expect([c, d].filter((x) => x === null)).toHaveLength(1);
      const winner = await store.readImageModelPolicy();
      expect(winner).toEqual({
        revision: 2,
        policy: c === 2 ? first : competing,
      });
      expect(await store.writeImageModelPolicy(first, 0, "admin-a")).toBeNull();
      await store.writePreferredImageModelId("owner-a", "new-image");
      await store.writePreferredImageModelId("owner-b", "legacy-image");
      expect(await store.readPreferredImageModelId("owner-a")).toBe(
        "new-image",
      );
      expect(await store.readPreferredImageModelId("owner-b")).toBe(
        "legacy-image",
      );
      await store.writePreferredImageModelId("owner-a", null);
      expect(await store.readPreferredImageModelId("owner-a")).toBeNull();
      expect(await store.readPreferredImageModelId("owner-b")).toBe(
        "legacy-image",
      );
      // Exact replay must preserve existing policy and owner choices.
      const migration = await readFile(
        join(migrations, "0109_image_model_policy.sql"),
        "utf8",
      );
      await Promise.all([observer.unsafe(migration), sql.unsafe(migration)]);
      expect(await store.readImageModelPolicy()).toEqual(winner);
      expect(await store.readPreferredImageModelId("owner-b")).toBe(
        "legacy-image",
      );
      // Malformed (but jsonb object) config is never broad eligibility.
      await observer`update image_model_policies set policy='{"version":999,"enabled":true}'::jsonb where id='singleton'`;
      expect(await store.readImageModelPolicy()).toEqual({
        revision: 2,
        policy: safeImageModelPolicy(),
      });
      // The preference foreign key cascades; this is a disposable fixture.
      await observer`delete from users where id='owner-b'`;
      const [count] =
        await observer`select count(*)::int n from user_image_model_preferences where user_id='owner-b'`;
      expect(count?.n).toBe(0);
      await observer`alter table image_model_policies drop constraint image_model_policy_revision`;
      let refused = "";
      try {
        await observer.unsafe(migration);
      } catch (e) {
        refused = String(e);
      }
      expect(refused).toContain("does not match completed shape");
      await observer`drop table user_image_model_preferences`;
      refused = "";
      try {
        await observer.unsafe(migration);
      } catch (e) {
        refused = String(e);
      }
      expect(refused).toContain("partial existing schema");
      // An unrelated relation-name collision rolls back both fresh tables;
      // the legacy reconciler must not mistake it for already-applied DDL.
      await observer`drop table image_model_policies`;
      await observer`create table fixture_collision(id integer)`;
      await observer`create index image_model_policies_pkey on fixture_collision(id)`;
      let code = "";
      try {
        await observer.unsafe(migration);
      } catch (e) {
        code = String((e as { code?: string }).code);
      }
      expect(code).toBe("P0001");
      const [freshAfterCollision] =
        await observer`select to_regclass('public.image_model_policies') as policy,to_regclass('public.user_image_model_preferences') as prefs,to_regclass('public.image_model_policies_pkey') as collision`;
      expect(freshAfterCollision).toMatchObject({
        policy: null,
        prefs: null,
        collision: "image_model_policies_pkey",
      });
    } finally {
      globalThis.fetch = previousFetch;
      await Promise.allSettled(clients.map((c) => c.end({ timeout: 2 })));
      if (created) await admin`drop database ${admin(database)} with (force)`;
      await admin.end({ timeout: 2 });
    }
  },
  60_000,
);
